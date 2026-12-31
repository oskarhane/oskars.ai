#!/usr/bin/env python3
import json
import os
import random
import re
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from _measured import TOKEN_FLAG_KEYS, add_measured, coerce_measured, format_duration, format_measured_pair, sum_measured
from _paths import (
    feature_wt_dir,
    fleet_wt_dir,
    list_feature_vaults,
    list_fleet_vaults,
    repo_data_dir,
    repo_key,
    resolve_feature_vault,
    resolve_git_common_dir,
    resolve_shared_dir_for_read,
    shared_dir,
)

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
CYPHER_DIR = PLUGIN_ROOT / "cypher"
TEMPLATE_DIR = PLUGIN_ROOT / "templates"


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def run_git(args, cwd=None):
    res = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True)
    return res.returncode, res.stdout.strip(), res.stderr.strip()


def run_relate(vault, sql, read_only=False, params=None, fetch_params=None, extra_args=None):
    args = ["relate", "query", "--database", str(vault), "--mode", "jsonl"]
    if read_only:
        args.append("--read-only=live")
    if extra_args:
        args.extend(extra_args)
    for k, v in (params or {}).items():
        args.extend(["--param", f"{k}={json.dumps(v)}"])
    for k, p in (fetch_params or {}).items():
        args.extend(["--fetch-params", f"{k}={p}"])

    for attempt in range(1, 6):
        res = subprocess.run(args, input=sql, text=True, capture_output=True)
        if res.returncode == 5 and not read_only and attempt < 5:
            time.sleep(random.uniform(0.2, 0.9))
            continue
        stdout = res.stdout.strip()
        rows = (
            [json.loads(line) for line in stdout.splitlines() if line.strip()]
            if res.returncode == 0 and stdout
            else []
        )
        return res.returncode, stdout, res.stderr.strip(), rows

    return 5, "", "storage locked after 5 attempts", []


def list_worktrees_by_branch(cwd=None):
    rc, out, err = run_git(["worktree", "list", "--porcelain"], cwd=cwd)
    if rc != 0:
        raise RuntimeError(f"git worktree list failed: {err}")
    mapping = {}
    current = None
    for line in out.splitlines():
        if line.startswith("worktree "):
            current = line[len("worktree ") :].strip()
        elif line.startswith("branch refs/heads/") and current:
            mapping[line[len("branch refs/heads/") :].strip()] = current
        elif line == "":
            current = None
    return mapping


def cmd_worktrees(args):
    if len(args) < 3:
        raise RuntimeError("usage: orch.py worktrees <WT> <BRANCH> <slug1> [slug2 ...]")
    wt_abs = Path(args[0]).resolve()
    base_branch = args[1]
    slugs = args[2:]
    feature = wt_abs.name
    existing = list_worktrees_by_branch()
    results = []

    for slug in slugs:
        branch = f"rbuild/{feature}/{slug}"
        if branch in existing:
            results.append({"slug": slug, "branch": branch, "worktree": existing[branch], "reused": True})
            continue
        target = str(wt_abs / slug)
        has_ref = run_git(["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"])[0] == 0
        add_args = ["worktree", "add", target, branch] if has_ref else ["worktree", "add", target, "-b", branch, base_branch]
        rc, _, err = run_git(add_args)
        if rc != 0:
            raise RuntimeError(f"git worktree add failed for {slug}: {err}")
        results.append({"slug": slug, "branch": branch, "worktree": target, "reused": False})

    print(json.dumps(results))


def matches_scope(file_path, allowed):
    for prefix in allowed:
        norm = prefix if prefix.endswith("/") else f"{prefix}/"
        if file_path == prefix or file_path.startswith(norm) or file_path.startswith(prefix):
            return True
    return False


def cmd_auto_gate(args):
    if len(args) < 4:
        raise RuntimeError("usage: orch.py auto-gate <VAULT> <INBOX> <BRANCH> <slug> [worktree]")
    vault, inbox, branch, slug = args[0], args[1], args[2], args[3]
    worktree = args[4] if len(args) > 4 else None
    result_file = Path(inbox) / f"{slug}.json"
    reasons = []
    changed_files = []

    if not result_file.exists() or result_file.stat().st_size == 0:
        print(json.dumps({"slug": slug, "ok": False, "reasons": [f"missing result file {result_file}"], "changed_files": []}))
        return

    check_sql = (CYPHER_DIR / "check-result.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(
        vault,
        check_sql,
        read_only=True,
        params={"slug": slug},
        fetch_params={"result": str(result_file)},
    )
    if rc != 0 or not rows:
        reasons.append(f"check-result failed: {err or 'no matching task'}")
    else:
        row = rows[0]
        for k in row.get("missing_outputs") or []:
            reasons.append(f"missing output value: {k}")
        for k in row.get("invalid_outputs") or []:
            reasons.append(f"invalid output value: {k}")
        for k in row.get("unknown_outputs") or []:
            reasons.append(f"unknown output: {k}")

    if worktree:
        rc, out, err = run_git(["-C", worktree, "diff", "--name-only", f"{branch}...HEAD"])
        if rc != 0:
            reasons.append(f"git diff failed: {err}")
        else:
            changed_files = [line for line in out.splitlines() if line]
            _, _, _, path_rows = run_relate(
                vault,
                "MATCH (n:Task {name: $slug}) RETURN coalesce(n.paths, []) AS paths;",
                read_only=True,
                params={"slug": slug},
            )
            allowed = (path_rows[0].get("paths") if path_rows else None) or []
            if allowed:
                for f in changed_files:
                    if not matches_scope(f, allowed):
                        reasons.append(f"out-of-scope change: {f}")

    print(json.dumps({"slug": slug, "ok": len(reasons) == 0, "reasons": reasons, "changed_files": changed_files}))


def cmd_land_and_record(args):
    positional = []
    worktree = None
    no_merge = False
    drop_worktree = False
    i = 0
    while i < len(args):
        if args[i] == "--worktree":
            i += 1
            worktree = args[i]
        elif args[i] == "--no-merge":
            no_merge = True
        elif args[i] == "--drop-worktree":
            drop_worktree = True
        else:
            positional.append(args[i])
        i += 1

    if len(positional) < 7:
        raise RuntimeError(
            "usage: orch.py land-and-record <VAULT> <INBOX> <FT> <WT> <BRANCH> <slug> <verdict-json-file> [--worktree <path>] [--no-merge] [--drop-worktree]"
        )

    vault, inbox, ft, wt, branch, slug, verdict_file = positional[:7]
    feature = Path(wt).resolve().name
    task_branch = f"rbuild/{feature}/{slug}"
    verdict = json.loads(Path(verdict_file).read_text(encoding="utf-8"))
    if isinstance(verdict.get("measured"), dict):
        verdict["measured"] = coerce_measured(verdict["measured"])
    else:
        verdict["measured"] = coerce_measured(verdict)
    result_file = Path(inbox) / f"{slug}.json"
    has_result = result_file.exists() and result_file.stat().st_size > 0

    pre_merge_head = None
    merged = False
    rolled_back = False
    conflict_files = []

    if verdict.get("verdict") == "pass" and not no_merge:
        rc, head_out, err = run_git(["-C", ft, "rev-parse", "HEAD"])
        if rc != 0:
            raise RuntimeError(f"git rev-parse HEAD failed: {err}")
        pre_merge_head = head_out

        rc, _, _ = run_git(["-C", ft, "merge", "--no-ff", task_branch])
        if rc == 0:
            merged = True
        else:
            _, diff_out, _ = run_git(["-C", ft, "diff", "--name-only", "--diff-filter=U"])
            conflict_files = [line for line in diff_out.splitlines() if line]
            run_git(["-C", ft, "merge", "--abort"])
            verdict["verdict"] = "fail"
            verdict["failed_criteria"] = [
                *(verdict.get("failed_criteria") or []),
                f"merge conflict with {branch} in {', '.join(conflict_files) or 'unknown files'} — rebase {task_branch} onto {branch} and resolve",
            ]
            if not verdict.get("next_status"):
                verdict["next_status"] = "pending"

    record_sql = (CYPHER_DIR / "record.cypher").read_text(encoding="utf-8")
    if has_result:
        rc, _, err, rows = run_relate(vault, record_sql, params={"verdict": verdict}, fetch_params={"result": str(result_file)})
    else:
        rc, _, err, rows = run_relate(vault, record_sql, params={"verdict": verdict, "result": {}})

    row = rows[0] if rows else None

    if merged and (rc != 0 or not row or not row.get("completed")):
        reset_rc, _, reset_err = run_git(["-C", ft, "reset", "--hard", pre_merge_head])
        if reset_rc != 0:
            raise RuntimeError(f"rollback reset failed: {reset_err}")
        merged = False
        rolled_back = True

    if rc != 0 or not row:
        raise RuntimeError(f"record.cypher failed (exit {rc}): {err or 'no matching in_progress task'}")

    for p in (result_file, Path(f"{result_file}.tmp")):
        if p.exists():
            p.unlink()
    verdict_path = Path(verdict_file).resolve()
    inbox_path = Path(inbox).resolve()
    if str(verdict_path).startswith(str(inbox_path) + os.sep) and verdict_path.exists():
        verdict_path.unlink()

    if not worktree and not no_merge:
        worktree = list_worktrees_by_branch().get(task_branch)

    should_drop = bool(worktree) and (
        bool(row.get("completed")) or row.get("status") in ("failed", "cancelled") or drop_worktree
    )
    if should_drop:
        run_git(["worktree", "remove", "--force", worktree])
        run_git(["branch", "-d" if row.get("completed") else "-D", task_branch])

    print(
        json.dumps(
            {
                "slug": row["slug"],
                "attempt": row["attempt"],
                "verdict": row["verdict"],
                "completed": row["completed"],
                "status": row["status"],
                "merged": merged,
                "rolled_back": rolled_back,
                "conflict_files": conflict_files,
                "missing_outputs": row["missing_outputs"],
                "invalid_outputs": row["invalid_outputs"],
            }
        )
    )


def cmd_init_feature(args):
    if len(args) < 2:
        raise RuntimeError("usage: orch.py init-feature <VAULT> <feature-json-file>")
    vault = Path(args[0])
    data = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    vault.mkdir(parents=True, exist_ok=True)
    body_props = (CYPHER_DIR / "body-properties.txt").read_text(encoding="utf-8").strip()
    schema_sql = (CYPHER_DIR / "schema.cypher").read_text(encoding="utf-8")

    rc, _, err, _ = run_relate(
        vault,
        schema_sql,
        extra_args=["--snapshot-format", "markdown", "--markdown-body-properties", body_props],
    )
    if rc != 0:
        raise RuntimeError(f"schema init failed: {err}")

    now = data.get("created_at") or utc_now()
    inp = data.get("input") or {}
    payload = {
        "name": data["name"],
        "branch": data["branch"],
        "base_branch": data["base_branch"],
        "track": data.get("track", "standard"),
        "stage": data.get("stage", "design"),
        "status": data.get("status", "active"),
        "external_id": data.get("external_id"),
        "created_at": now,
        "input": {
            "name": inp.get("name", "i-1"),
            "kind": inp.get("kind", "prompt"),
            "source_ref": inp.get("source_ref", "inline"),
            "raw_text": inp.get("raw_text", ""),
            "captured_at": inp.get("captured_at") or now,
        },
    }
    sql = """
    WITH $p AS p
    CREATE (f:Feature {
      name: p.name,
      branch: p.branch,
      base_branch: p.base_branch,
      track: p.track,
      stage: p.stage,
      status: p.status,
      created_at: p.created_at
    })
    FOREACH (_ IN CASE WHEN p.external_id IS :: STRING NOT NULL AND trim(p.external_id) <> '' THEN [1] ELSE [] END |
      SET f.external_id = p.external_id)
    CREATE (i:Input {
      name: p.input.name,
      kind: p.input.kind,
      source_ref: p.input.source_ref,
      raw_text: p.input.raw_text,
      captured_at: p.input.captured_at
    })
    CREATE (f)-[:FROM_INPUT]->(i)
    RETURN f.name AS slug, f.stage AS stage, f.track AS track, i.name AS input_id;
    """
    rc, _, err, rows = run_relate(vault, sql, params={"p": payload})
    if rc != 0 or not rows:
        raise RuntimeError(f"init-feature failed: {err}")
    print(json.dumps(rows[0]))


def check_json_budget(path, max_bytes, label):
    size = Path(path).stat().st_size
    if size > max_bytes:
        raise RuntimeError(
            f"{label} is {size} bytes (max {max_bytes}); keep fields terse bullets instead of prose"
        )


def cmd_save_design(args):
    if len(args) < 2:
        raise RuntimeError("usage: orch.py save-design <VAULT> <design-json-file>")
    vault = Path(args[0])
    check_json_budget(args[1], 5000, "design.json")
    data = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    now = data.get("created_at") or utc_now()

    _, _, _, existing_decs = run_relate(vault, "MATCH (d:Decision) RETURN count(d) AS c;", read_only=True)
    dec_offset = int(existing_decs[0]["c"]) if existing_decs else 0
    decisions = []
    for idx, d in enumerate(data.get("decisions") or [], start=1):
        decisions.append(
            {
                "name": d.get("name") or f"d-{dec_offset + idx}",
                "title": d["title"],
                "choice": d["choice"],
                "rationale": d["rationale"],
                "alternatives_ruled_out": d.get("alternatives_ruled_out") or [],
                "stage": d.get("stage", "design"),
                "status": d.get("status", "active"),
                "decided_by": d.get("decided_by", "agent"),
                "at": d.get("at") or now,
            }
        )

    payload = {
        "name": data.get("name", "design-1"),
        "destination": data["destination"],
        "priorities": data.get("priorities") or ["correctness"],
        "architecture": data.get("architecture", ""),
        "constraints": data.get("constraints", ""),
        "findings": data.get("findings", ""),
        "created_at": now,
        "next_stage": data.get("next_stage", "spec"),
        "decisions": decisions,
    }
    sql = """
    WITH $p AS p
    MATCH (f:Feature)
    CREATE (des:Design {
      name: p.name,
      destination: p.destination,
      priorities: p.priorities,
      architecture: p.architecture,
      constraints: p.constraints,
      findings: p.findings,
      created_at: p.created_at
    })
    CREATE (f)-[:HAS_DESIGN]->(des)
    FOREACH (d IN p.decisions |
      CREATE (dec:Decision {
        name: d.name,
        title: d.title,
        choice: d.choice,
        rationale: d.rationale,
        alternatives_ruled_out: d.alternatives_ruled_out,
        stage: d.stage,
        status: d.status,
        decided_by: d.decided_by,
        at: d.at
      })
      CREATE (dec)-[:GOVERNS]->(des)
    )
    SET f.stage = p.next_stage
    RETURN des.name AS design, size(p.decisions) AS decisions_added, f.stage AS stage;
    """
    rc, _, err, rows = run_relate(vault, sql, params={"p": payload})
    if rc != 0 or not rows:
        raise RuntimeError(f"save-design failed: {err}")
    print(json.dumps(rows[0]))


def cmd_save_spec(args):
    if len(args) < 2:
        raise RuntimeError("usage: orch.py save-spec <VAULT> <spec-json-file>")
    vault = Path(args[0])
    check_json_budget(args[1], 5000, "spec.json")
    data = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    now = data.get("created_at") or utc_now()

    _, _, _, existing_decs = run_relate(vault, "MATCH (d:Decision) RETURN count(d) AS c;", read_only=True)
    dec_offset = int(existing_decs[0]["c"]) if existing_decs else 0
    decisions = []
    for idx, d in enumerate(data.get("decisions") or [], start=1):
        decisions.append(
            {
                "name": d.get("name") or f"d-{dec_offset + idx}",
                "title": d["title"],
                "choice": d["choice"],
                "rationale": d["rationale"],
                "alternatives_ruled_out": d.get("alternatives_ruled_out") or [],
                "stage": d.get("stage", "spec"),
                "status": d.get("status", "active"),
                "decided_by": d.get("decided_by", "agent"),
                "at": d.get("at") or now,
            }
        )

    acceptances = []
    for idx, a in enumerate(data.get("acceptance") or [], start=1):
        acceptances.append(
            {
                "name": a.get("name") or f"a-{idx}",
                "text": a["text"],
                "verification_method": a["verification_method"],
            }
        )

    payload = {
        "name": data.get("name", "spec-1"),
        "title": data["title"],
        "in_scope": data.get("in_scope") or [],
        "out_of_scope": data.get("out_of_scope") or [],
        "integration_plan": data.get("integration_plan", ""),
        "technologies": data.get("technologies") or [],
        "test_strategy": data.get("test_strategy", ""),
        "benchmark_strategy": data.get("benchmark_strategy", ""),
        "created_at": now,
        "next_stage": data.get("next_stage", "extract"),
        "acceptance": acceptances,
        "decisions": decisions,
    }
    sql = """
    WITH $p AS p
    MATCH (f:Feature)-[:HAS_DESIGN]->(des:Design)
    CREATE (sp:FeatureSpec {
      name: p.name,
      title: p.title,
      in_scope: p.in_scope,
      out_of_scope: p.out_of_scope,
      integration_plan: p.integration_plan,
      technologies: p.technologies,
      test_strategy: p.test_strategy,
      benchmark_strategy: p.benchmark_strategy,
      created_at: p.created_at
    })
    CREATE (f)-[:HAS_SPEC]->(sp)
    CREATE (sp)-[:DERIVES_FROM]->(des)
    FOREACH (a IN p.acceptance |
      CREATE (acc:Acceptance {name: a.name, text: a.text, verification_method: a.verification_method})
      CREATE (sp)-[:HAS_ACCEPTANCE]->(acc)
    )
    FOREACH (d IN p.decisions |
      CREATE (dec:Decision {
        name: d.name,
        title: d.title,
        choice: d.choice,
        rationale: d.rationale,
        alternatives_ruled_out: d.alternatives_ruled_out,
        stage: d.stage,
        status: d.status,
        decided_by: d.decided_by,
        at: d.at
      })
      CREATE (dec)-[:GOVERNS]->(sp)
    )
    SET f.stage = p.next_stage
    RETURN sp.name AS spec, size(p.acceptance) AS acceptance_added, size(p.decisions) AS decisions_added, f.stage AS stage;
    """
    rc, _, err, rows = run_relate(vault, sql, params={"p": payload})
    if rc != 0 or not rows:
        raise RuntimeError(f"save-spec failed: {err}")
    print(json.dumps(rows[0]))


def cmd_save_tasks(args):
    if len(args) < 2:
        raise RuntimeError("usage: orch.py save-tasks <VAULT> <tasks-json-file>")
    vault = Path(args[0])
    check_json_budget(args[1], 8000, "tasks.json")
    data = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    raw_tasks = data.get("tasks") or []
    next_stage = data.get("next_stage", "execute")

    for t in raw_tasks:
        if t.get("type") == "verify" and not t.get("allow_verify"):
            raise RuntimeError(
                f"redundant verify task '{t.get('name')}': Stage 5 Audit already runs full verification once; remove it"
            )

    tasks = []
    from_edges = []
    dep_pairs = set()
    satisfies_edges = []
    governs_edges = []

    for t in raw_tasks:
        tname = t["name"]
        outputs = [
            {"name": f"{tname}.out.{o['key']}", "key": o["key"], "shape": o["shape"]}
            for o in (t.get("outputs") or [])
        ]
        inputs = []
        for inp in t.get("inputs") or []:
            in_name = f"{tname}.in.{inp['key']}"
            inputs.append({"name": in_name, "key": inp["key"], "shape": inp["shape"]})
            if inp.get("from_task") and inp.get("from_key"):
                from_edges.append({"in_name": in_name, "out_name": f"{inp['from_task']}.out.{inp['from_key']}"})
                dep_pairs.add((tname, inp["from_task"]))
        for acc_id in t.get("satisfies") or []:
            satisfies_edges.append({"task": tname, "acc": acc_id})
        for dec_id in t.get("governed_by") or []:
            governs_edges.append({"dec": dec_id, "task": tname})

        tasks.append(
            {
                "name": tname,
                "title": t["title"],
                "type": t["type"],
                "status": t.get("status", "pending"),
                "acceptance": t["acceptance"],
                "test_plan": t["test_plan"],
                "model_hint": t.get("model_hint", "medium"),
                "review_tier": t.get("review_tier", "targeted"),
                "failure_policy": t.get("failure_policy", "retry"),
                "origin": t.get("origin", "planned"),
                "paths": t.get("paths") or [],
                "outputs": outputs,
                "inputs": inputs,
            }
        )

    deps = [{"from": a, "to": b} for a, b in sorted(dep_pairs)]
    sql = """
    WITH $tasks AS tasks, $deps AS deps, $froms AS froms, $sats AS sats, $govs AS govs, $next_stage AS next_stage
    MATCH (f:Feature)
    FOREACH (t IN tasks |
      CREATE (n:Task {
        name: t.name,
        title: t.title,
        type: t.type,
        status: t.status,
        acceptance: t.acceptance,
        test_plan: t.test_plan,
        model_hint: t.model_hint,
        review_tier: t.review_tier,
        failure_policy: t.failure_policy,
        origin: t.origin,
        paths: t.paths
      })
      FOREACH (o IN t.outputs |
        CREATE (of:Field {name: o.name, key: o.key, shape: o.shape})
        CREATE (n)-[:OUTPUT]->(of)
      )
      FOREACH (i IN t.inputs |
        CREATE (inf:Field {name: i.name, key: i.key, shape: i.shape})
        CREATE (n)-[:INPUT]->(inf)
      )
    )
    FOREACH (_ IN CASE WHEN next_stage IS :: STRING NOT NULL AND trim(next_stage) <> '' THEN [1] ELSE [] END |
      SET f.stage = next_stage)
    WITH deps, froms, sats, govs
    FOREACH (d IN deps |
      MERGE (a:Task {name: d.from})
      MERGE (b:Task {name: d.to})
      MERGE (a)-[:DEPENDS_ON]->(b)
    )
    FOREACH (fr IN froms |
      MERGE (inf:Field {name: fr.in_name})
      MERGE (of:Field {name: fr.out_name})
      MERGE (inf)-[:FROM]->(of)
    )
    FOREACH (s IN sats |
      MERGE (t:Task {name: s.task})
      MERGE (a:Acceptance {name: s.acc})
      MERGE (t)-[:SATISFIES]->(a)
    )
    FOREACH (g IN govs |
      MERGE (d:Decision {name: g.dec})
      MERGE (t:Task {name: g.task})
      MERGE (d)-[:GOVERNS]->(t)
    )
    RETURN size($tasks) AS created;
    """
    rc, _, err, rows = run_relate(
        vault,
        sql,
        params={
            "tasks": tasks,
            "deps": deps,
            "froms": from_edges,
            "sats": satisfies_edges,
            "govs": governs_edges,
            "next_stage": next_stage,
        },
    )
    if rc != 0:
        raise RuntimeError(f"save-tasks failed: {err}")

    val_sql = (CYPHER_DIR / "validate.cypher").read_text(encoding="utf-8")
    vrc, _, verr, vrows = run_relate(vault, val_sql, read_only=True)
    if vrc != 0:
        raise RuntimeError(f"validate.cypher failed: {verr}")
    out = {"created": len(tasks), "violations": vrows}
    print(json.dumps(out))
    if vrows:
        sys.exit(2)


def cmd_save_fast(args):
    if len(args) < 2:
        raise RuntimeError("usage: orch.py save-fast <VAULT> <fast-json-file>")
    vault = Path(args[0])
    check_json_budget(args[1], 5000, "fast.json")
    data = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    raw_tasks = data.get("tasks") or []
    if len(raw_tasks) == 0 or len(raw_tasks) > 2:
        raise RuntimeError(f"fast track expects 1-2 tasks, got {len(raw_tasks)}")
    for t in raw_tasks:
        if t.get("type") == "verify" and not t.get("allow_verify"):
            raise RuntimeError(
                f"redundant verify task '{t.get('name')}': Stage 5 Audit already runs full verification once; remove it"
            )

    tmp_dir = vault.parent
    design_file = tmp_dir / ".fast-design.json"
    spec_file = tmp_dir / ".fast-spec.json"
    tasks_file = tmp_dir / ".fast-tasks.json"
    try:
        design_file.write_text(
            json.dumps(
                {
                    "destination": data["destination"],
                    "priorities": data.get("priorities") or ["correctness"],
                    "architecture": data.get("architecture", ""),
                    "constraints": data.get("constraints", ""),
                    "findings": data.get("findings", ""),
                    "decisions": data.get("decisions") or [],
                    "next_stage": "spec",
                }
            ),
            encoding="utf-8",
        )
        spec_file.write_text(
            json.dumps(
                {
                    "title": data.get("title") or data["destination"],
                    "in_scope": data.get("in_scope") or [data["destination"]],
                    "out_of_scope": data.get("out_of_scope") or [],
                    "integration_plan": data.get("integration_plan", ""),
                    "technologies": data.get("technologies") or [],
                    "test_strategy": data.get("test_strategy", ""),
                    "benchmark_strategy": data.get("benchmark_strategy", ""),
                    "acceptance": data.get("acceptance") or [],
                    "next_stage": "extract",
                }
            ),
            encoding="utf-8",
        )
        tasks_file.write_text(json.dumps({"tasks": raw_tasks, "next_stage": "execute"}), encoding="utf-8")

        import io
        from contextlib import redirect_stdout

        buf = io.StringIO()
        with redirect_stdout(buf):
            cmd_save_design([str(vault), str(design_file)])
            cmd_save_spec([str(vault), str(spec_file)])
        cmd_save_tasks([str(vault), str(tasks_file)])
    finally:
        for f in (design_file, spec_file, tasks_file):
            if f.exists():
                f.unlink()


def cmd_post_msg(args):
    durable = False
    rest = []
    for a in args:
        if a == "--durable" and not rest:
            durable = True
        else:
            rest.append(a)
    if len(rest) < 5:
        raise RuntimeError("usage: orch.py post-msg [--durable] <VAULT> <category> <scope> <author> <text>")
    vault, category, scope, author, text = rest[0], rest[1], rest[2], rest[3], " ".join(rest[4:]).strip()
    if len(text) > 400:
        raise RuntimeError(f"message text is {len(text)} chars (max 400); tighten instead of truncating")
    sql = (CYPHER_DIR / "board-post.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(
        vault,
        sql,
        params={"msg": {"category": category, "scope": scope, "author_task": author, "durable": durable, "text": text}},
    )
    if rc != 0:
        raise RuntimeError(f"post-msg failed: {err}")
    print(json.dumps(rows[0] if rows else {"skipped": True}))


def cmd_resolve_msg(args):
    if len(args) < 3:
        raise RuntimeError("usage: orch.py resolve-msg <VAULT> <msg-id> <by>")
    vault, msg_id, by = args[0], args[1], args[2]
    sql = (CYPHER_DIR / "board-resolve.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(vault, sql, params={"resolve": {"id": msg_id, "by": by}})
    if rc != 0 or not rows:
        raise RuntimeError(f"resolve-msg failed: {err or 'no matching message'}")
    print(json.dumps(rows[0]))


def detect_branch_prefix():
    rc, out, _ = run_git(["branch", "--list", "--format=%(refname:short)"])
    if rc != 0 or not out:
        return "feat"
    counts = Counter()
    for b in out.splitlines():
        b = b.strip()
        if "/" in b:
            pref = b.split("/", 1)[0]
            if pref and pref != "rbuild":
                counts[pref] += 1
    return counts.most_common(1)[0][0] if counts else "feat"


def detect_default_base():
    _, cur, _ = run_git(["rev-parse", "--abbrev-ref", "HEAD"])
    if cur and cur != "HEAD":
        return cur
    rc, sym, _ = run_git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    if rc == 0 and sym:
        return sym.split("/", 1)[-1]
    return "main"


def cmd_paths(args):
    positional = []
    gc_arg = None
    i = 0
    while i < len(args):
        if args[i] == "--gc" and i + 1 < len(args):
            gc_arg = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1
    gc = resolve_git_common_dir(gc_arg)
    rkey = repo_key(gc)
    ddir = repo_data_dir(gc)
    sdir = shared_dir(gc)

    if positional:
        slug = positional[0].strip()
        if not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", slug) or slug in ("tree", "vault", "scripts", "inbox", "_shared"):
            raise RuntimeError(f"invalid kebab-case slug: {slug!r}")
        vault = resolve_feature_vault(gc, slug)
        wt = feature_wt_dir(gc, slug)
        print(
            json.dumps(
                {
                    "slug": slug,
                    "gc": str(gc),
                    "repo_key": rkey,
                    "data_dir": str(ddir),
                    "vault": str(vault),
                    "vault_exists": vault.exists(),
                    "wt": str(wt),
                    "wt_exists": wt.exists(),
                    "ft": str(wt / "tree"),
                    "scripts": str(wt / "scripts"),
                    "inbox": str(wt / "inbox"),
                    "shared": str(sdir),
                }
            )
        )
        return

    vault_by_slug = dict(list_feature_vaults(gc))
    slugs = set(vault_by_slug)
    wt_root = gc / "rbuild"
    if wt_root.exists():
        for entry in wt_root.iterdir():
            if entry.is_dir() and not entry.name.startswith("_"):
                slugs.add(entry.name)

    features = []
    for slug in sorted(slugs):
        vault = vault_by_slug.get(slug) or resolve_feature_vault(gc, slug)
        wt = feature_wt_dir(gc, slug)
        features.append(
            {
                "slug": slug,
                "vault": str(vault),
                "vault_exists": vault.exists(),
                "wt": str(wt),
                "wt_exists": wt.exists(),
            }
        )

    fleets = [
        {"batch": batch, "vault": str(fvault), "dir": str(fleet_wt_dir(gc, batch))}
        for batch, fvault in list_fleet_vaults(gc)
    ]

    print(
        json.dumps(
            {
                "gc": str(gc),
                "repo_key": rkey,
                "data_dir": str(ddir),
                "shared": str(sdir),
                "features": features,
                "fleets": fleets,
            }
        )
    )


def cmd_fast_start(args):
    if not args:
        raise RuntimeError(
            "usage: orch.py fast-start <slug> [--base <branch>] [--prefix <prefix>] [--external-id <id>] [--input <text>]"
        )
    slug = args[0].strip()
    if not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", slug) or slug in ("tree", "vault", "scripts", "inbox", "_shared"):
        raise RuntimeError(f"invalid kebab-case slug: {slug!r}")
    base = None
    prefix = None
    external_id = None
    input_text = None
    i = 1
    while i < len(args):
        if args[i] == "--base" and i + 1 < len(args):
            base = args[i + 1]
            i += 2
        elif args[i] == "--prefix" and i + 1 < len(args):
            prefix = args[i + 1].strip("/")
            i += 2
        elif args[i] == "--external-id" and i + 1 < len(args):
            external_id = args[i + 1].strip()
            i += 2
        elif args[i] == "--input" and i + 1 < len(args):
            input_text = args[i + 1]
            i += 2
        else:
            i += 1

    gc_path = resolve_git_common_dir()
    gc = str(gc_path)
    base = base or detect_default_base()
    prefix = prefix or detect_branch_prefix()
    if prefix == "rbuild":
        raise RuntimeError("branch prefix 'rbuild' is reserved for task worktrees (rbuild/<feature>/<task>); use e.g. --prefix feat")
    branch = f"{prefix}/{slug}"

    wt = feature_wt_dir(gc_path, slug)
    ft = wt / "tree"
    vault = resolve_feature_vault(gc_path, slug)
    scripts = wt / "scripts"
    inbox = wt / "inbox"
    wt.mkdir(parents=True, exist_ok=True)
    scripts.mkdir(parents=True, exist_ok=True)
    inbox.mkdir(parents=True, exist_ok=True)

    existing = list_worktrees_by_branch()
    if branch in existing:
        ft = Path(existing[branch])
    else:
        has_ref = run_git(["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"])[0] == 0
        add_args = ["worktree", "add", str(ft), branch] if has_ref else ["worktree", "add", str(ft), "-b", branch, base]
        wrc, _, werr = run_git(add_args)
        if wrc != 0:
            raise RuntimeError(f"git worktree add failed: {werr}")

    if not vault.exists():
        vault.mkdir(parents=True, exist_ok=True)
        body_props = (CYPHER_DIR / "body-properties.txt").read_text(encoding="utf-8").strip()
        schema_sql = (CYPHER_DIR / "schema.cypher").read_text(encoding="utf-8")
        src, _, serr, _ = run_relate(
            vault,
            schema_sql,
            extra_args=["--snapshot-format", "markdown", "--markdown-body-properties", body_props],
        )
        if src != 0:
            raise RuntimeError(f"schema init failed: {serr}")
        now = utc_now()
        payload = {
            "name": slug,
            "branch": branch,
            "base_branch": base,
            "track": "fast",
            "external_id": external_id,
            "input_text": input_text,
            "created_at": now,
        }
        sql = """
        WITH $p AS p
        CREATE (f:Feature {
          name: p.name,
          branch: p.branch,
          base_branch: p.base_branch,
          track: p.track,
          stage: 'execute',
          status: 'active',
          created_at: p.created_at
        })
        FOREACH (_ IN CASE WHEN p.external_id IS :: STRING NOT NULL AND trim(p.external_id) <> '' THEN [1] ELSE [] END |
          SET f.external_id = p.external_id)
        FOREACH (_ IN CASE WHEN p.input_text IS :: STRING NOT NULL AND trim(p.input_text) <> '' THEN [1] ELSE [] END |
          CREATE (i:Input {
            name: 'i-1',
            kind: 'prompt',
            source_ref: 'inline',
            raw_text: p.input_text,
            captured_at: p.created_at
          })
          CREATE (f)-[:FROM_INPUT]->(i)
        )
        RETURN f.name AS slug;
        """
        irc, _, ierr, _ = run_relate(vault, sql, params={"p": payload})
        if irc != 0:
            raise RuntimeError(f"fast-start feature create failed: {ierr}")

    shared_notes = []
    shared_read = resolve_shared_dir_for_read(gc_path)
    if shared_read.exists():
        fleet_script = PLUGIN_ROOT / "scripts" / "fleet.py"
        if fleet_script.exists():
            boot = subprocess.run(
                [sys.executable, str(fleet_script), "bootstrap-shared", str(wt), gc],
                text=True,
                capture_output=True,
            )
            if boot.returncode == 0 and boot.stdout.strip():
                try:
                    shared_notes = json.loads(boot.stdout).get("shared_notes") or []
                except json.JSONDecodeError:
                    shared_notes = []

    print(
        json.dumps(
            {
                "slug": slug,
                "gc": gc,
                "repo_key": repo_key(gc_path),
                "data_dir": str(repo_data_dir(gc_path)),
                "wt": str(wt),
                "ft": str(ft),
                "vault": str(vault),
                "scripts": str(scripts),
                "inbox": str(inbox),
                "branch": branch,
                "base": base,
                "shared_notes": shared_notes,
            }
        )
    )


def detect_harness_name():
    if os.environ.get("RBUILD_HARNESS"):
        return os.environ["RBUILD_HARNESS"]
    if os.environ.get("OPENCODE_SESSION_ID"):
        return "opencode"
    if os.environ.get("CLAUDECODE") or os.environ.get("CLAUDE_PLUGIN_ROOT"):
        return "claude"
    return "unknown"


FAST_FINISH_INT_FLAGS = dict(TOKEN_FLAG_KEYS)


def cmd_fast_finish(args):
    model = None
    harness = None
    raw_measured = {}
    positional = []
    i = 0
    while i < len(args):
        if args[i] == "--model" and i + 1 < len(args):
            model = args[i + 1]
            i += 2
        elif args[i] == "--harness" and i + 1 < len(args):
            harness = args[i + 1]
            i += 2
        elif args[i] in FAST_FINISH_INT_FLAGS and i + 1 < len(args):
            raw_measured[FAST_FINISH_INT_FLAGS[args[i]]] = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1
    measured = coerce_measured(raw_measured)
    if len(positional) < 4:
        raise RuntimeError(
            "usage: orch.py fast-finish <VAULT> <verdict> <duration_ms> <summary...> [--model <m>] [--harness <h>] [--tokens-in <n>] [--tokens-out <n>] [--cache-read <n>] [--cache-write <n>]"
        )
    vault = Path(positional[0])
    verdict = positional[1]
    if verdict not in ("pass", "fail"):
        raise RuntimeError(f"invalid verdict {verdict!r}; expected 'pass' or 'fail'")
    try:
        duration_ms = max(0, int(positional[2]))
    except ValueError:
        duration_ms = 0
    summary = " ".join(positional[3:]).strip()[:500]
    now = utc_now()
    sql = """
    WITH $p AS p
    MATCH (f:Feature)
    OPTIONAL MATCH (f)-[:HAS_AUDIT]->(a:Audit)
    WITH f, p, count(a) + 1 AS rnd
    CREATE (na:Audit {
      name: 'audit-' + toString(rnd),
      round: rnd,
      verdict: p.verdict,
      tests_passed: p.tests_passed,
      benchmarks_summary: 'none',
      blocking_findings: [],
      report: p.summary,
      model_used: p.model_used,
      harness_used: p.harness_used,
      duration_ms: p.duration_ms,
      at: p.at
    })
    CREATE (f)-[:HAS_AUDIT]->(na)
    SET na += p.measured
    WITH f, na
    OPTIONAL MATCH (f)-[:FROM_INPUT]->(inp:Input)
    WITH f, na, collect(DISTINCT inp) AS inputs
    FOREACH (x IN inputs | CREATE (na)-[:AUDITED]->(x))
    SET f.stage = 'pr'
    RETURN na.name AS audit, na.verdict AS verdict, f.stage AS stage;
    """
    rc, _, err, rows = run_relate(
        vault,
        sql,
        params={
            "p": {
                "verdict": verdict,
                "tests_passed": verdict == "pass",
                "summary": summary,
                "model_used": model or os.environ.get("RBUILD_MODEL") or "default",
                "harness_used": harness or detect_harness_name(),
                "duration_ms": duration_ms,
                "measured": measured,
                "at": now,
            }
        },
    )
    if rc != 0 or not rows:
        raise RuntimeError(f"fast-finish failed: {err or 'no Feature node found'}")
    print(json.dumps(rows[0]))


def cmd_summary(args):
    positional = []
    worktree = None
    as_json = False
    i = 0
    while i < len(args):
        if args[i] == "--worktree" and i + 1 < len(args):
            worktree = args[i + 1]
            i += 2
        elif args[i] == "--json":
            as_json = True
            i += 1
        else:
            positional.append(args[i])
            i += 1
    if not positional:
        raise RuntimeError("usage: orch.py summary <VAULT> [--worktree <FT>] [--json]")

    vault = Path(positional[0]).resolve()
    feature_sql = (CYPHER_DIR / "feature.cypher").read_text(encoding="utf-8")
    telemetry_sql = (CYPHER_DIR / "telemetry.cypher").read_text(encoding="utf-8")
    scripts_sql = (CYPHER_DIR / "script-list.cypher").read_text(encoding="utf-8")
    msgs_sql = """
    MATCH (m:Message)
    RETURN m.name AS id,
           m.category AS category,
           coalesce(m.scope, 'global') AS scope,
           m.author_task AS author_task,
           coalesce(m.durable, false) AS durable,
           coalesce(m.resolved, false) AS resolved,
           m.text AS text,
           m.at AS at
    ORDER BY m.at, m.name;
    """

    frc, _, ferr, frows = run_relate(vault, feature_sql, read_only=True)
    if frc != 0 or not frows:
        raise RuntimeError(f"summary failed: {ferr or 'no Feature node found'}")
    feat = frows[0]

    ft_path = worktree
    if not ft_path:
        branch_name = feat.get("branch")
        if branch_name:
            try:
                ft_path = list_worktrees_by_branch().get(branch_name)
            except RuntimeError:
                ft_path = None
        if not ft_path:
            legacy_tree = vault.parent / "tree"
            ft_path = str(legacy_tree) if legacy_tree.exists() else "none"

    trc, _, terr, trows = run_relate(vault, telemetry_sql, read_only=True)
    if trc != 0:
        raise RuntimeError(f"telemetry.cypher failed: {terr}")
    src, _, serr, srows = run_relate(vault, scripts_sql, read_only=True)
    if src != 0:
        raise RuntimeError(f"script-list.cypher failed: {serr}")
    mrc, _, merr, mrows = run_relate(vault, msgs_sql, read_only=True)
    if mrc != 0:
        raise RuntimeError(f"message read failed: {merr}")

    models = sorted({r["model_used"] for r in trows if r.get("model_used")})
    harnesses = sorted({r["harness_used"] for r in trows if r.get("harness_used")})
    total_dur = sum(int(r.get("duration_ms") or 0) for r in trows)
    total_tin = sum_measured(trows, "tokens_in")
    total_tout = sum_measured(trows, "tokens_out")
    total_tokens = add_measured(total_tin, total_tout)
    total_cread = sum_measured(trows, "cache_read")
    total_cwrite = sum_measured(trows, "cache_write")
    task_runs = [r for r in trows if r.get("kind") == "task"]
    audits = feat.get("audits") or []
    decisions = feat.get("decisions") or []

    summary_obj = {
        "schema": "rbuild.summary.v1",
        "slug": feat.get("slug"),
        "external_id": feat.get("external_id"),
        "track": feat.get("track"),
        "stage": feat.get("stage"),
        "status": feat.get("status"),
        "branch": feat.get("branch"),
        "base_branch": feat.get("base_branch"),
        "pr_url": feat.get("pr_url"),
        "pr_number": feat.get("pr_number"),
        "ci_status": feat.get("ci_status"),
        "feature_vault": str(vault),
        "worktree": ft_path,
        "duration_ms": total_dur,
        "tokens_in": total_tin,
        "tokens_out": total_tout,
        "total_tokens": total_tokens,
        "cache_read": total_cread,
        "cache_write": total_cwrite,
        "models_used": models,
        "harnesses_used": harnesses,
        "task_runs_count": len(task_runs),
        "audits_count": len(audits),
        "messages_count": len(mrows),
        "scripts_count": len(srows),
        "decisions": [
            {"id": d.get("id"), "title": d.get("title"), "choice": d.get("choice"), "status": d.get("status")}
            for d in decisions
        ],
        "audits": [
            {
                "round": a.get("round"),
                "verdict": a.get("verdict"),
                "tests_passed": a.get("tests_passed"),
                "benchmarks_summary": a.get("benchmarks_summary"),
                "duration_ms": a.get("duration_ms"),
            }
            for a in audits
        ],
        "runs": trows,
        "messages": mrows,
    }

    if as_json:
        print(json.dumps(summary_obj, indent=2))
        return

    pr_url = feat.get("pr_url")
    pr_num = feat.get("pr_number")
    pr_display = f"[#{pr_num}]({pr_url})" if pr_url and pr_num else (pr_url or "none")
    decisions_section = (
        "\n".join(f"- **{d.get('id')}** ({d.get('status')}): {d.get('title')} — {d.get('choice')}" for d in decisions)
        if decisions
        else "_None._"
    )
    audits_section = (
        "\n".join(
            f"- **Round {a.get('round')}**: `{a.get('verdict')}` (tests_passed: `{a.get('tests_passed')}`, duration: {format_duration(a.get('duration_ms'))}, benchmarks: {a.get('benchmarks_summary') or 'none'})"
            for a in audits
        )
        if audits
        else "_None._"
    )
    scripts_section = (
        "\n".join(f"- `{s.get('name')}` (`{s.get('path')}`): {s.get('purpose')}" for s in srows)
        if srows
        else "_None._"
    )
    next_steps = []
    if pr_url:
        next_steps.append(f"- Review and merge draft PR: {pr_url}")
    next_steps.append(
        f"- Clean up local worktree later via `/rbuild:cleanup {feat.get('slug')}` (vault is preserved; pass `--purge` to delete it too)."
    )
    next_steps_section = "\n".join(next_steps)

    template = (TEMPLATE_DIR / "rbuild-summary.md").read_text(encoding="utf-8")
    replacements = {
        "slug": str(feat.get("slug") or "unknown"),
        "track": str(feat.get("track") or "fast"),
        "stage": str(feat.get("stage") or "unknown"),
        "status": str(feat.get("status") or "active"),
        "branch": str(feat.get("branch") or "—"),
        "base_branch": str(feat.get("base_branch") or "—"),
        "pr_display": pr_display,
        "ci_status": str(feat.get("ci_status") or "none"),
        "worktree": ft_path,
        "feature_vault": str(vault),
        "task_runs_count": str(len(task_runs)),
        "audits_count": str(len(audits)),
        "total_duration": format_duration(total_dur),
        "total_tokens": format_measured_pair(total_tin, total_tout, "in", "out"),
        "cached_tokens": format_measured_pair(total_cread, total_cwrite, "read", "write"),
        "models_used": ", ".join(f"`{m}`" for m in models) if models else "—",
        "harnesses_used": ", ".join(f"`{h}`" for h in harnesses) if harnesses else "—",
        "messages_count": str(len(mrows)),
        "scripts_count": str(len(srows)),
        "decisions_section": decisions_section,
        "audits_section": audits_section,
        "scripts_section": scripts_section,
        "next_steps_section": next_steps_section,
        "json_payload": json.dumps(summary_obj, indent=2),
    }
    rendered = template
    for key, val in replacements.items():
        rendered = rendered.replace("{{" + key + "}}", val)
    print(rendered.rstrip())


def main():
    if len(sys.argv) < 2:
        raise RuntimeError(
            "usage: orch.py <paths|fast-start|fast-finish|summary|init-feature|save-fast|save-design|save-spec|save-tasks|post-msg|resolve-msg|worktrees|auto-gate|land-and-record> ..."
        )
    cmd, rest = sys.argv[1], sys.argv[2:]
    dispatch = {
        "paths": cmd_paths,
        "fast-start": cmd_fast_start,
        "fast-finish": cmd_fast_finish,
        "summary": cmd_summary,
        "init-feature": cmd_init_feature,
        "save-fast": cmd_save_fast,
        "save-design": cmd_save_design,
        "save-spec": cmd_save_spec,
        "save-tasks": cmd_save_tasks,
        "post-msg": cmd_post_msg,
        "resolve-msg": cmd_resolve_msg,
        "worktrees": cmd_worktrees,
        "auto-gate": cmd_auto_gate,
        "land-and-record": cmd_land_and_record,
    }
    fn = dispatch.get(cmd)
    if not fn:
        raise RuntimeError(f"unknown command: {cmd}")
    fn(rest)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)

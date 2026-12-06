#!/usr/bin/env python3
import json
import os
import random
import re
import shutil
import stat
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
CYPHER_DIR = PLUGIN_ROOT / "cypher"


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def slugify(text, max_words=4):
    cleaned = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    parts = [p for p in cleaned.split("-") if p][:max_words]
    return "-".join(parts) or "issue"


def sanitize_key(external_id):
    return re.sub(r"[^a-z0-9._-]+", "-", external_id.lower()).strip("-")


def paths_overlap(paths_a, paths_b):
    for a in paths_a:
        na = a.rstrip("/")
        if not na:
            continue
        for b in paths_b:
            nb = b.rstrip("/")
            if not nb:
                continue
            if na == nb or na.startswith(nb + "/") or nb.startswith(na + "/"):
                return True
    return False


def run_relate(vault, sql, read_only=False, params=None, extra_args=None):
    args = ["relate", "query", "--database", str(vault), "--mode", "jsonl"]
    if read_only:
        args.append("--read-only=live")
    if extra_args:
        args.extend(extra_args)
    for k, v in (params or {}).items():
        args.extend(["--param", f"{k}={json.dumps(v)}"])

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


def read_existing_features(gc):
    base = Path(gc) / "relate-code"
    by_ext = {}
    if not base.exists():
        return by_ext
    for entry in base.iterdir():
        if not entry.is_dir() or entry.name.startswith("_"):
            continue
        vault = entry / "vault"
        if not vault.exists():
            continue
        rc, _, _, rows = run_relate(
            vault,
            "MATCH (f:Feature) RETURN f.name AS slug, f.external_id AS external_id, f.status AS status, f.branch AS branch, f.pr_url AS pr_url;",
            read_only=True,
        )
        if rc == 0 and rows:
            ext = rows[0].get("external_id")
            if ext:
                by_ext[ext] = rows[0]
    return by_ext


def cmd_init(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py init <FLEET_VAULT> <batch-json-file>")
    vault = Path(args[0])
    batch = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    vault.mkdir(parents=True, exist_ok=True)
    body_props = (CYPHER_DIR / "fleet-body-properties.txt").read_text(encoding="utf-8").strip()
    schema_sql = (CYPHER_DIR / "fleet-schema.cypher").read_text(encoding="utf-8")

    rc, _, err, _ = run_relate(
        vault,
        schema_sql,
        extra_args=["--snapshot-format", "markdown", "--markdown-body-properties", body_props],
    )
    if rc != 0:
        raise RuntimeError(f"fleet schema init failed: {err}")

    create_sql = """
    WITH $b AS b
    CREATE (n:Batch {
      name: b.name,
      source: b.source,
      max_parallel: coalesce(b.max_parallel, 10),
      status: 'active',
      created_at: b.created_at
    })
    FOREACH (_ IN CASE WHEN b.limit IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET n.limit = b.limit)
    FOREACH (_ IN CASE WHEN b.budget_tokens IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET n.budget_tokens = b.budget_tokens)
    RETURN n.name AS batch, n.max_parallel AS max_parallel, n.budget_tokens AS budget_tokens, n.status AS status;
    """
    payload = {
        "name": batch["name"],
        "source": batch["source"],
        "max_parallel": int(batch.get("max_parallel", 10)),
        "limit": batch.get("limit"),
        "budget_tokens": batch.get("budget_tokens"),
        "created_at": batch.get("created_at") or utc_now(),
    }
    rc, _, err, rows = run_relate(vault, create_sql, params={"b": payload})
    if rc != 0 or not rows:
        raise RuntimeError(f"batch creation failed: {err}")
    print(json.dumps(rows[0]))


def cmd_ingest(args):
    if len(args) < 3:
        raise RuntimeError("usage: fleet.py ingest <FLEET_VAULT> <GC> <issues-json-file>")
    vault, gc, issues_file = Path(args[0]), Path(args[1]), Path(args[2])
    raw_issues = json.loads(issues_file.read_text(encoding="utf-8"))
    existing_features = read_existing_features(gc)

    _, _, _, current_rows = run_relate(
        vault,
        "MATCH (i:Issue) RETURN i.name AS name, i.external_id AS external_id, coalesce(i.predicted_paths, []) AS predicted_paths, i.status AS status;",
        read_only=True,
    )
    existing_by_ext = {r["external_id"]: r for r in current_rows}
    now = utc_now()

    to_create = []
    skipped = []
    for idx, item in enumerate(raw_issues):
        ext = item["external_id"]
        if ext in existing_by_ext:
            skipped.append({"external_id": ext, "reason": "already_in_fleet"})
            continue
        name = sanitize_key(ext)
        tracker = item.get("tracker", "custom")
        title = item["title"]
        priority = int(item.get("priority", idx + 1))
        paths = [p for p in (item.get("predicted_paths") or []) if isinstance(p, str) and p.strip()]
        fslug = item.get("feature_slug") or slugify(title)

        prior = existing_features.get(ext)
        if prior and prior.get("status") in ("active", "waiting_human", "done"):
            status = "skipped"
            skip_reason = f"already tracked in feature vault {prior['slug']} ({prior['status']})"
            skipped.append({"external_id": ext, "reason": skip_reason})
        else:
            status = "queued"
            skip_reason = None

        to_create.append(
            {
                "name": name,
                "external_id": ext,
                "tracker": tracker,
                "title": title,
                "url": item.get("url") or "",
                "priority": priority,
                "predicted_paths": paths,
                "feature_slug": fslug,
                "status": status,
                "skip_reason": skip_reason,
                "depends_on": item.get("depends_on") or [],
                "at": now,
            }
        )

    all_active = [
        {"name": r["name"], "external_id": r["external_id"], "predicted_paths": r["predicted_paths"]}
        for r in current_rows
        if r.get("status") != "skipped"
    ] + [
        {"name": c["name"], "external_id": c["external_id"], "predicted_paths": c["predicted_paths"]}
        for c in to_create
        if c["status"] != "skipped"
    ]
    ext_to_name = {x["external_id"]: x["name"] for x in all_active}

    conflicts = []
    for i in range(len(all_active)):
        for j in range(i + 1, len(all_active)):
            a, b = all_active[i], all_active[j]
            if paths_overlap(a["predicted_paths"], b["predicted_paths"]):
                conflicts.append({"a": a["name"], "b": b["name"]})

    deps = []
    for c in to_create:
        if c["status"] == "skipped":
            continue
        for dep_ext in c["depends_on"]:
            dep_name = ext_to_name.get(dep_ext)
            if dep_name and dep_name != c["name"]:
                deps.append({"from": c["name"], "to": dep_name})

    ingest_sql = """
    MATCH (b:Batch)
    WITH b, $items AS items, $conflicts AS conflicts, $deps AS deps
    FOREACH (x IN items |
      CREATE (i:Issue {
        name: x.name,
        external_id: x.external_id,
        tracker: x.tracker,
        title: x.title,
        url: x.url,
        priority: x.priority,
        predicted_paths: x.predicted_paths,
        feature_slug: x.feature_slug,
        status: x.status,
        at: x.at
      })
      FOREACH (_ IN CASE WHEN x.skip_reason IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.skip_reason = x.skip_reason)
      CREATE (b)-[:CONTAINS]->(i)
    )
    WITH conflicts, deps
    FOREACH (c IN conflicts |
      MERGE (a:Issue {name: c.a})
      MERGE (b:Issue {name: c.b})
      MERGE (a)-[:CONFLICTS_WITH]->(b)
    )
    FOREACH (d IN deps |
      MERGE (src:Issue {name: d.from})
      MERGE (dst:Issue {name: d.to})
      MERGE (src)-[:DEPENDS_ON]->(dst)
    )
    RETURN size($items) AS created, size($conflicts) AS conflicts, size($deps) AS deps;
    """
    rc, _, err, rows = run_relate(
        vault,
        ingest_sql,
        params={"items": to_create, "conflicts": conflicts, "deps": deps},
    )
    if rc != 0:
        raise RuntimeError(f"fleet ingest failed: {err}")

    queued_count = sum(1 for c in to_create if c["status"] == "queued")
    print(
        json.dumps(
            {
                "ingested": queued_count,
                "skipped": skipped,
                "conflicts_added": len(conflicts),
                "dependencies_added": len(deps),
            }
        )
    )


def cmd_claim_slots(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py claim-slots <FLEET_VAULT> <default-base>")
    vault, default_base = Path(args[0]), args[1]
    status_sql = (CYPHER_DIR / "fleet-status.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(vault, status_sql, read_only=True)
    if rc != 0 or not rows:
        raise RuntimeError(f"fleet-status failed: {err}")

    batch = rows[0]
    max_parallel = batch["max_parallel"]
    budget = batch.get("budget_tokens")
    total_tokens = batch.get("total_tokens") or 0
    if budget is not None and total_tokens >= budget:
        print(json.dumps({"claimed": [], "available_slots": 0, "reason": "budget_exhausted"}))
        return

    issues = batch["issues"]
    by_name = {i["name"]: i for i in issues}
    active = [i for i in issues if i["status"] in ("claimed", "running")]
    available = max(0, max_parallel - len(active))
    if available == 0:
        print(json.dumps({"claimed": [], "available_slots": 0, "reason": "slots_full"}))
        return

    blocked_names = {i["name"] for i in issues if i["status"] in ("claimed", "running", "waiting_human")}
    chosen = []

    for issue in issues:
        if len(chosen) >= available:
            break
        if issue["status"] != "queued":
            continue
        deps = issue.get("depends_on") or []
        if any(by_name[d]["status"] not in ("pr_open", "done") for d in deps if d in by_name):
            continue
        conflicts = issue.get("conflicts_with") or []
        if any(c in blocked_names for c in conflicts):
            continue

        stack_peer = None
        for peer_name in [*deps, *conflicts]:
            peer = by_name.get(peer_name)
            if peer and peer.get("status") == "pr_open" and peer.get("branch"):
                stack_peer = peer
                break

        base_branch = stack_peer["branch"] if stack_peer else default_base
        stacked_on = stack_peer["name"] if stack_peer else None
        chosen.append(
            {
                "name": issue["name"],
                "external_id": issue["external_id"],
                "tracker": issue["tracker"],
                "title": issue["title"],
                "feature_slug": issue["feature_slug"],
                "base_branch": base_branch,
                "stacked_on": stacked_on,
            }
        )
        blocked_names.add(issue["name"])

    if not chosen:
        print(json.dumps({"claimed": [], "available_slots": available, "reason": "none_ready"}))
        return

    claim_sql = """
    UNWIND $claims AS c
    MATCH (i:Issue {name: c.name, status: 'queued'})
    SET i.status = 'claimed', i.base_branch = c.base_branch
    FOREACH (_ IN CASE WHEN c.stacked_on IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.stacked_on = c.stacked_on)
    RETURN i.name AS name, i.external_id AS external_id, i.feature_slug AS feature_slug, i.base_branch AS base_branch, i.stacked_on AS stacked_on;
    """
    rc, _, err, claimed_rows = run_relate(vault, claim_sql, params={"claims": chosen})
    if rc != 0:
        raise RuntimeError(f"claim-slots write failed: {err}")

    claimed_set = {r["name"] for r in claimed_rows}
    final = [c for c in chosen if c["name"] in claimed_set]
    print(json.dumps({"claimed": final, "available_slots": available - len(final), "reason": "ok"}))


def cmd_update_issue(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py update-issue <FLEET_VAULT> <patch-json-file>")
    vault = Path(args[0])
    patch = json.loads(Path(args[1]).read_text(encoding="utf-8"))
    if patch.get("session") and not patch["session"].get("started_at"):
        patch["session"]["started_at"] = utc_now()

    update_sql = """
    WITH $p AS p
    MATCH (i:Issue {name: p.name})
    FOREACH (_ IN CASE WHEN p.status IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.status = p.status)
    FOREACH (_ IN CASE WHEN p.branch IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.branch = p.branch)
    FOREACH (_ IN CASE WHEN p.base_branch IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.base_branch = p.base_branch)
    FOREACH (_ IN CASE WHEN p.feature_slug IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.feature_slug = p.feature_slug)
    FOREACH (_ IN CASE WHEN p.pr_url IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.pr_url = p.pr_url)
    FOREACH (_ IN CASE WHEN p.pr_number IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET i.pr_number = p.pr_number)
    FOREACH (_ IN CASE WHEN p.skip_reason IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.skip_reason = p.skip_reason)
    FOREACH (s IN CASE WHEN p.session IS :: MAP NOT NULL THEN [p.session] ELSE [] END |
      MERGE (ses:Session {name: s.id})
      ON CREATE SET ses.backend = s.backend, ses.status = s.status, ses.started_at = s.started_at
      ON MATCH SET ses.status = s.status
      FOREACH (_ IN CASE WHEN s.completed_at IS :: STRING NOT NULL THEN [1] ELSE [] END | SET ses.completed_at = s.completed_at)
      FOREACH (_ IN CASE WHEN s.tokens_in IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET ses.tokens_in = s.tokens_in)
      FOREACH (_ IN CASE WHEN s.tokens_out IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET ses.tokens_out = s.tokens_out)
      MERGE (i)-[:RAN_IN]->(ses)
    )
    RETURN i.name AS name, i.status AS status, i.branch AS branch, i.pr_url AS pr_url, i.pr_number AS pr_number;
    """
    rc, _, err, rows = run_relate(vault, update_sql, params={"p": patch})
    if rc != 0 or not rows:
        raise RuntimeError(f"update-issue failed: {err or 'no matching issue'}")
    print(json.dumps(rows[0]))


def cmd_collect_questions(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py collect-questions <FLEET_VAULT> <GC>")
    vault, gc = Path(args[0]), Path(args[1])
    status_sql = (CYPHER_DIR / "fleet-status.cypher").read_text(encoding="utf-8")
    feature_sql = (CYPHER_DIR / "feature.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(vault, status_sql, read_only=True)
    if rc != 0 or not rows:
        raise RuntimeError(f"fleet-status failed: {err}")

    out = []
    for issue in rows[0]["issues"]:
        if issue["status"] != "waiting_human":
            continue
        fslug = issue.get("feature_slug")
        if not fslug:
            continue
        fvault = gc / "relate-code" / fslug / "vault"
        if not fvault.exists():
            continue
        frc, _, _, frows = run_relate(fvault, feature_sql, read_only=True)
        if frc != 0 or not frows:
            continue
        open_qs = [q for q in (frows[0].get("questions") or []) if q.get("status") == "open"]
        if not open_qs:
            continue
        sessions = issue.get("sessions") or []
        latest_ses = sessions[-1]["id"] if sessions else None
        out.append(
            {
                "issue": issue["name"],
                "external_id": issue["external_id"],
                "title": issue["title"],
                "feature_slug": fslug,
                "session_id": latest_ses,
                "questions": open_qs,
            }
        )
    print(json.dumps(out))


def cmd_apply_answers(args):
    if len(args) < 3:
        raise RuntimeError("usage: fleet.py apply-answers <FLEET_VAULT> <GC> <answers-json-file>")
    vault, gc = Path(args[0]), Path(args[1])
    entries = json.loads(Path(args[2]).read_text(encoding="utf-8"))
    answer_sql = (CYPHER_DIR / "answer-questions.cypher").read_text(encoding="utf-8")
    status_sql = (CYPHER_DIR / "fleet-status.cypher").read_text(encoding="utf-8")
    _, _, _, frows = run_relate(vault, status_sql, read_only=True)
    by_name = {i["name"]: i for i in (frows[0]["issues"] if frows else [])}

    resumed = []
    for entry in entries:
        issue_name = entry["issue"]
        fslug = entry["feature_slug"]
        fvault = gc / "relate-code" / fslug / "vault"
        rc, _, err, rows = run_relate(fvault, answer_sql, params={"answers": entry["answers"]})
        if rc != 0 or not rows:
            raise RuntimeError(f"answer-questions failed for {fslug}: {err}")
        row = rows[0]
        session_id = None
        issue_info = by_name.get(issue_name)
        if issue_info and issue_info.get("sessions"):
            session_id = issue_info["sessions"][-1]["id"]
        if row.get("remaining_open") == 0:
            run_relate(
                vault,
                """
                MATCH (i:Issue {name: $name})
                SET i.status = 'running'
                WITH i
                OPTIONAL MATCH (i)-[:RAN_IN]->(s:Session {status: 'parked'})
                FOREACH (_ IN CASE WHEN s IS NOT NULL THEN [1] ELSE [] END | SET s.status = 'running');
                """,
                params={"name": issue_name},
            )
        resumed.append(
            {
                "issue": issue_name,
                "feature_slug": fslug,
                "session_id": session_id,
                "answered_ids": row["answered_ids"],
                "remaining_open": row["remaining_open"],
            }
        )
    print(json.dumps({"resumed": resumed}))


def cmd_promote_shared(args):
    if len(args) < 3:
        raise RuntimeError("usage: fleet.py promote-shared <FEATURE_VAULT> <SCRIPTS_DIR> <GC>")
    fvault, scripts_dir, gc = Path(args[0]), Path(args[1]), Path(args[2])
    shared_root = gc / "relate-code" / "_shared"
    shared_scripts = shared_root / "scripts"
    shared_scripts.mkdir(parents=True, exist_ok=True)
    notes_file = shared_root / "notes.jsonl"

    scripts_promoted = 0
    if scripts_dir.exists():
        for src in scripts_dir.iterdir():
            if not src.is_file() or src.name.endswith(".tmp") or ".tmp." in src.name:
                continue
            tmp = shared_scripts / f"{src.name}.tmp.{os.getpid()}"
            shutil.copy2(src, tmp)
            tmp.chmod(tmp.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            tmp.replace(shared_scripts / src.name)
            scripts_promoted += 1

    existing_notes = set()
    if notes_file.exists():
        for line in notes_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                obj = json.loads(line)
                existing_notes.add((obj.get("category"), obj.get("text")))

    _, _, _, msgs = run_relate(
        fvault,
        "MATCH (m:Message {resolved: false, scope: 'global'}) WHERE m.category IN ['cache', 'gotcha', 'workaround', 'script'] RETURN m.category AS category, m.text AS text;",
        read_only=True,
    )
    notes_promoted = 0
    if msgs:
        with notes_file.open("a", encoding="utf-8") as fh:
            for m in msgs:
                key = (m["category"], m["text"])
                if key not in existing_notes:
                    fh.write(json.dumps({"category": m["category"], "text": m["text"], "at": utc_now()}) + "\n")
                    existing_notes.add(key)
                    notes_promoted += 1

    print(json.dumps({"scripts_promoted": scripts_promoted, "notes_promoted": notes_promoted}))


def cmd_bootstrap_shared(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py bootstrap-shared <WT> <GC>")
    wt, gc = Path(args[0]), Path(args[1])
    shared_root = gc / "relate-code" / "_shared"
    shared_scripts = shared_root / "scripts"
    target_scripts = wt / "scripts"
    target_scripts.mkdir(parents=True, exist_ok=True)

    copied = []
    if shared_scripts.exists():
        for src in shared_scripts.iterdir():
            if not src.is_file():
                continue
            dst = target_scripts / src.name
            if not dst.exists():
                shutil.copy2(src, dst)
                copied.append(src.name)

    notes_file = shared_root / "notes.jsonl"
    notes = []
    if notes_file.exists():
        for line in notes_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                notes.append(json.loads(line))

    print(json.dumps({"scripts_copied": sorted(copied), "shared_notes": notes}))


def cmd_spawn_cli(args):
    if len(args) < 4:
        raise RuntimeError("usage: fleet.py spawn-cli <opencode|claude> <WORKTREE> <LOG_FILE> <PROMPT_FILE>")
    cli, worktree, log_file, prompt_file = args[0], args[1], Path(args[2]), Path(args[3])
    if cli not in ("opencode", "claude"):
        raise RuntimeError(f"unsupported CLI backend: {cli}")
    prompt = prompt_file.read_text(encoding="utf-8")
    log_file.parent.mkdir(parents=True, exist_ok=True)
    status_file = Path(f"{log_file}.status.json")

    cmd = ["opencode", "run", prompt] if cli == "opencode" else ["claude", "-p", prompt]
    wrapper = """
import json, subprocess, sys
from datetime import datetime, timezone
from pathlib import Path
cmd = json.loads(sys.argv[1])
cwd = sys.argv[2]
log_path = Path(sys.argv[3])
status_path = Path(sys.argv[4])
started = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
status_path.write_text(json.dumps({"status": "running", "started_at": started, "log_file": str(log_path)}))
with log_path.open("w", encoding="utf-8") as lf:
    rc = subprocess.run(cmd, cwd=cwd, stdout=lf, stderr=subprocess.STDOUT).returncode
done = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
status_path.write_text(json.dumps({"status": "done" if rc == 0 else "failed", "exit_code": rc, "started_at": started, "completed_at": done, "log_file": str(log_path)}))
"""
    proc = subprocess.Popen(
        [sys.executable, "-c", wrapper, json.dumps(cmd), worktree, str(log_file), str(status_file)],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    print(json.dumps({"pid": proc.pid, "backend": "cli", "cli": cli, "status_file": str(status_file), "log_file": str(log_file)}))


def main():
    if len(sys.argv) < 2:
        raise RuntimeError(
            "usage: fleet.py <init|ingest|claim-slots|update-issue|collect-questions|apply-answers|promote-shared|bootstrap-shared|spawn-cli> ..."
        )
    cmd, rest = sys.argv[1], sys.argv[2:]
    dispatch = {
        "init": cmd_init,
        "ingest": cmd_ingest,
        "claim-slots": cmd_claim_slots,
        "update-issue": cmd_update_issue,
        "collect-questions": cmd_collect_questions,
        "apply-answers": cmd_apply_answers,
        "promote-shared": cmd_promote_shared,
        "bootstrap-shared": cmd_bootstrap_shared,
        "spawn-cli": cmd_spawn_cli,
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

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
TEMPLATE_DIR = PLUGIN_ROOT / "templates"
TOOLING_RE = re.compile(
    r"\b(relate\s*1\.\d|markdown\s+vault|codec|opencode|claude\s+code|gh\s+pr\s+checks)\b", re.I
)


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
    base = Path(gc) / "rbuild"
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
      FOREACH (_ IN CASE WHEN s.duration_ms IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET ses.duration_ms = s.duration_ms)
      FOREACH (_ IN CASE WHEN s.models_used IS :: LIST<STRING NOT NULL> THEN [1] ELSE [] END | SET ses.models_used = s.models_used)
      FOREACH (_ IN CASE WHEN s.harnesses_used IS :: LIST<STRING NOT NULL> THEN [1] ELSE [] END | SET ses.harnesses_used = s.harnesses_used)
      FOREACH (_ IN CASE WHEN s.track IS :: STRING NOT NULL THEN [1] ELSE [] END | SET ses.track = s.track)
      FOREACH (_ IN CASE WHEN s.task_runs_count IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET ses.task_runs_count = s.task_runs_count)
      FOREACH (_ IN CASE WHEN s.audits_count IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET ses.audits_count = s.audits_count)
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
        fvault = gc / "rbuild" / fslug / "vault"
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
        fvault = gc / "rbuild" / fslug / "vault"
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


def git_head_sha(repo_root=None):
    if not repo_root:
        return None
    res = subprocess.run(["git", "-C", str(repo_root), "rev-parse", "--short", "HEAD"], text=True, capture_output=True)
    return res.stdout.strip() if res.returncode == 0 else None


def cmd_promote_shared(args):
    include_all = False
    positional = []
    for a in args:
        if a == "--include-all":
            include_all = True
        else:
            positional.append(a)
    if len(positional) < 3:
        raise RuntimeError("usage: fleet.py promote-shared [--include-all] <FEATURE_VAULT> <SCRIPTS_DIR> <GC> [REPO_ROOT]")
    fvault, scripts_dir, gc = Path(positional[0]), Path(positional[1]), Path(positional[2])
    repo_root = Path(positional[3]) if len(positional) > 3 else None
    shared_root = gc / "rbuild" / "_shared"
    shared_scripts = shared_root / "scripts"
    shared_scripts.mkdir(parents=True, exist_ok=True)
    notes_file = shared_root / "notes.jsonl"
    scripts_index_file = shared_root / "scripts.json"

    _, _, _, frows = run_relate(fvault, "MATCH (f:Feature) RETURN f.name AS slug;", read_only=True)
    feature_slug = (frows[0].get("slug") if frows else None) or fvault.parent.name
    commit_sha = git_head_sha(repo_root)
    now = utc_now()

    _, _, _, script_rows = run_relate(
        fvault,
        "MATCH (sc:Script) RETURN sc.name AS name, sc.purpose AS purpose, sc.usage AS usage, coalesce(sc.durable, false) AS durable;",
        read_only=True,
    )
    script_meta = {r["name"]: r for r in script_rows}
    scripts_index = json.loads(scripts_index_file.read_text(encoding="utf-8")) if scripts_index_file.exists() else {}

    scripts_promoted = 0
    if scripts_dir.exists():
        for src in scripts_dir.iterdir():
            if not src.is_file() or src.name.endswith(".tmp") or ".tmp." in src.name:
                continue
            meta = script_meta.get(src.name) or {}
            if not include_all and not meta.get("durable", False):
                continue
            tmp = shared_scripts / f"{src.name}.tmp.{os.getpid()}"
            shutil.copy2(src, tmp)
            tmp.chmod(tmp.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            tmp.replace(shared_scripts / src.name)
            prev = scripts_index.get(src.name) or {}
            scripts_index[src.name] = {
                "name": src.name,
                "purpose": meta.get("purpose") or prev.get("purpose") or "",
                "usage": meta.get("usage") or prev.get("usage") or f"scripts/{src.name}",
                "uses": int(prev.get("uses", 0)) + 1,
                "source_feature": feature_slug,
                "promoted_at": now,
            }
            scripts_promoted += 1

    if scripts_promoted:
        tmp_idx = shared_root / f"scripts.json.tmp.{os.getpid()}"
        tmp_idx.write_text(json.dumps(scripts_index, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        tmp_idx.replace(scripts_index_file)

    stored_notes = []
    index_by_key = {}
    if notes_file.exists():
        for line in notes_file.read_text(encoding="utf-8").splitlines():
            if line.strip():
                obj = json.loads(line)
                scope = obj.get("scope") or "global"
                obj["scope"] = scope
                key = (obj.get("category"), scope, obj.get("text"))
                index_by_key[key] = len(stored_notes)
                stored_notes.append(obj)

    durable_filter = "" if include_all else " AND coalesce(m.durable, false) = true"
    _, _, _, msgs = run_relate(
        fvault,
        f"MATCH (m:Message {{resolved: false}}) WHERE m.category IN ['cache', 'gotcha', 'workaround', 'script']{durable_filter} RETURN m.category AS category, coalesce(m.scope, 'global') AS scope, m.text AS text;",
        read_only=True,
    )
    notes_promoted = 0
    changed = False
    for m in msgs:
        key = (m["category"], m["scope"], m["text"])
        if key in index_by_key:
            entry = stored_notes[index_by_key[key]]
            sources = entry.get("sources") or ([entry["source_feature"]] if entry.get("source_feature") else [])
            if feature_slug not in sources:
                sources.append(feature_slug)
                entry["sources"] = sources
                entry["uses"] = len(sources)
                entry["last_seen"] = now
                changed = True
        else:
            stored_notes.append(
                {
                    "category": m["category"],
                    "scope": m["scope"],
                    "text": m["text"],
                    "uses": 1,
                    "source_feature": feature_slug,
                    "sources": [feature_slug],
                    "created_commit": commit_sha,
                    "at": now,
                    "last_seen": now,
                }
            )
            index_by_key[key] = len(stored_notes) - 1
            notes_promoted += 1
            changed = True

    if changed:
        tmp_notes = shared_root / f"notes.jsonl.tmp.{os.getpid()}"
        tmp_notes.write_text("\n".join(json.dumps(n) for n in stored_notes) + "\n", encoding="utf-8")
        tmp_notes.replace(notes_file)

    print(json.dumps({"scripts_promoted": scripts_promoted, "notes_promoted": notes_promoted}))


def cmd_bootstrap_shared(args):
    positional = []
    target_paths = []
    max_notes = 5
    i = 0
    while i < len(args):
        if args[i] == "--paths":
            i += 1
            target_paths = [p.strip() for p in args[i].split(",") if p.strip()]
        elif args[i] == "--max-notes":
            i += 1
            max_notes = int(args[i])
        else:
            positional.append(args[i])
        i += 1

    if len(positional) < 2:
        raise RuntimeError("usage: fleet.py bootstrap-shared <WT> <GC> [--paths p1,p2] [--max-notes 5]")
    wt, gc = Path(positional[0]), Path(positional[1])
    shared_root = gc / "rbuild" / "_shared"
    shared_scripts = shared_root / "scripts"
    target_scripts = wt / "scripts"
    target_scripts.mkdir(parents=True, exist_ok=True)

    copied = []
    if shared_scripts.exists():
        for src in shared_scripts.iterdir():
            if not src.is_file() or ".tmp." in src.name:
                continue
            dst = target_scripts / src.name
            if not dst.exists():
                shutil.copy2(src, dst)
                copied.append(src.name)

    scripts_index_file = shared_root / "scripts.json"
    shared_scripts_meta = (
        list(json.loads(scripts_index_file.read_text(encoding="utf-8")).values())
        if scripts_index_file.exists()
        else []
    )

    notes_file = shared_root / "notes.jsonl"
    candidates = []
    if notes_file.exists():
        for line in notes_file.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            if TOOLING_RE.search(obj.get("text", "")):
                continue
            scope = obj.get("scope") or "global"
            obj["scope"] = scope
            if scope == "global":
                rank = 1
            elif target_paths and paths_overlap([scope], target_paths):
                rank = 0
            elif not target_paths:
                rank = 2
            else:
                continue
            candidates.append((rank, -int(obj.get("uses", 1)), obj.get("last_seen") or obj.get("at") or "", obj))

    candidates.sort(key=lambda t: (t[0], t[1], t[2]))
    selected = [c[3] for c in candidates[:max_notes]]
    print(
        json.dumps(
            {
                "scripts_copied": sorted(copied),
                "shared_scripts": sorted(shared_scripts_meta, key=lambda s: s.get("name", "")),
                "shared_notes": selected,
            }
        )
    )


def cmd_distill_candidates(args):
    if len(args) < 1:
        raise RuntimeError("usage: fleet.py distill-candidates <GC> [REPO_ROOT]")
    gc = Path(args[0])
    repo_root = Path(args[1]) if len(args) > 1 else None
    shared_root = gc / "rbuild" / "_shared"
    notes_file = shared_root / "notes.jsonl"
    scripts_index_file = shared_root / "scripts.json"
    shared_scripts_dir = shared_root / "scripts"

    scripts = []
    meta_map = json.loads(scripts_index_file.read_text(encoding="utf-8")) if scripts_index_file.exists() else {}
    if shared_scripts_dir.exists():
        for p in sorted(shared_scripts_dir.iterdir()):
            if not p.is_file() or ".tmp." in p.name:
                continue
            m = meta_map.get(p.name) or {}
            scripts.append(
                {
                    "name": p.name,
                    "path": str(p),
                    "purpose": m.get("purpose", ""),
                    "usage": m.get("usage", f"scripts/{p.name}"),
                    "uses": int(m.get("uses", 1)),
                    "source_feature": m.get("source_feature", ""),
                }
            )

    repo_gotchas = []
    tooling_issues = []
    if notes_file.exists():
        for line in notes_file.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            scope = obj.get("scope") or "global"
            if repo_root and scope != "global":
                scope_exists = (repo_root / scope).exists()
                obj["scope_exists"] = scope_exists
            if TOOLING_RE.search(obj.get("text", "")):
                tooling_issues.append(obj)
            else:
                repo_gotchas.append(obj)

    repo_gotchas.sort(key=lambda x: (-int(x.get("uses", 1)), x.get("scope", ""), x.get("text", "")))

    completed = []
    base = gc / "rbuild"
    if base.exists():
        for entry in sorted(base.iterdir()):
            if not entry.is_dir() or entry.name.startswith("_"):
                continue
            fvault = entry / "vault"
            if not fvault.exists():
                continue
            rc, _, _, rows = run_relate(
                fvault,
                "MATCH (f:Feature) RETURN f.name AS slug, f.status AS status, f.pr_url AS pr_url;",
                read_only=True,
            )
            if rc == 0 and rows and rows[0].get("status") in ("done", "active"):
                completed.append(rows[0])

    print(
        json.dumps(
            {
                "scripts": scripts,
                "repo_gotchas": repo_gotchas,
                "tooling_issues": tooling_issues,
                "features_scanned": len(completed),
            }
        )
    )


def cmd_archive_feature(args):
    if len(args) < 2:
        raise RuntimeError("usage: fleet.py archive-feature <FEATURE_VAULT> <GC>")
    fvault, gc = Path(args[0]), Path(args[1])
    feature_sql = (CYPHER_DIR / "feature.cypher").read_text(encoding="utf-8")
    telemetry_sql = (CYPHER_DIR / "telemetry.cypher").read_text(encoding="utf-8")
    frc, _, ferr, frows = run_relate(fvault, feature_sql, read_only=True)
    if frc != 0 or not frows:
        raise RuntimeError(f"feature.cypher failed: {ferr or 'no Feature node'}")
    trc, _, terr, trows = run_relate(fvault, telemetry_sql, read_only=True)
    if trc != 0:
        raise RuntimeError(f"telemetry.cypher failed: {terr}")

    feat = frows[0]
    slug = feat.get("slug") or fvault.parent.name
    decisions = [
        {
            "id": d.get("id"),
            "title": d.get("title"),
            "choice": d.get("choice"),
            "stage": d.get("stage"),
            "status": d.get("status"),
            "decided_by": d.get("decided_by"),
        }
        for d in (feat.get("decisions") or [])
    ]
    audits = [
        {
            "round": a.get("round"),
            "verdict": a.get("verdict"),
            "tests_passed": a.get("tests_passed"),
            "benchmarks_summary": a.get("benchmarks_summary"),
            "duration_ms": a.get("duration_ms"),
        }
        for a in (feat.get("audits") or [])
    ]
    task_runs = [r for r in trows if r.get("kind") == "task"]
    record = {
        "slug": slug,
        "external_id": feat.get("external_id"),
        "branch": feat.get("branch"),
        "track": feat.get("track"),
        "stage": feat.get("stage"),
        "status": feat.get("status"),
        "pr_url": feat.get("pr_url"),
        "pr_number": feat.get("pr_number"),
        "archived_at": utc_now(),
        "decisions": decisions,
        "audits": audits,
        "runs": trows,
        "totals": {
            "task_runs": len(task_runs),
            "audits": len(audits),
            "duration_ms": sum(int(r.get("duration_ms") or 0) for r in trows),
            "tokens_in": sum_measured(trows, "tokens_in"),
            "tokens_out": sum_measured(trows, "tokens_out"),
            "cache_read": sum_measured(trows, "cache_read"),
            "cache_write": sum_measured(trows, "cache_write"),
        },
    }

    shared_root = gc / "rbuild" / "_shared"
    shared_root.mkdir(parents=True, exist_ok=True)
    history_file = shared_root / "history.jsonl"
    existing = []
    replaced = False
    if history_file.exists():
        for line in history_file.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            if obj.get("slug") == slug:
                existing.append(record)
                replaced = True
            else:
                existing.append(obj)
    if not replaced:
        existing.append(record)

    tmp_hist = shared_root / f"history.jsonl.tmp.{os.getpid()}"
    tmp_hist.write_text("\n".join(json.dumps(x) for x in existing) + "\n", encoding="utf-8")
    tmp_hist.replace(history_file)

    print(
        json.dumps(
            {
                "archived": slug,
                "history_file": str(history_file),
                "task_runs": len(task_runs),
                "audits": len(audits),
                "decisions": len(decisions),
            }
        )
    )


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


def md_cell(val):
    return str(val).replace("|", "\\|").replace("\r", " ").replace("\n", " ").strip()


def format_duration(ms):
    total_ms = max(0, int(ms or 0))
    if total_ms == 0:
        return "0s"
    if total_ms < 1000:
        return f"{total_ms}ms"
    secs = round(total_ms / 1000)
    hours, rem = divmod(secs, 3600)
    mins, secs = divmod(rem, 60)
    if hours:
        return f"{hours}h {mins}m {secs}s"
    if mins:
        return f"{mins}m {secs}s"
    return f"{secs}s"


def format_int(n):
    return f"{int(n or 0):,}"


def format_tokens(v):
    return "n/a" if v is None else format_int(v)


def format_tokens_cell(tokens_in, tokens_out):
    if tokens_in is None and tokens_out is None:
        return "n/a (unmeasured)"
    return f"{format_int((tokens_in or 0) + (tokens_out or 0))} ({format_tokens(tokens_in)} in / {format_tokens(tokens_out)} out)"


def format_cache_cell(cache_read, cache_write):
    if cache_read is None and cache_write is None:
        return "n/a (unmeasured)"
    cread = format_int(cache_read) if cache_read is not None else "n/a"
    cwrite = format_int(cache_write) if cache_write is not None else "n/a"
    return f"{format_int((cache_read or 0) + (cache_write or 0))} ({cread} read / {cwrite} write)"


def sum_measured(rows, field):
    values = [r.get(field) for r in rows if r.get(field) is not None]
    return sum(int(v) for v in values) if values else None


def cmd_record_report(args):
    positional = []
    opts = {}
    i = 0
    flag_keys = {
        "--report-json",
        "--session-id",
        "--backend",
        "--status",
        "--pr-url",
        "--pr-number",
        "--branch",
        "--base-branch",
        "--tokens-in",
        "--tokens-out",
        "--cache-read",
        "--cache-write",
        "--duration-ms",
        "--models",
        "--harnesses",
    }
    while i < len(args):
        if args[i] in flag_keys and i + 1 < len(args):
            opts[args[i]] = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1
    if len(positional) < 3:
        raise RuntimeError(
            "usage: fleet.py record-report <FLEET_VAULT> <ISSUE_NAME> <FEATURE_VAULT|-> [--report-json <file>] [--session-id <id>] [--status <pr_open|done|failed>] ..."
        )

    fleet_vault = Path(positional[0])
    issue_name = positional[1]
    feature_vault_arg = positional[2]
    fvault = None if feature_vault_arg == "-" else Path(feature_vault_arg)

    report = json.loads(Path(opts["--report-json"]).read_text(encoding="utf-8")) if "--report-json" in opts else {}

    feat = {}
    telemetry_rows = list(report.get("telemetry") or [])
    message_rows = list(report.get("messages") or [])

    if fvault and fvault.exists():
        feature_sql = (CYPHER_DIR / "feature.cypher").read_text(encoding="utf-8")
        telemetry_sql = (CYPHER_DIR / "telemetry.cypher").read_text(encoding="utf-8")
        all_msgs_sql = """
        MATCH (m:Message)
        RETURN m.name AS id,
               m.category AS category,
               coalesce(m.scope, 'global') AS scope,
               m.author_task AS author_task,
               coalesce(m.durable, false) AS durable,
               coalesce(m.resolved, false) AS resolved,
               m.resolved_by AS resolved_by,
               m.text AS text,
               m.at AS at
        ORDER BY m.at, m.name;
        """
        frc, _, ferr, frows = run_relate(fvault, feature_sql, read_only=True)
        if frc != 0 or not frows:
            raise RuntimeError(f"feature.cypher failed on {fvault}: {ferr or 'no Feature node'}")
        feat = frows[0]

        trc, _, terr, trows = run_relate(fvault, telemetry_sql, read_only=True)
        if trc != 0:
            raise RuntimeError(f"telemetry.cypher failed on {fvault}: {terr}")
        telemetry_rows = trows

        mrc, _, merr, mrows = run_relate(fvault, all_msgs_sql, read_only=True)
        if mrc != 0:
            raise RuntimeError(f"message read failed on {fvault}: {merr}")
        message_rows = mrows

    feature_slug = feat.get("slug") or report.get("slug") or (fvault.parent.name if fvault else issue_name)
    branch = opts.get("--branch") or feat.get("branch") or report.get("branch")
    base_branch = opts.get("--base-branch") or feat.get("base_branch") or report.get("base_branch")
    pr_url = opts.get("--pr-url") or feat.get("pr_url") or report.get("pr_url")
    pr_number_raw = opts.get("--pr-number") if "--pr-number" in opts else (feat.get("pr_number") if feat.get("pr_number") is not None else report.get("pr_number"))
    pr_number = int(pr_number_raw) if pr_number_raw is not None and str(pr_number_raw).isdigit() else None
    track = feat.get("track") or report.get("track")

    status = opts.get("--status") or report.get("status")
    if not status:
        fstatus = feat.get("status")
        if fstatus == "done":
            status = "done" if not pr_url else "pr_open"
        elif fstatus in ("escalated", "abandoned"):
            status = "failed"
        else:
            status = "pr_open" if pr_url else "done"

    norm_telemetry = []
    models = set()
    harnesses = set()
    run_dur_sum = 0
    run_tin_sum = 0
    run_tout_sum = 0
    run_cread_sum = 0
    run_cwrite_sum = 0
    run_tin_measured = False
    run_tout_measured = False
    run_cread_measured = False
    run_cwrite_measured = False
    task_runs_count = 0
    audits_count = 0

    for row in telemetry_rows:
        kind = row.get("kind") or "task"
        subject = row.get("subject") or "unknown"
        rnd = int(row.get("round") or 1)
        verdict = row.get("verdict") if row.get("verdict") in ("pass", "fail") else "pass"
        model_used = (row.get("model_used") or "unknown").strip() or "unknown"
        harness_used = (row.get("harness_used") or "unknown").strip() or "unknown"
        dur = max(0, int(row.get("duration_ms") or 0))
        tin = int(row["tokens_in"]) if row.get("tokens_in") is not None else None
        tout = int(row["tokens_out"]) if row.get("tokens_out") is not None else None
        cread = int(row["cache_read"]) if row.get("cache_read") is not None else None
        cwrite = int(row["cache_write"]) if row.get("cache_write") is not None else None

        models.add(model_used)
        harnesses.add(harness_used)
        run_dur_sum += dur
        if tin is not None:
            run_tin_sum += tin
            run_tin_measured = True
        if tout is not None:
            run_tout_sum += tout
            run_tout_measured = True
        if cread is not None:
            run_cread_sum += cread
            run_cread_measured = True
        if cwrite is not None:
            run_cwrite_sum += cwrite
            run_cwrite_measured = True
        if kind == "audit":
            audits_count += 1
        else:
            task_runs_count += 1

        norm_telemetry.append(
            {
                "name": f"{issue_name}--{kind}-{subject}-{rnd}",
                "issue_name": issue_name,
                "feature_slug": feature_slug,
                "kind": kind,
                "subject": subject,
                "type": row.get("type"),
                "round": rnd,
                "verdict": verdict,
                "review_tier_used": row.get("review_tier_used"),
                "model_used": model_used,
                "harness_used": harness_used,
                "duration_ms": dur,
                "tokens_in": tin,
                "tokens_out": tout,
                "cache_read": cread,
                "cache_write": cwrite,
            }
        )

    for extra_m in (opts.get("--models", "").split(",") if "--models" in opts else []) + list(report.get("models_used") or []):
        if extra_m and extra_m.strip():
            models.add(extra_m.strip())
    for extra_h in (opts.get("--harnesses", "").split(",") if "--harnesses" in opts else []) + list(report.get("harnesses_used") or []):
        if extra_h and extra_h.strip():
            harnesses.add(extra_h.strip())

    norm_messages = []
    now = utc_now()
    for m in message_rows:
        orig_id = str(m.get("id") or m.get("name") or f"msg-{len(norm_messages) + 1}")
        cat = m.get("category") if m.get("category") in ("gotcha", "workaround", "conflict", "cache", "script") else "gotcha"
        text = str(m.get("text") or "").strip()
        if not text:
            continue
        norm_messages.append(
            {
                "name": f"{issue_name}--{orig_id}",
                "issue_name": issue_name,
                "feature_slug": feature_slug,
                "original_id": orig_id,
                "category": cat,
                "scope": str(m.get("scope") or "global").strip() or "global",
                "author_task": str(m.get("author_task") or "agent").strip() or "agent",
                "durable": bool(m.get("durable")),
                "resolved": bool(m.get("resolved")),
                "resolved_by": m.get("resolved_by"),
                "text": text,
                "at": str(m.get("at") or now),
            }
        )

    explicit_dur = int(opts["--duration-ms"]) if "--duration-ms" in opts else (int(report["duration_ms"]) if report.get("duration_ms") is not None else None)
    explicit_tin = int(opts["--tokens-in"]) if "--tokens-in" in opts else (int(report["tokens_in"]) if report.get("tokens_in") is not None else None)
    explicit_tout = int(opts["--tokens-out"]) if "--tokens-out" in opts else (int(report["tokens_out"]) if report.get("tokens_out") is not None else None)
    explicit_cread = int(opts["--cache-read"]) if "--cache-read" in opts else (int(report["cache_read"]) if report.get("cache_read") is not None else None)
    explicit_cwrite = int(opts["--cache-write"]) if "--cache-write" in opts else (int(report["cache_write"]) if report.get("cache_write") is not None else None)

    total_duration_ms = explicit_dur if explicit_dur is not None else run_dur_sum
    total_tokens_in = explicit_tin if explicit_tin is not None else (run_tin_sum if run_tin_measured else None)
    total_tokens_out = explicit_tout if explicit_tout is not None else (run_tout_sum if run_tout_measured else None)
    total_cache_read = explicit_cread if explicit_cread is not None else (run_cread_sum if run_cread_measured else None)
    total_cache_write = explicit_cwrite if explicit_cwrite is not None else (run_cwrite_sum if run_cwrite_measured else None)
    models_used = sorted(models)
    harnesses_used = sorted(harnesses)

    session_id = opts.get("--session-id") or report.get("session_id")
    backend = opts.get("--backend") or report.get("backend") or "openchamber"
    if not session_id:
        _, _, _, srows = run_relate(
            fleet_vault,
            """
            MATCH (i:Issue {name: $name})-[:RAN_IN]->(s:Session)
            RETURN s.name AS id, s.backend AS backend
            ORDER BY s.started_at DESC
            LIMIT 1;
            """,
            read_only=True,
            params={"name": issue_name},
        )
        if srows:
            session_id = srows[0]["id"]
            backend = srows[0].get("backend") or backend
        else:
            session_id = f"{issue_name}-session"

    ses_status = "failed" if status == "failed" else "done"
    payload = {
        "issue_name": issue_name,
        "status": status,
        "feature_slug": feature_slug,
        "branch": branch,
        "base_branch": base_branch,
        "pr_url": pr_url,
        "pr_number": pr_number,
        "session": {
            "id": session_id,
            "backend": backend,
            "status": ses_status,
            "started_at": now,
            "completed_at": now,
            "duration_ms": total_duration_ms,
            "tokens_in": total_tokens_in,
            "tokens_out": total_tokens_out,
            "cache_read": total_cache_read,
            "cache_write": total_cache_write,
            "models_used": models_used,
            "harnesses_used": harnesses_used,
            "track": track,
            "task_runs_count": task_runs_count,
            "audits_count": audits_count,
        },
        "telemetry": norm_telemetry,
        "messages": norm_messages,
    }

    write_sql = """
    WITH $p AS p
    MATCH (i:Issue {name: p.issue_name})
    SET i.status = p.status, i.feature_slug = p.feature_slug
    FOREACH (_ IN CASE WHEN p.branch IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.branch = p.branch)
    FOREACH (_ IN CASE WHEN p.base_branch IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.base_branch = p.base_branch)
    FOREACH (_ IN CASE WHEN p.pr_url IS :: STRING NOT NULL THEN [1] ELSE [] END | SET i.pr_url = p.pr_url)
    FOREACH (_ IN CASE WHEN p.pr_number IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET i.pr_number = p.pr_number)
    MERGE (ses:Session {name: p.session.id})
    ON CREATE SET ses.backend = p.session.backend, ses.status = p.session.status, ses.started_at = p.session.started_at
    ON MATCH SET ses.status = p.session.status
    SET ses.completed_at = p.session.completed_at,
        ses.duration_ms = p.session.duration_ms,
        ses.tokens_in = p.session.tokens_in,
        ses.tokens_out = p.session.tokens_out,
        ses.cache_read = p.session.cache_read,
        ses.cache_write = p.session.cache_write,
        ses.models_used = p.session.models_used,
        ses.harnesses_used = p.session.harnesses_used,
        ses.task_runs_count = p.session.task_runs_count,
        ses.audits_count = p.session.audits_count
    FOREACH (_ IN CASE WHEN p.session.track IS :: STRING NOT NULL THEN [1] ELSE [] END | SET ses.track = p.session.track)
    MERGE (i)-[:RAN_IN]->(ses)
    FOREACH (rt IN p.telemetry |
      MERGE (t:RunTelemetry {name: rt.name})
      SET t.issue_name = rt.issue_name,
          t.feature_slug = rt.feature_slug,
          t.kind = rt.kind,
          t.subject = rt.subject,
          t.round = rt.round,
          t.verdict = rt.verdict,
          t.model_used = rt.model_used,
          t.harness_used = rt.harness_used,
          t.duration_ms = rt.duration_ms
      FOREACH (_ IN CASE WHEN rt.type IS :: STRING NOT NULL THEN [1] ELSE [] END | SET t.type = rt.type)
      FOREACH (_ IN CASE WHEN rt.review_tier_used IS :: STRING NOT NULL THEN [1] ELSE [] END | SET t.review_tier_used = rt.review_tier_used)
      FOREACH (_ IN CASE WHEN rt.tokens_in IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET t.tokens_in = rt.tokens_in)
      FOREACH (_ IN CASE WHEN rt.tokens_out IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET t.tokens_out = rt.tokens_out)
      FOREACH (_ IN CASE WHEN rt.cache_read IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET t.cache_read = rt.cache_read)
      FOREACH (_ IN CASE WHEN rt.cache_write IS :: INTEGER NOT NULL THEN [1] ELSE [] END | SET t.cache_write = rt.cache_write)
      MERGE (i)-[:HAS_TELEMETRY]->(t)
    )
    FOREACH (m IN p.messages |
      MERGE (bm:BoardMessage {name: m.name})
      SET bm.issue_name = m.issue_name,
          bm.feature_slug = m.feature_slug,
          bm.original_id = m.original_id,
          bm.category = m.category,
          bm.scope = m.scope,
          bm.author_task = m.author_task,
          bm.durable = m.durable,
          bm.resolved = m.resolved,
          bm.text = m.text,
          bm.at = m.at
      FOREACH (_ IN CASE WHEN m.resolved_by IS :: STRING NOT NULL THEN [1] ELSE [] END | SET bm.resolved_by = m.resolved_by)
      MERGE (i)-[:HAS_MESSAGE]->(bm)
    )
    RETURN i.name AS issue, i.status AS status, ses.name AS session_id;
    """
    rc, _, err, rows = run_relate(fleet_vault, write_sql, params={"p": payload})
    if rc != 0 or not rows:
        raise RuntimeError(f"record-report failed: {err or f'issue {issue_name} not found'}")

    print(
        json.dumps(
            {
                "issue": issue_name,
                "feature_slug": feature_slug,
                "status": status,
                "session_id": session_id,
                "telemetry_recorded": len(norm_telemetry),
                "messages_recorded": len(norm_messages),
                "duration_ms": total_duration_ms,
                "tokens_in": total_tokens_in,
                "tokens_out": total_tokens_out,
                "cache_read": total_cache_read,
                "cache_write": total_cache_write,
                "models_used": models_used,
                "harnesses_used": harnesses_used,
            }
        )
    )


def build_stacked_chains(issues):
    by_name = {iss["name"]: iss for iss in issues}
    stacked = [iss for iss in issues if iss.get("stacked_on")]
    if not stacked:
        return []
    parents = {iss["stacked_on"] for iss in stacked}
    tips = [iss for iss in stacked if iss["name"] not in parents]
    if not tips:
        tips = stacked
    chains = []
    for tip in tips:
        parts = []
        cur = tip
        seen = set()
        while cur and cur["name"] not in seen:
            seen.add(cur["name"])
            label = f"{cur['external_id']} (`{cur.get('branch') or cur['name']}`)"
            parts.append(label)
            parent_name = cur.get("stacked_on")
            if parent_name and parent_name in by_name:
                cur = by_name[parent_name]
            else:
                if cur.get("base_branch"):
                    parts.append(f"`{cur['base_branch']}`")
                break
        chains.append(" → ".join(parts))
    return chains


def cmd_summary(args):
    positional = []
    gc = None
    complete = False
    as_json = False
    i = 0
    while i < len(args):
        if args[i] == "--gc" and i + 1 < len(args):
            gc = Path(args[i + 1])
            i += 2
        elif args[i] == "--complete":
            complete = True
            i += 1
        elif args[i] == "--json":
            as_json = True
            i += 1
        else:
            positional.append(args[i])
            i += 1
    if not positional:
        raise RuntimeError("usage: fleet.py summary <FLEET_VAULT> [--gc <GC>] [--complete] [--json]")
    vault = Path(positional[0])

    if complete:
        now = utc_now()
        crc, _, cerr, _ = run_relate(
            vault,
            "MATCH (b:Batch) SET b.status = 'done', b.completed_at = $at RETURN b.name AS batch;",
            params={"at": now},
        )
        if crc != 0:
            raise RuntimeError(f"failed to mark batch complete: {cerr}")

    status_sql = (CYPHER_DIR / "fleet-status.cypher").read_text(encoding="utf-8")
    rc, _, err, rows = run_relate(vault, status_sql, read_only=True)
    if rc != 0 or not rows:
        raise RuntimeError(f"fleet-status failed: {err or 'no Batch node found'}")
    data = rows[0]
    issues = data.get("issues") or []

    status_counts = {}
    all_sessions = []
    all_telemetry = []
    all_messages = []
    models_all = set()
    harnesses_all = set()
    model_stats = {}

    for iss in issues:
        st = iss.get("status") or "unknown"
        status_counts[st] = status_counts.get(st, 0) + 1
        for s in iss.get("sessions") or []:
            all_sessions.append(s)
            for m in s.get("models_used") or []:
                models_all.add(m)
            for h in s.get("harnesses_used") or []:
                harnesses_all.add(h)
        for rt in iss.get("telemetry") or []:
            all_telemetry.append((iss, rt))
            m = rt.get("model_used") or "unknown"
            h = rt.get("harness_used") or "unknown"
            models_all.add(m)
            harnesses_all.add(h)
            entry = model_stats.setdefault(m, {"runs": 0, "passes": 0, "duration_ms": 0, "tokens_in": None, "tokens_out": None})
            entry["runs"] += 1
            if rt.get("verdict") == "pass":
                entry["passes"] += 1
            entry["duration_ms"] += int(rt.get("duration_ms") or 0)
            if rt.get("tokens_in") is not None:
                entry["tokens_in"] = (entry["tokens_in"] or 0) + int(rt["tokens_in"])
            if rt.get("tokens_out") is not None:
                entry["tokens_out"] = (entry["tokens_out"] or 0) + int(rt["tokens_out"])
        for bm in iss.get("messages") or []:
            all_messages.append((iss, bm))

    task_runs_count = sum(1 for _, rt in all_telemetry if rt.get("kind") == "task")
    audits_count = sum(1 for _, rt in all_telemetry if rt.get("kind") == "audit")
    total_dur = int(data.get("total_duration_ms") or 0) or sum(int(rt.get("duration_ms") or 0) for _, rt in all_telemetry)
    total_tin = data.get("total_tokens_in") if data.get("total_tokens_in") is not None else sum_measured([rt for _, rt in all_telemetry], "tokens_in")
    total_tout = data.get("total_tokens_out") if data.get("total_tokens_out") is not None else sum_measured([rt for _, rt in all_telemetry], "tokens_out")
    total_toks = None if total_tin is None and total_tout is None else (total_tin or 0) + (total_tout or 0)
    total_cread = data.get("total_cache_read") if data.get("total_cache_read") is not None else sum_measured([rt for _, rt in all_telemetry], "cache_read")
    total_cwrite = data.get("total_cache_write") if data.get("total_cache_write") is not None else sum_measured([rt for _, rt in all_telemetry], "cache_write")

    summary_obj = {
        "schema": "rfleet.summary.v1",
        "batch": data.get("batch"),
        "source": data.get("source"),
        "status": data.get("status"),
        "started_at": data.get("created_at"),
        "completed_at": data.get("completed_at"),
        "issues_total": len(issues),
        "status_counts": status_counts,
        "sessions_count": len(all_sessions),
        "task_runs_count": task_runs_count,
        "audits_count": audits_count,
        "total_duration_ms": total_dur,
        "total_tokens_in": total_tin,
        "total_tokens_out": total_tout,
        "total_tokens": total_toks,
        "cache_read": total_cread,
        "cache_write": total_cwrite,
        "models_used": sorted(models_all),
        "harnesses_used": sorted(harnesses_all),
        "model_breakdown": model_stats,
        "messages_count": len(all_messages),
        "stacked_chains": build_stacked_chains(issues),
        "issues": [
            {
                "name": iss["name"],
                "external_id": iss["external_id"],
                "status": iss["status"],
                "feature_slug": iss.get("feature_slug"),
                "branch": iss.get("branch"),
                "base_branch": iss.get("base_branch"),
                "stacked_on": iss.get("stacked_on"),
                "pr_url": iss.get("pr_url"),
                "pr_number": iss.get("pr_number"),
            }
            for iss in issues
        ],
    }

    if as_json:
        print(json.dumps(summary_obj, indent=2))
        return

    ordered_statuses = ["done", "pr_open", "running", "waiting_human", "queued", "failed", "skipped"]
    parts = [f"{status_counts[s]} {s}" for s in ordered_statuses if status_counts.get(s)]
    for s, c in sorted(status_counts.items()):
        if s not in ordered_statuses and c:
            parts.append(f"{c} {s}")
    issues_summary = f"{len(issues)} total ({', '.join(parts)})" if parts else "0 total"

    if model_stats:
        mb_lines = ["| Model | Runs | Pass Rate | Duration | Tokens In | Tokens Out |", "| --- | ---: | ---: | ---: | ---: | ---: |"]
        for m in sorted(model_stats):
            st = model_stats[m]
            rate = f"{round((st['passes'] / st['runs']) * 100)}%" if st["runs"] else "—"
            mb_lines.append(
                f"| `{md_cell(m)}` | {st['runs']} | {rate} | {format_duration(st['duration_ms'])} | {format_tokens(st['tokens_in'])} | {format_tokens(st['tokens_out'])} |"
            )
        model_breakdown_section = "\n".join(mb_lines)
    else:
        model_breakdown_section = "_No per-run telemetry recorded._"

    if issues:
        iss_lines = [
            "| Issue | Status | Track | PR / Branch | Stacked On | Duration | Tokens (in / out) | Models |",
            "| --- | --- | --- | --- | --- | ---: | ---: | --- |",
        ]
        for iss in issues:
            sessions = iss.get("sessions") or []
            latest_ses = sessions[-1] if sessions else {}
            track = latest_ses.get("track") or "—"
            pr_or_branch = f"[#{iss['pr_number']}]({iss['pr_url']})" if iss.get("pr_url") and iss.get("pr_number") else (iss.get("pr_url") or (f"`{iss['branch']}`" if iss.get("branch") else "—"))
            stacked_on = f"`{iss['stacked_on']}`" if iss.get("stacked_on") else "—"
            iss_dur = sum(int(s.get("duration_ms") or 0) for s in sessions) or sum(int(rt.get("duration_ms") or 0) for rt in (iss.get("telemetry") or []))
            iss_tin = sum_measured(sessions, "tokens_in")
            if iss_tin is None:
                iss_tin = sum_measured(iss.get("telemetry") or [], "tokens_in")
            iss_tout = sum_measured(sessions, "tokens_out")
            if iss_tout is None:
                iss_tout = sum_measured(iss.get("telemetry") or [], "tokens_out")
            iss_models = sorted(
                {m for s in sessions for m in (s.get("models_used") or [])}
                | {rt.get("model_used") for rt in (iss.get("telemetry") or []) if rt.get("model_used")}
            )
            models_col = ", ".join(f"`{md_cell(m)}`" for m in iss_models) if iss_models else "—"
            title_cell = f"{md_cell(iss['external_id'])}: {md_cell(iss['title'])}"
            iss_lines.append(
                f"| {title_cell} | `{md_cell(iss['status'])}` | {md_cell(track)} | {pr_or_branch} | {stacked_on} | {format_duration(iss_dur)} | {format_tokens(iss_tin)} / {format_tokens(iss_tout)} | {models_col} |"
            )
        issues_table = "\n".join(iss_lines)
    else:
        issues_table = "_No issues in batch._"

    chains = build_stacked_chains(issues)
    stacked_chains_section = "\n".join(f"- {c}" for c in chains) if chains else "_None._"

    if all_messages:
        msg_lines = [
            "| Issue | Category | Scope | Durable | Resolved | Author | Message |",
            "| --- | --- | --- | --- | --- | --- | --- |",
        ]
        for iss, bm in all_messages:
            msg_lines.append(
                f"| {md_cell(iss['external_id'])} | `{md_cell(bm['category'])}` | `{md_cell(bm['scope'])}` | {'yes' if bm.get('durable') else 'no'} | {'yes' if bm.get('resolved') else 'no'} | `{md_cell(bm['author_task'])}` | {md_cell(bm['text'])} |"
            )
        messages_section = "\n".join(msg_lines)
    else:
        messages_section = "_No message board entries recorded._"

    sf_lines = []
    for iss in issues:
        if iss.get("status") in ("skipped", "failed"):
            reason = iss.get("skip_reason") or "failed during execution"
            sf_lines.append(f"- **{iss['external_id']}** (`{iss['status']}`): {reason}")
    skipped_failed_section = "\n".join(sf_lines) if sf_lines else "_None._"

    next_steps = []
    pr_issues = [iss for iss in issues if iss.get("pr_url")]
    if pr_issues:
        next_steps.append(f"- Review and merge {len(pr_issues)} draft PR(s) listed above.")
    has_shared = False
    if gc:
        shared_root = gc / "rbuild" / "_shared"
        has_shared = (shared_root / "notes.jsonl").exists() or (shared_root / "scripts.json").exists()
    elif any(bm.get("durable") for _, bm in all_messages):
        has_shared = True
    if has_shared:
        next_steps.append("- Run `/rbuild:distill` to curate durable scripts and repo gotchas into a maintenance draft PR.")
    cleanup_slugs = [iss["feature_slug"] for iss in issues if iss.get("feature_slug") and iss.get("status") in ("pr_open", "done")]
    if cleanup_slugs:
        next_steps.append(f"- Clean up merged worktrees later via `/rbuild:cleanup <slug>` ({', '.join(f'`{s}`' for s in cleanup_slugs)}).")
    if not next_steps:
        next_steps.append("- No follow-up actions required.")
    next_steps_section = "\n".join(next_steps)

    template = (TEMPLATE_DIR / "fleet-summary.md").read_text(encoding="utf-8")
    replacements = {
        "batch": str(data.get("batch") or "unknown"),
        "source": str(data.get("source") or "unknown"),
        "status": str(data.get("status") or "active"),
        "started_at": str(data.get("created_at") or "—"),
        "completed_at": str(data.get("completed_at") or "in progress"),
        "max_parallel": str(data.get("max_parallel") or 10),
        "budget": f"{format_int(data['budget_tokens'])} tokens" if data.get("budget_tokens") else "unbounded",
        "issues_summary": issues_summary,
        "sessions_count": str(len(all_sessions)),
        "task_runs_count": str(task_runs_count),
        "audits_count": str(audits_count),
        "total_duration": format_duration(total_dur),
        "total_tokens": format_tokens_cell(total_tin, total_tout),
        "cached_tokens": format_cache_cell(total_cread, total_cwrite),
        "models_used": ", ".join(f"`{m}`" for m in sorted(models_all)) if models_all else "—",
        "harnesses_used": ", ".join(f"`{h}`" for h in sorted(harnesses_all)) if harnesses_all else "—",
        "messages_count": str(len(all_messages)),
        "model_breakdown_section": model_breakdown_section,
        "issues_table": issues_table,
        "stacked_chains_section": stacked_chains_section,
        "messages_section": messages_section,
        "skipped_failed_section": skipped_failed_section,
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
            "usage: fleet.py <init|ingest|claim-slots|update-issue|record-report|summary|collect-questions|apply-answers|promote-shared|bootstrap-shared|distill-candidates|archive-feature|spawn-cli> ..."
        )
    cmd, rest = sys.argv[1], sys.argv[2:]
    dispatch = {
        "init": cmd_init,
        "ingest": cmd_ingest,
        "claim-slots": cmd_claim_slots,
        "update-issue": cmd_update_issue,
        "record-report": cmd_record_report,
        "summary": cmd_summary,
        "collect-questions": cmd_collect_questions,
        "apply-answers": cmd_apply_answers,
        "promote-shared": cmd_promote_shared,
        "bootstrap-shared": cmd_bootstrap_shared,
        "distill-candidates": cmd_distill_candidates,
        "archive-feature": cmd_archive_feature,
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

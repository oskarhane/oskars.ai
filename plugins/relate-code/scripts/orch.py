#!/usr/bin/env python3
import json
import os
import random
import subprocess
import sys
import time
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
CYPHER_DIR = PLUGIN_ROOT / "cypher"


def run_git(args, cwd=None):
    res = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True)
    return res.returncode, res.stdout.strip(), res.stderr.strip()


def run_relate(vault, sql, read_only=False, params=None, fetch_params=None):
    args = ["relate", "query", "--database", str(vault), "--mode", "jsonl"]
    if read_only:
        args.append("--read-only=live")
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
        branch = f"relate-code/{feature}/{slug}"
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
                "MATCH (n:Task {slug: $slug}) RETURN coalesce(n.paths, []) AS paths;",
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
    task_branch = f"relate-code/{feature}/{slug}"
    verdict = json.loads(Path(verdict_file).read_text(encoding="utf-8"))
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


def main():
    if len(sys.argv) < 2:
        raise RuntimeError("usage: orch.py <worktrees|auto-gate|land-and-record> ...")
    cmd, rest = sys.argv[1], sys.argv[2:]
    if cmd == "worktrees":
        cmd_worktrees(rest)
    elif cmd == "auto-gate":
        cmd_auto_gate(rest)
    elif cmd == "land-and-record":
        cmd_land_and_record(rest)
    else:
        raise RuntimeError(f"unknown command: {cmd}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)

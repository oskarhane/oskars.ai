---
description: Resumes an interrupted or escalated Relate Code run from its local Relate Markdown vault — safely checks already-merged task branches, recovers interrupted task worktrees, resets orphaned in_progress tasks, and continues automatically from the preserved stage through a green draft PR.
---

Resume the Relate Code feature `$ARGUMENTS` (feature slug).

**CRITICAL: run in the main conversation context, never inside a forked subagent.**

## Step 0: Resolve vault & worktree

- `GC` = `git rev-parse --git-common-dir` (absolute path).
- If `$ARGUMENTS` is empty and exactly one directory exists under `<GC>/relate-code/`, use it; else list existing slugs and ask.
- `WT` = `GC/relate-code/<slug>`, `VAULT` = `WT/vault`, `SCRIPTS` = `WT/scripts`, `INBOX` = `WT/inbox`.
- Verify `relate --version` (`>= 1.4.0`) and that `VAULT` exists.
- Read `${CLAUDE_PLUGIN_ROOT}/cypher/feature.cypher` (`--read-only=live --mode jsonl`) to get `branch`, `base_branch`, `stage`, `status`, `pr_number`, and `ci_status`.
- Resolve `FT` (feature worktree) from `branch` via `git worktree list --porcelain` (re-attach `git worktree add WT/tree <branch>` if unchecked-out). Never touch the main checkout.

## Step 1: Inspect state & recover safely

Run in parallel (`--read-only=live --mode jsonl`):
- `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher` (if rows returned, repair violations before proceeding)
- `${CLAUDE_PLUGIN_ROOT}/cypher/status.cypher`
- `${CLAUDE_PLUGIN_ROOT}/cypher/attention.cypher`

Recovery rules:
1. **Check already-merged `in_progress` tasks BEFORE touching `INBOX` or resetting status**:
   For each `in_progress` task `<task-slug>`:
   - Check `git -C FT merge-base --is-ancestor "relate-code/<slug>/<task-slug>" HEAD` (if branch exists).
   - If already merged into `FT` AND `<INBOX>/<task-slug>.json` exists: finish recording it via `${CLAUDE_PLUGIN_ROOT}/cypher/record.cypher` instead of re-running it, then remove its worktree/branch and inbox file.
   - If already merged into `FT` with NO `<INBOX>/<task-slug>.json`: surface this anomaly to the user (revert merge or supply outputs) rather than silently duplicating commits.
   - Otherwise (not merged): keep its surviving task worktree intact so earlier commits are reused, and reset it to `pending` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-status.cypher` (`--param 'update={"slugs":["..."],"status":"pending"}'`).
2. Sweep any orphaned `relate-code/<slug>/*` worktrees whose task is already `completed` or `cancelled` (`git worktree remove --force`, `git branch -D`).
3. Clear remaining stale `INBOX` files (`find "$INBOX" -type f -delete`).
4. **Handle `waiting_human`, `escalated`, or `failed` tasks**:
   - If `Feature.status == 'done'` → report completion with PR URL and telemetry roll-up, then stop.
   - If `Feature.status == 'waiting_human'`: check `questions` from `feature.cypher`. If any are still `open`, ask the user and record via `${CLAUDE_PLUGIN_ROOT}/cypher/answer-questions.cypher` (which automatically flips `status = 'active'` once all are answered). If all are already `answered`, fold the answers into `Design`/`Decision` nodes and continue.
   - If `Feature.status == 'escalated'` or any task is `failed`: show the escalation reason / last `failed_criteria` and ask the user whether to retry (reset failed task(s) to `pending`), skip (`cancelled`), or provide a new `Decision` to mutate the graph. Once resolved, set `Feature.status = 'active'` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher`.

## Step 2: Continue automatically

Load the `/relate-code:relate-code` skill via the skill mechanism (never read its raw `SKILL.md` off disk, so OpenCode runtime translations remain active) and continue cleanly from the preserved state:
- If any `Task` is open (`pending` or `frontier` or `blocked`) → set `stage = 'execute'` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` and enter Stage 4.
- Else dispatch by preserved `Feature.stage`:
  - `triage` → Stage 0 (skipping already-created worktree/vault)
  - `design` → Stage 1
  - `spec` → Stage 2
  - `extract` → Stage 3
  - `execute` → Stage 4
  - `audit` → Stage 5
  - `pr` → Stage 6 (if `pr_number` already set, push any new commits and watch CI; else open draft PR).

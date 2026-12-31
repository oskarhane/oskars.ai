---
description: Resumes an interrupted or escalated rbuild run from its local Relate Markdown vault — safely checks already-merged task branches, recovers interrupted task worktrees, resets orphaned in_progress tasks, and continues automatically from the preserved stage through a green draft PR.
---

Resume the rbuild feature `$ARGUMENTS` (feature slug).

**CRITICAL: run in the main conversation context, never inside a forked subagent.**

## Step 0: Resolve vault & worktree

- If `$ARGUMENTS` is empty, run `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" paths`: if exactly one feature has `vault_exists: true`, use its slug; else list existing slugs and ask.
- Run `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" paths <slug>` to resolve `GC` (`gc`), `WT` (`wt`), `VAULT` (`vault` — persistent XDG vault with legacy `<GC>/rbuild/<slug>/vault` fallback), `SCRIPTS` (`scripts`), and `INBOX` (`inbox`).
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
   - Check `git -C FT merge-base --is-ancestor "rbuild/<slug>/<task-slug>" HEAD` (if branch exists).
   - If already merged into `FT` AND `<INBOX>/<task-slug>.json` exists: finish recording it via `${CLAUDE_PLUGIN_ROOT}/cypher/record.cypher` instead of re-running it (pass measured tokens under the `measured` sub-map, e.g. `--param 'verdict={...,"measured":{"tokens_in":N,"tokens_out":N,"cache_read":N,"cache_write":N}}'`), then remove its worktree/branch and inbox file.
   - If already merged into `FT` with NO `<INBOX>/<task-slug>.json`: surface this anomaly to the user (revert merge or supply outputs) rather than silently duplicating commits.
   - Otherwise (not merged): keep its surviving task worktree intact so earlier commits are reused, and reset it to `pending` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-status.cypher` (`--param 'update={"slugs":["..."],"status":"pending"}'`).
2. Sweep any orphaned `rbuild/<slug>/*` worktrees whose task is already `completed` or `cancelled` (`git worktree remove --force`, `git branch -D`).
3. Clear remaining stale `INBOX` files (`find "$INBOX" -type f -delete`).
4. **Handle `waiting_human`, `escalated`, or `failed` tasks**:
   - If `Feature.status == 'done'` → report completion with PR URL and telemetry roll-up, then stop.
   - If `Feature.status == 'waiting_human'`: check `questions` from `feature.cypher`. If any are still `open`, ask the user and record via `${CLAUDE_PLUGIN_ROOT}/cypher/answer-questions.cypher` (which automatically flips `status = 'active'` once all are answered). If all are already `answered`, fold the answers into `Design`/`Decision` nodes and continue.
   - If `Feature.status == 'escalated'` or any task is `failed`: show the escalation reason / last `failed_criteria` and ask the user whether to retry (reset failed task(s) to `pending`), skip (`cancelled`), or provide a new `Decision` to mutate the graph. Once resolved, set `Feature.status = 'active'` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher`.

## Step 2: Continue automatically

Set `<plugin>` = `${CLAUDE_PLUGIN_ROOT}` and read **only** the active stage contract directly (never load all stages upfront):
- If any `Task` is open (`pending`, `frontier`, or `blocked`) → set `stage = 'execute'` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` and read `${CLAUDE_PLUGIN_ROOT}/stages/04_execute.md`.
- Else read the stage file matching preserved `Feature.stage`:
  - `triage` → `${CLAUDE_PLUGIN_ROOT}/stages/00_triage.md` (skipping already-created worktree/vault)
  - `design` → `${CLAUDE_PLUGIN_ROOT}/stages/01_design.md`
  - `spec` → `${CLAUDE_PLUGIN_ROOT}/stages/02_spec.md`
  - `extract` → `${CLAUDE_PLUGIN_ROOT}/stages/03_extract.md`
  - `execute` → `${CLAUDE_PLUGIN_ROOT}/stages/04_execute.md`
  - `audit` → `${CLAUDE_PLUGIN_ROOT}/stages/05_audit.md`
  - `pr` → `${CLAUDE_PLUGIN_ROOT}/stages/06_pr.md` (if `pr_number` already set, push any new commits and watch CI; else open draft PR).

Apply the standing invariants from `/rbuild:rbuild` (always isolated worktree, context-blind orchestrator, auto-advance through Stage 6).

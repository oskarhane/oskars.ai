---
description: Removes a Relate Code feature's entire local footprint — feature and task git worktrees, local branches, Relate Markdown vault, Code Mode scripts, and inbox — after checking graph state and whether commits genuinely landed, with one explicit confirmation. Local only; never touches remote or user's main checkout.
---

Remove the local footprint of Relate Code feature `$ARGUMENTS` (explicit slug required).

**CRITICAL: local only, destructive, confirmed once.** Never delete remote branches, never close PRs, never touch the user's main checkout.

## Step 0: Require explicit slug

Never infer the slug. If `$ARGUMENTS` is empty, list directories under `<git-common-dir>/relate-code/` and stop, asking the user to re-invoke with a slug.

## Step 1: Inventory git & vault state (read-only)

1. Resolve paths: `GC` = `git rev-parse --git-common-dir`, `WT` = `GC/relate-code/<slug>`, `VAULT` = `WT/vault`.
2. If `VAULT` exists: verify `relate --version` (`>= 1.4.0`), then run in parallel (`--read-only=live --mode jsonl`):
   - `${CLAUDE_PLUGIN_ROOT}/cypher/feature.cypher`
   - `${CLAUDE_PLUGIN_ROOT}/cypher/status.cypher`
   - `${CLAUDE_PLUGIN_ROOT}/cypher/attention.cypher`
3. Resolve `BRANCH` and `BASE` before any git checks:
   - `BRANCH`: from `feature.cypher`'s `branch`, else `git -C WT/tree branch --show-current` if `WT/tree` exists, else `git branch --list '*/<slug>' '<slug>' --format='%(refname:short)' | head -1`.
   - `BASE`: from `feature.cypher`'s `base_branch`, else `gh repo view --json defaultBranchRef -q .defaultBranchRef.name 2>/dev/null || git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || echo main`.
4. Locate `FT` (registered worktree matching `BRANCH` opened by relate-code — never the user's main checkout) and any leftover task worktrees/branches matching `relate-code/<slug>/*`.
5. Check uncommitted changes in `FT` (`git -C FT status --porcelain`).
6. **Check whether `BRANCH` genuinely landed** (when `BRANCH` exists):
   - Merged into base branch: `git merge-base --is-ancestor "$BRANCH" "$BASE"` (or `origin/$BASE`), OR
   - Merged PR: `gh pr list --head "$BRANCH" --state merged --json number -q 'length > 0'`, OR
   - Contained in *another* local branch (explicitly excluding `BRANCH` itself): `git branch --contains "$BRANCH" --format='%(refname:short)' | grep -vxF "$BRANCH"`.
   - **Always** check local-only commits: `git log --oneline "$BRANCH" --not --exclude="$BRANCH" --branches --remotes --tags | head -20`. Never treat a pushed unmerged draft PR branch (`BRANCH@{upstream}`) as merged.

## Step 2: Confirm once

Present the full inventory:
- `BRANCH` & genuinely landed vs unmerged status (plus any local-only commits that would be lost)
- `FT` and uncommitted files (if any)
- Leftover task worktrees & branches
- `VAULT` (Markdown vault), `SCRIPTS`, `INBOX` under `WT`
- Open/in-progress/failed tasks (warn if a run might still be active)

Ask once for confirmation. If declined, delete nothing and stop.

## Step 3: Archive, promote, and delete in safe order

1. **Preserve durable knowledge, fleet records & telemetry before deleting `WT`** (when `VAULT` exists):
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" promote-shared "$VAULT" "$WT/scripts" "$GC" ${FT:+"$FT"}
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" archive-feature "$VAULT" "$GC"
   ```
   If this feature belonged to an active fleet batch under `<GC>/relate-code/_fleet/<batch>/vault`, also ensure `fleet.py record-report "<FLEET_VAULT>" "<ISSUE_NAME>" "$VAULT"` has been run so its per-run telemetry and message board entries live permanently in the fleet vault before deleting `WT`.
   This captures any late CI-fix durable notes/scripts into `_shared/` and appends one compact decisions + audit + telemetry record into `<GC>/relate-code/_shared/history.jsonl`.
2. Remove leftover task worktrees (`git worktree remove --force`) and delete `relate-code/<slug>/*` branches (`git branch -D`).
3. Remove `FT` (only if opened by relate-code, never the user's main checkout): `git worktree remove --force FT`.
4. Delete `BRANCH`: try `git branch -d "$BRANCH"` first; fall back to `git branch -D "$BRANCH"` only if Step 1 confirmed it landed OR the user explicitly confirmed deleting the listed unmerged/local-only commits.
5. Remove `WT` (`rm -rf WT`), `rmdir GC/relate-code 2>/dev/null || true`, and `git worktree prune`.

## Step 4: Report

Report what was archived/promoted (`_shared/history.jsonl` + any durable notes/scripts), what was removed, and anything kept (e.g. remote branch untouched).

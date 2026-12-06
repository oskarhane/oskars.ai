---
description: Distills accumulated per-repo _shared/ Code Mode scripts and high-signal blackboard gotchas into a clean, curated maintenance draft PR (repo scripts + terse AGENTS.md/CLAUDE.md invariants) inside an isolated git worktree, while surfacing external tooling issues separately.
---

Distill accumulated local Relate Code learnings in this repo into a clean, human-reviewable maintenance draft PR (never mixed into feature PRs).

## Step 0: Collect Candidates

Resolve `GC` = `git rev-parse --git-common-dir` (absolute), `REPO_ROOT` = `git rev-parse --show-toplevel`, `BASE` = repo default branch.

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" distill-candidates "$GC" "$REPO_ROOT"
```

If `scripts` and `repo_gotchas` are both empty, report any `tooling_issues` and stop — nothing to distill.

## Step 1: Curate Strictly (High Signal Only)

Read existing `AGENTS.md`, `CLAUDE.md`, and the repo's script directory (`scripts/` or equivalent convention) to avoid duplicating anything already documented.

Apply a strict filter:
- **Docs over outputs (never promote past outputs as templates)**: promote only durable reusable scripts and verified codebase constraints/invariants — never copy past task deliverables or one-off PR summaries into repo docs.
- **Single canonical home**: write repo-wide invariants once in `AGENTS.md` (or directory-level `AGENTS.md` matching `scope`); never duplicate rules into both `AGENTS.md` and `CLAUDE.md` (keep `CLAUDE.md` as `@AGENTS.md` or follow the repo's existing pointer convention).
- **Keep durable scripts** that save real tokens/time across future sessions (repro helpers, scoped lint/test wrappers, isolated bench runners; shell scripts must start with `set -euo pipefail`). Drop one-off scratch scripts.
- **Keep durable repo gotchas/invariants** — cite exact files/symbols, verify every cited path/symbol still exists in `HEAD` (`scope_exists != false`), and compress each to one terse bullet.
- **Exclude `tooling_issues`** (external CLI/harness/codec bugs) from the repo PR — list them separately in your final report as candidate issues for the upstream tool instead of polluting `AGENTS.md`.
- **Keep everything direct and concise**: never add speculative abstractions, verbose prose, or comments inside promoted scripts.

If nothing survives curation, report what was dropped (plus any `tooling_issues`) and stop.

## Step 2: Apply in an Isolated Git Worktree

Never touch the user's main checkout.

1. Create a worktree off `<BASE>` (`WT` = `<GC>/relate-code/_distill/<date>`, branch `<prefix>/relate-code-distill-<date>`).
2. Add curated scripts into the repo's script directory (with `chmod +x`) and add curated bullets to `AGENTS.md` (or directory-level `AGENTS.md` matching `scope`, following existing repo style).
3. Smoke-test each added script (syntax check / `--help` / dry run) and run repo lint/format checks if applicable.
4. Commit concisely (`chore: distill reusable agent scripts and codebase gotchas`) and push.
5. Open a **draft PR** (`gh pr create --draft --base <BASE>`) listing every promoted script, every added gotcha (with source feature), and what was deliberately excluded.

## Step 3: Report

Report:
- Draft PR URL (always left as draft for human review)
- Promoted scripts and gotchas
- Any external `tooling_issues` surfaced separately for filing upstream.

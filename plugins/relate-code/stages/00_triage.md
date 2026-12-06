# Stage 0: Triage, Worktree & Vault Setup

One job: resolve input, open an isolated feature git worktree (`FT`), initialize the local Relate Markdown vault, and classify `track` (`fast | standard`).

## Inputs
- Working: `$ARGUMENTS` (prompt, Linear card/URL, GitHub issue URL, or file path; optional `--headless`, `--external-id <id>`, `--base <branch>`)
- Reference (selective): `<plugin>/reference/adaptive-review.md` (§1 Proportionality Tracks only)

**Do NOT load:** Stages 01–06 yet, full `ontology.md`, or `agents/*.md`.

## Process
1. Verify `relate --version` (`>= 1.4.0`) and `python3 --version` (`>= 3.9`).
2. Fetch/read any URL, issue ID, or file path in `$ARGUMENTS`. Derive kebab-case `slug` (≤4 words, outcome-focused), `HEADLESS` (`--headless`), `EXTERNAL_ID` (`--external-id`), and `BASE` (`--base`, else repo default branch).
3. Resolve paths: `GC` = `git rev-parse --git-common-dir` (absolute), `WT` = `GC/relate-code/<slug>`, `VAULT` = `WT/vault`, `SCRIPTS` = `WT/scripts`, `INBOX` = `WT/inbox`.
4. Resolve `FT` (isolated feature worktree — never touch the user's main checkout):
   - If `cwd` is already an isolated git worktree on `<prefix>/<slug>` (e.g. spawned by Fleet / OpenChamber `session.create(worktree: ...)`): `FT = cwd`.
   - Else if a worktree on `<branch>` exists and `VAULT` exists: hand off to `/relate-code:resume <slug>`.
   - Else attach or create `FT` (`WT/tree`, or harness worktree convention) on `<prefix>/<slug>` forked from `BASE` (prefix from project/user instructions, else dominant `git branch --list` prefix, fallback `relate-code`).
5. Triage `track`: `fast` (1–3 files or sharp complete spec) vs `standard` (multi-file, codebase integration, perf/memory critical, or underspecified).
6. Write `$WT/stage0.json` (`{name, branch, base_branch, external_id?, track, input: {kind, source_ref, raw_text}}`) and run:
   ```bash
   mkdir -p "$WT" "$SCRIPTS" "$INBOX"
   python3 "<plugin>/scripts/orch.py" init-feature "$VAULT" "$WT/stage0.json"
   python3 "<plugin>/scripts/fleet.py" bootstrap-shared "$WT" "$GC"
   ```
   Seed returned `shared_notes` (≤5, preserving each note's `scope`) via `orch.py post-msg` and register copied `shared_scripts` via `<plugin>/cypher/script-register.cypher`. If `Cargo.toml` exists in `FT`, post a `global` `cache` note recommending `CARGO_TARGET_DIR=<FT>/target`.

## Outputs
- Isolated worktree `FT` + initialized Markdown vault `VAULT` (`Feature` + `Input`, `stage = 'design'`).

## Check
`orch.py init-feature` exits `0` and `FT` is on `<branch>` (never main checkout). Auto-advance to `stages/01_design.md`.

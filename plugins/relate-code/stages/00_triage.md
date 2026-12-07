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
5. **Triage `track` (parallelize real fan-out; keep cohesive work `fast`)**:
   - **`fast` (default for cohesive work)**: well-specified change fitting in **≤ 5 tightly coupled files** or one coherent context (including its unit tests) — **even if it modifies existing modules or is a performance fix**. If 2 disjoint parts can genuinely run in parallel (zero file overlap, e.g. code + independent benchmark harness), `fast.json` can chart **2 parallel tasks**.
   - **`standard`**: whenever **2+ independent subsystems/modules/layers** can genuinely run **in parallel** (maximize real fan-out!) OR the destination/architecture is genuinely underspecified/ambiguous.
6. Write compact `$WT/stage0.json` (`{name, branch, base_branch, external_id?, track, input: {kind, source_ref, raw_text}}`) and run:
   ```bash
   mkdir -p "$WT" "$SCRIPTS" "$INBOX"
   python3 "<plugin>/scripts/orch.py" init-feature "$VAULT" "$WT/stage0.json"
   python3 "<plugin>/scripts/fleet.py" bootstrap-shared "$WT" "$GC"
   ```
   Seed returned `shared_notes` (≤5, preserving each note's `scope`) via `orch.py post-msg` and register copied `shared_scripts` via `<plugin>/cypher/script-register.cypher`. If `Cargo.toml` exists in `FT`, post a `global` `cache` note recommending `CARGO_TARGET_DIR=<FT>/target`.
7. **Fast-track shortcut**: if `track == 'fast'` and input is unambiguous, read the 1–5 relevant files directly in `FT` (**read-only — never run builds, tests, or perf repros in Stage 0**), write **one compact `$WT/fast.json` (≤ 3 KB)** with `{destination, priorities, architecture, integration_plan, decisions?, acceptance (1–3 bullets), tasks (1 code task including its own unit tests — or 2 parallel disjoint tasks if they genuinely run concurrently with zero file overlap)}`, run:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-fast "$VAULT" "$WT/fast.json"
   ```
   and **jump straight to `stages/04_execute.md`** (skipping separate `design.json`/`spec.json`/`tasks.json` files!).

## Outputs
- Isolated worktree `FT` + initialized Markdown vault `VAULT` (`stage = 'execute'` on `fast`, else `'design'`).

## Check
`init-feature` (and `save-fast` on `fast`) exits `0` with `FT` on `<branch>`. Auto-advance to `stages/04_execute.md` (`fast`) or `stages/01_design.md` (`standard`).

# Stage 0: Triage & Lean Fast-Track Execution

One job: classify `track` (`fast | standard`). For cohesive `fast` tasks, execute end-to-end cleanly in an isolated git worktree (`FT`) using the 2-command vault flow; for genuine multi-subsystem parallel work or ambiguous designs, initialize `standard` track and hand off to Stage 1.

## Inputs
- Working: `$ARGUMENTS` (prompt, Linear card/URL, GitHub issue URL, or file path; optional `--headless`, `--external-id <id>`, `--base <branch>`)
- Reference (selective): `<plugin>/reference/adaptive-review.md` (§1 Proportionality Tracks only)

**Do NOT load:** Stages 01–05 on `fast` track, full `ontology.md`, or `agents/*.md`.

## Process

### Track Classification
- **`fast` (default for cohesive features & fixes)**: well-specified work fitting in one coherent context (typically 1–12 related files sharing invariants) — even when modifying existing modules or fixing performance/correctness.
- **`standard`**: genuinely **2+ independent subsystems/modules/layers** that can execute in parallel across separate worktrees, OR an ambiguous design needing multi-round human Q&A (`stages/01_design.md` → `05_audit.md`).

### Fast Track (2-Command Vault, Repo-Native Design — Skip Stages 01–05!)
1. **Setup in ONE command** (pass `--base <branch>`, `--external-id <id>`, and `--prefix <prefix>` if project/user instructions specify a branch prefix; no `stage0.json`, `fast.json`, `dispatch.cypher`, or `inbox/*.json`):
   ```bash
   python3 "<plugin>/scripts/orch.py" fast-start <kebab-slug> [--base <branch>] [--prefix <prefix>] [--external-id <id>]
   ```
   Parse `{wt, ft, vault, scripts, branch, base, shared_notes}` from stdout and note any relevant `shared_notes`. Do ALL file reads, edits, tests, and commits inside `<ft>`. If `Cargo.toml` exists and `CARGO_TARGET_DIR` is unset, export `CARGO_TARGET_DIR=<ft>/target`.
2. **Explore & Design in the Repo's Native Idioms (read-only)**:
   - Read the relevant code and callers in `<ft>` directly (no builds/tests yet).
   - Design using the codebase's existing types, ownership boundaries, and conventions:
     - Single owner for each invariant, predicate, cache, and rollback/teardown path (no raw-pointer or Debug-string cache keys, no mismatched predicates, no duplicated teardown).
     - **Forbid implicit state machines**: never encode lifecycle/mode phases via tangled booleans, nullable/optional field combinations, or scattered flags — model stateful flows as an **explicit state machine** (typed state enum/tagged union + explicit transitions) and **test its valid & invalid transitions**.
     - Clean data/type shapes (prefer extending an existing struct/plan/enum over threading bare booleans through many signatures, adding `foo`/`foo_with` wrapper families, or scattering out-parameters across unrelated arms).
   - **Opt-in Pre-Edit Design Critic (ONLY if `$RBUILD_CRITIC_MODEL` is set in the environment — skip by default)**:
     - When pairing a fast coder with a stronger critic model (`[ -n "${RBUILD_CRITIC_MODEL:-}" ]`), write concise task requirements to `<wt>/spec.txt` (≤2.5 KB) and a 10–15 line design sketch to `<wt>/design.txt`, then run:
       ```bash
       python3 "<plugin>/scripts/critic.py" --mode design --worktree "<ft>" --spec-file "<wt>/spec.txt" --design-file "<wt>/design.txt"
       ```
       Incorporate valid architectural risks before editing — **never copy critic rationale into code or doc comments**.
3. **Implement Cleanly in `<ft>`**:
   - Write minimal, direct, idiomatic code (prefer no abstraction unless keeping it direct is awkward; no unrelated refactors, no deleted pre-existing assertions, no test-only hooks in production hot paths).
   - **ZERO added narrative/inline comments** (`//`, `#`, `/*`) or verbose multi-line `///` doc prose (keep only compiler/linter directives and concise public API docs where required).
   - Add focused tests covering every requirement + edge case, including **at least one test exercising the real public API / full-pipeline entry point** (catch parser/planner/serialization/transaction-boundary behavior, not only isolated internal helpers; never copy-paste identical tests across two files).
4. **Verify Proportionally in `<ft>`** (synchronously, NEVER `sleep`-poll):
   - Run formatter check, scoped lint/typecheck on touched crate(s)/package(s), scoped unit tests (`--lib <module>`), and your new public-API/integration test(s).
   - Never run unfiltered multi-minute mega suites or unoptimized base binaries on large perf inputs (cap ad-hoc CLI/perf checks with `timeout 30`).
5. **Pre-Commit Self-Review & Commit**:
   - Read `git -C <ft> diff` once before committing: trim any redundant branch/wrapper/helper you added, strip any added narrative/doc-comment prose, and confirm every requirement is proven end-to-end.
   - Commit cleanly on `<branch>` inside `<ft>`.
6. **Finish in ONE command**:
   ```bash
   python3 "<plugin>/scripts/orch.py" fast-finish "<vault>" pass <elapsed_ms> "<1-line summary>" [--tokens-in <n>] [--tokens-out <n>] [--cache-read <n>] [--cache-write <n>]
   ```
   Measure tokens via the `rbuild_usage` tool with `$OPENCODE_SESSION_ID` (OpenCode); omit the flags when unmeasured (summary renders n/a, never 0).
   If running in a local sandbox with no git remote, run `python3 "<plugin>/scripts/orch.py" summary "<vault>" --worktree "<ft>"`, present the rendered summary + `` ```json rbuild-summary `` block verbatim, and **STOP HERE**. Otherwise proceed directly to `stages/06_pr.md`.

### Standard Track (Multi-Subsystem Parallel Work or Ambiguous Design)
1. Verify `relate --version >= 1.4.0` and `python3 --version >= 3.9`. Fetch/read any URL, issue ID, or file path in `$ARGUMENTS`; derive kebab-case `slug`, `HEADLESS`, `EXTERNAL_ID`, and `BASE`.
2. Resolve paths via `python3 "<plugin>/scripts/orch.py" paths <slug>` (`GC`, `WT`, `VAULT` under `${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/features/<slug>/vault`, `SCRIPTS` at `WT/scripts`, `INBOX` at `WT/inbox`), and isolated worktree `FT` (reuse current worktree if already on `<prefix>/<slug>`, hand off to `/rbuild:resume <slug>` if both worktree and `VAULT` exist, else attach/create `FT` at `WT/tree` on `<prefix>/<slug>` where `<prefix>` comes from project/user instructions, else dominant `git branch --list` prefix, fallback `feat` — never `rbuild`, which is reserved for `rbuild/<slug>/<task>` task branches).
3. Write compact `$WT/stage0.json` (`{name, branch, base_branch, external_id?, track: "standard", input: {kind, source_ref, raw_text}}`), run `orch.py init-feature "$VAULT" "$WT/stage0.json"` + `fleet.py bootstrap-shared "$WT" "$GC"` (seed ≤5 `shared_notes` and register `shared_scripts`; if `Cargo.toml` exists post `CARGO_TARGET_DIR=<FT>/target`), and advance to `stages/01_design.md`.

## Outputs
- `fast`: committed & verified branch in `FT`, `Audit` recorded in `VAULT` (`stage = 'pr'`).
- `standard`: isolated worktree `FT` + initialized Markdown vault `VAULT` (`stage = 'design'`).

## Check
- `fast`: `orch.py fast-finish` exits `0`, `git -C <ft> status --porcelain` is clean, and commits are ahead of `<base>`. Proceed directly to `stages/06_pr.md` (or stop cleanly if no remote).
- `standard`: `orch.py init-feature` exits `0` with `FT` on `<branch>`. Auto-advance to `stages/01_design.md`.

---
description: Runs the full autonomous Relate Code workflow end-to-end inside an isolated git worktree backed by a local Relate Markdown vault — Triage (fast/standard), front-loaded Design + Decision log, FeatureSpec, test-first Task extraction, parallel worktree execution with adaptive review, live Agent Message Board, Code Mode scripts (3+ steps), per-task telemetry, end-to-end Audit, and Green Draft PR.
---

Run the autonomous Relate Code pipeline for `$ARGUMENTS` (a prompt, Linear card/URL, GitHub issue URL, or file path; optional flags: `--headless`, `--external-id <id>`, `--base <branch>`).

**CRITICAL: run in the main conversation context, never inside a forked subagent.** This skill dispatches parallel subagents and owns vault lifecycle writes.

Read `${CLAUDE_PLUGIN_ROOT}/reference/ontology.md`, `${CLAUDE_PLUGIN_ROOT}/reference/cypher.md`, and `${CLAUDE_PLUGIN_ROOT}/reference/adaptive-review.md` before starting.

## Store & Concurrency Rules

- Verify `relate --version` (`>= 1.4.0`) first. If missing or older, stop and instruct the user to install/upgrade Relate.
- Every `relate query` uses `--mode jsonl` and never `--timings`.
- Reads use `--read-only=live`. Orchestrator writes use buffered-stdin retry (up to 5 tries on exit `5` `storage locked`, sleeping `0.2`–`0.9`s, buffering stdin before looping per `${CLAUDE_PLUGIN_ROOT}/reference/cypher.md`) because subagents may perform fast direct writes for `Message` and `Script` nodes.
- Never open raw vault Markdown files to hand-edit them — always mutate via Cypher.
- Never touch the user's main checkout or switch its branch. **Every run — including `fast` track — works in an isolated git worktree.**

## Stage 0: Triage, Worktree & Markdown Vault

1. **Resolve input.** If `$ARGUMENTS` contains a file path, URL, Linear ID, or GitHub issue, fetch/read its full content now.
2. **Derive slug & base branch.**
   - Slug: kebab-case, ≤4 words, outcome-focused (`streaming-csv-parser`).
   - `BASE`: `--base <branch>` if supplied (e.g. stacked fleet branch), else default branch via `gh repo view --json defaultBranchRef -q .defaultBranchRef.name 2>/dev/null || git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || git branch --show-current`.
   - `EXTERNAL_ID`: value of `--external-id <id>` when supplied (optional canonical tracker key such as `linear:ENG-142` or `github:org/repo#88`).
   - `HEADLESS`: `true` if `--headless` is set (fleet-managed non-blocking mode).
3. **Create/reuse feature git worktree (mandatory).**
   Resolve absolute paths:
   - `GC` = `git rev-parse --git-common-dir`
   - `WT` = `GC/relate-code/<slug>`
   - `VAULT` = `WT/vault`
   - `SCRIPTS` = `WT/scripts`
   - `INBOX` = `WT/inbox`
   - `FT` = `WT/tree` (or the harness's worktree convention if one is explicitly configured/established; resolve worktrees by branch, never hardcode assumptions).
   Determine branch `<prefix>/<slug>` using project/user branch convention first (e.g. `oskar/` from CLAUDE.md/AGENTS.md, else dominant pattern in `git branch --list`, fallback `relate-code`).
   - If `cwd` is already an isolated git worktree on the target feature branch (e.g. spawned by `/relate-code:fleet` or OpenChamber `session.create(worktree: ...)`): reuse `FT = cwd` directly!
   - Else if a worktree on `<branch>` already exists and `VAULT` exists → hand off to `/relate-code:resume <slug>`.
   - Else if `<branch>` exists unchecked-out → `git worktree add FT <branch>`.
   - Else → `git worktree add FT -b <prefix>/<slug> "$BASE"`.
4. **Triage proportionality track (`fast | standard`)** per `${CLAUDE_PLUGIN_ROOT}/reference/adaptive-review.md`:
   - `fast`: small/focused change (1–3 files) or sharp, complete spec → skip research fan-out, skip unnecessary user prompts, minimal tasks (1 task if one context cleanly owns it).
   - `standard`: multi-file feature, codebase integration, performance/memory critical, or underspecified input.
5. **Initialize vault, bootstrap `_shared`, and persist `Feature` + `Input` in one call** (never hand-author raw Cypher for Stages 0–3 — use `orch.py` JSON commands to avoid escaping/splitting bugs):
   Write `$WT/stage0.json` (`{name, branch, base_branch, external_id?, track, input: {kind, source_ref, raw_text}}`) and run:
   ```bash
   mkdir -p "$WT" "$SCRIPTS" "$INBOX"
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" init-feature "$VAULT" "$WT/stage0.json"
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" bootstrap-shared "$WT" "$GC" [--paths p1,p2]
   ```
   Seed any returned `shared_notes` (≤5, already scope-filtered) preserving each note's original `scope` via `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" post-msg "$VAULT" <cat> <scope> orchestrator "<text>"`, and register any copied `shared_scripts` via `${CLAUDE_PLUGIN_ROOT}/cypher/script-register.cypher`.
   *(Tip for compiled repos like Rust: if `Cargo.toml` exists in `FT`, post a `global` `cache` note recommending `CARGO_TARGET_DIR=<FT>/target` so task worktrees reuse compiled dependencies.)*

## Stage 1: Design (Front-Loaded Alignment)

1. **Codebase research (skip fan-out on `fast`; read key files directly instead).**
   On `standard`, dispatch 1–3 parallel read-only `relate-code-researcher` subagents against `FT` (`Agent file: ${CLAUDE_PLUGIN_ROOT}/agents/relate-code-researcher.md`) to map existing architecture, relevant modules, conventions, and constraints.
2. **Assess ambiguity & quality priorities.**
   Check whether the input already makes these clear:
   - **Destination**: one-line statement of what is true once done.
   - **Quality priorities**: ranked priorities (e.g. correctness, performance, memory footprint, latency, maintainability, backwards compatibility).
   - **Architecture / key trade-offs**: only genuinely open choices.
3. **Prompt user ONLY if needed (front-loaded).**
   - If clear (especially on `fast` or a thorough spec), ask nothing and proceed.
   - If `HEADLESS` is `true` and genuine ambiguities exist: persist one `(:Question {name: 'q-1', text, options, stage: 'design', status: 'open', at})` per question linked `(:Feature)-[:HAS_QUESTION]->(:Question)`, set `f.status = 'waiting_human'` (preserving `f.stage = 'design'`) in one statement, reply `PARKED_QUESTIONS <slug> <count>`, and stop cleanly so the Fleet coordinator can batch questions without stalling other slots.
   - Otherwise (interactive): ask in concise batched rounds (≤5 questions per round) and fold answers in immediately.
4. **Persist `Design` + `Decision` nodes atomically.**
   Write `$WT/design.json` (`{destination, priorities, architecture, constraints, findings, decisions: [{title, choice, rationale, alternatives_ruled_out, decided_by}]}`) and run:
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" save-design "$VAULT" "$WT/design.json"
   ```
5. **Auto-advance immediately to Stage 2.**

## Stage 2: Plan (`FeatureSpec`)

1. **Deep integration inspection** (lightweight direct read on `fast`; targeted inspection or `relate-code-researcher` on `standard`):
   - Exact files, types, interfaces, and existing helpers to integrate with (and reuse).
   - Exact test runner, linter, typechecker, and benchmark infrastructure in `FT`.
2. **Author & persist `FeatureSpec` + `Acceptance` nodes atomically.**
   Write `$WT/spec.json` (`{title, in_scope, out_of_scope, integration_plan, technologies, test_strategy, benchmark_strategy, acceptance: [{text, verification_method}], decisions?: [...]}`) and run:
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" save-spec "$VAULT" "$WT/spec.json"
   ```
   Prompt the user *only* if deep code inspection uncovers a genuine contradiction, breaking change, or hidden scope choice.
3. **Auto-advance immediately to Stage 3.**

## Stage 3: Extract Tasks (Narrow Scope, Test-First, Advisory Model Hints)

1. **Decompose `Design` + `FeatureSpec` + `Decision`s into `Task` nodes.**
   - Narrowly scoped, crisp tasks — **never split for ceremony** (on `fast`, a single `code` task is often ideal).
   - Apply the **cut test**: declare `inputs: [{key, shape, from_task, from_key}]` *only* when a task reads an upstream task's output (`orch.py save-tasks` auto-wires `Field` names, `FROM`, and `DEPENDS_ON` cleanly). Independent tasks have no `from_task` and run concurrently.
   - Each task defines: `name` (kebab-case), `title`, `type` (`research|code|test|harness|decision|verify|chore`), concrete narrow `acceptance` bullets, `test_plan`, advisory `model_hint` (`cheap|medium|large`), `review_tier` (`auto` for isolated new files/tests/harnesses/chores; `targeted` for integrating into existing modules; `deep` for high-risk concurrency/security/migration), `failure_policy` (`retry|fallback|skip|escalate|stop`), `paths` (expected repo path prefixes), `outputs: [{key, shape}]`, `satisfies: ['a-1', ...]`, and optional `governed_by: ['d-1', ...]`.
2. **Test- & benchmark-first harnessing.**
   - Whenever `Design.priorities` emphasizes performance, memory footprint, latency, or tricky correctness invariants, chart an upfront `harness` task (`type: 'harness'`) to build an isolated benchmark or test harness that implementation tasks measure against and Stage 5 executes.
3. **Chart unresolved unknowns as `research` tasks.**
   - Anything needing live code probing or baseline measurement becomes a Wave 0 `research` task whose output can dynamically spawn or refine implementation tasks in Stage 4.
4. **Write tasks & validate in one call.**
   Write `$WT/tasks.json` (`{tasks: [...]}`) and run:
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" save-tasks "$VAULT" "$WT/tasks.json"
   ```
   `save-tasks` atomically writes every `Task`, `Field`, `FROM`, `DEPENDS_ON`, `SATISFIES`, and `GOVERNS`, advances `stage = 'execute'`, and runs `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher` (exiting non-zero if any violation exists). Fix any reported violation before proceeding.
5. **Auto-advance immediately to Stage 4.**

## Stage 4: Execute (Dynamic Dataflow, Adaptive Review, Board, Code Mode, Telemetry)

Clear `INBOX` before starting (`find "$INBOX" -type f -delete`).

Loop until `${CLAUDE_PLUGIN_ROOT}/cypher/dispatch.cypher` returns no rows and zero subagents (implementers or reviewers) are in flight:

1. **CLAIM**: run `${CLAUDE_PLUGIN_ROOT}/cypher/dispatch.cypher` (with buffered-stdin retry).
2. **DISPATCH (parallel, warm retry handles)**:
   - **Fast 1-task shortcut (no nested worktree)**: if `Feature.track == 'fast'` and there is only **1** task in the entire graph (zero concurrent siblings), run it directly in `FT` (already an isolated git worktree — never main checkout) on `BRANCH`, passing `--no-merge` to `land-and-record` so compiled repos don't build a second `target/`/`node_modules`.
   - Otherwise, for all file-touching claimed tasks (`code`, `test`, `harness`, `chore`), create/reuse their git worktrees in **one call**:
     ```bash
     python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" worktrees "$WT" "$BRANCH" <slug1> <slug2> ...
     ```
     (Follow harness worktree placement instead when one is explicitly configured.)
   - For read-only types (`research`, `decision`, `verify`), pass `FT` (read-only).
   - Record dispatch start time (`started_at`, `START_MS`) and launch every claimed task in parallel (`run_in_background: true` / `background: true`):
     - **Fresh attempt** (attempt 1, `fallback`, or resumed with no live session handle): dispatch `relate-code-implementer` with the one-line handle prompt:
       ```text
       relate-code task `<task-slug>`. Vault: <VAULT>. Worktree: <worktree>. Feature branch: <BRANCH>. Agent file: ${CLAUDE_PLUGIN_ROOT}/agents/relate-code-implementer.md.
       ```
       Retain the subagent's handle (`sessionID` / agent resume ID).
     - **Warm retry** (`retry` policy with an existing subagent handle from attempt 1 — ONLY after Step 4 recorded the failed attempt!): resume that implementer handle directly with a terse delta prompt carrying only the failed criteria (`Retry <task-slug>. Fix these failed criteria, re-run checks, rewrite <INBOX>/<task-slug>.json, reply done <task-slug>:\n- <criterion>`), avoiding cold-start re-reads.
   - **Stay context-blind while subagents run**: do NOT read task diffs, deliverable JSONs, or agent files into the orchestrator context while waiting — end the turn and let the subagent wake you.
   - `model_hint` is advisory — do not apply a hardcoded model map; capture actual `model_used`, `harness_used`, `tokens_in`, `tokens_out`, and elapsed `duration_ms` from the subagent run.
3. **ADAPTIVE REVIEW**: when an implementer finishes:
   - `failed <task-slug>: <reason>` or missing `<INBOX>/<task-slug>.json` → verdict `fail`.
   - `done <task-slug>` (or `done <task-slug> [uncertain]`):
     - Determine effective review tier:
       - Promote to `deep` if retry (`attempt > 1`), `[uncertain]` reply tag, or previous merge conflict.
       - Otherwise use the task's `review_tier` (`auto | targeted | deep`).
     - **`auto`**: run the mechanical gate in one call:
       ```bash
       python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" auto-gate "$VAULT" "$INBOX" "$BRANCH" <task-slug> [worktree]
       ```
       - `ok: true` → `verdict: pass` with zero LLM reviewer spin-up.
       - `ok: false` only due to `out-of-scope change:` → promote to `targeted` LLM review; any missing/invalid output fails immediately.
     - **`targeted`** / **`deep`**: dispatch a **fresh** `relate-code-reviewer` **in background** (`run_in_background: true` / `background: true`; batch up to 4 `targeted` tasks without letting a straggler stall; run `deep` alone) using this exact one-line prompt per task (never open `relate-code-reviewer.md` in the orchestrator):
       ```text
       relate-code task `<task-slug>` [tier:<targeted|deep>]. Vault: <VAULT>. Worktree: <worktree>. Feature branch: <BRANCH>. Agent file: ${CLAUDE_PLUGIN_ROOT}/agents/relate-code-reviewer.md.
       ```
4. **LAND + RECORD + CLEANUP (ALWAYS run on BOTH pass and fail — before any retry!)**:
   - **Never skip recording a failed attempt**: always run `orch.py land-and-record` (with `--no-merge` on fail) BEFORE re-dispatching a warm/cold retry, so every attempt's `TaskRun`, telemetry, and `failed_criteria` are persisted in the vault and `attempt` increments accurately (and so `dispatch.cypher` re-claims it cleanly).
   - Compute `completed_at`, `duration_ms`, and (on fail) `next_status` + optional `cancel_reason` according to `failure_policy` and `attempt`:
     - `retry` (`attempt < 2`) → `next_status: 'pending'` (keeps worktree + warm subagent handle)
     - `fallback` (`attempt < 2`) → `next_status: 'pending'` (pass `--drop-worktree` so next attempt forks fresh off `BRANCH` with a cold implementer)
     - `skip` → `next_status: 'cancelled'`, `cancel_reason: 'skipped per failure_policy'`
     - `escalate`, `stop`, or exhausted `retry`/`fallback` (`attempt >= 2`) → `next_status: 'failed'`
   - Write the verdict JSON to `<INBOX>/<task-slug>.verdict.json` (`slug`, `verdict`, `review_tier_used`, `failed_criteria`, `model_used`, `harness_used`, `started_at`, `completed_at`, `duration_ms`, optional `tokens_in`/`tokens_out`, and on fail `next_status`/`cancel_reason`) and run:
     ```bash
     python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" land-and-record "$VAULT" "$INBOX" "$FT" "$WT" "$BRANCH" <task-slug> "<INBOX>/<task-slug>.verdict.json" [--worktree <worktree>] [--no-merge] [--drop-worktree]
     ```
     This atomically captures `PRE_MERGE_HEAD`, merges sequentially into `FT` (aborting & failing on conflict), executes `record.cypher` with exit-5 retry, rolls back `FT` on record error or downgrade, cleans `INBOX` only on exit `0`, and removes merged/terminal task worktrees and branches.
   - On `stop` policy with `status: 'failed'`, claim nothing more and drain in-flight tasks.
5. **DYNAMIC GRAPH MUTATION (atomic)**:
   - After a `research` task completes: read its output values; if findings call for new tasks or a new decision, execute the entire mutation (create `Decision`, create `Task`/`Field`/`DEPENDS_ON`/`FROM`/`SATISFIES`/`SPAWNED_BY`/`GOVERNS` nodes/edges) in **one** Cypher statement, then run `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher`.
   - On `CONTRADICTS <id>` or mid-run discovery invalidating a planned task/decision: in **one** Cypher statement, supersede the old `Decision` (`status = 'superseded'`), create the new `Decision` (`stage: 'execute'`, `status: 'active'`, `SUPERSEDES` old, `GOVERNS` `FeatureSpec` and/or affected tasks), cancel obsolete pending/blocked tasks (`status = 'cancelled'`, `cancel_reason`, `CANCELS`), and spawn replacements (`origin: 'decision'`, `SPAWNS`, `SATISFIES`). Run `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher`. Prompt the user *only* if this alters a user-locked destination or scope.
7. Immediately run `${CLAUDE_PLUGIN_ROOT}/cypher/dispatch.cypher` again after every record or mutation.
8. When frontier is empty and nothing is in flight:
   - Check `${CLAUDE_PLUGIN_ROOT}/cypher/attention.cypher` (`--read-only=live`). If any `failed` tasks remain, update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` with `status = 'escalated'` (preserving `stage = 'execute'`) and report clearly to the user.
   - Else check `Feature.pr_number` via `${CLAUDE_PLUGIN_ROOT}/cypher/feature.cypher`:
     - If `pr_number` is set (returning from a Stage 6 CI fix): update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` (`stage = 'pr'`) and **return to Stage 6 step 6** (push & re-watch CI).
     - Otherwise: update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` (`stage = 'audit'`) and **auto-advance immediately to Stage 5**.

## Stage 5: End-to-End Audit & Auto-Remediation

Run up to 3 audit rounds (fresh `relate-code-auditor` runs the full suite, benchmarks, and real end-to-end user execution for user-facing features in `FT`):

1. Dispatch fresh `relate-code-auditor` in `FT` (foreground) with **only the one-line handle prompt** (keep the orchestrator context-blind — never paste `feature.cypher` JSON into the prompt; the auditor reads the vault live itself):
   ```text
   relate-code audit `<slug>`. Vault: <VAULT>. Worktree: <FT>. Feature branch: <BRANCH>. Base branch: <BASE>. Scripts: <SCRIPTS>. Agent file: ${CLAUDE_PLUGIN_ROOT}/agents/relate-code-auditor.md.
   ```
   Capture timing & telemetry (`model_used`, `harness_used`, `duration_ms`, `tokens_in`, `tokens_out`).
2. Parse closing block (`AUDIT_VERDICT`, `TESTS_PASSED`, `BENCHMARKS`, and any `BLOCKER:` lines).
3. **If `AUDIT_VERDICT: pass`**: persist `Audit` + `stage = 'pr'` atomically via `${CLAUDE_PLUGIN_ROOT}/cypher/record-audit.cypher` (`next_stage: "pr"`), then **auto-advance immediately to Stage 6**.
4. **If `AUDIT_VERDICT: fail`**:
   - If `round >= 3`: persist `Audit` + `status = 'escalated'` via `${CLAUDE_PLUGIN_ROOT}/cypher/record-audit.cypher` (`next_status: "escalated"`, keeping `stage = 'audit'`), relay the blocking findings verbatim to the user, and stop.
   - Otherwise: persist `Audit` via `${CLAUDE_PLUGIN_ROOT}/cypher/record-audit.cypher`, then in **one** Cypher statement convert each `BLOCKER:` into narrowly scoped remediation `Task` node(s) (`origin: 'audit'`, `SPAWNED_BY` the `Audit` node) and set `f.stage = 'execute'`. Validate via `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher`, execute Stage 4 for the delta, and loop back to step 1.

## Stage 6: Green Draft PR

1. Confirm `gh` is installed & authenticated (`gh auth status`), `FT` is clean (`git -C FT status --porcelain`), and commits exist ahead of `<BASE>`.
2. Pick push remote: 1 remote → use it; multiple → check `AGENTS.md`/`CLAUDE.md` hint, else ask user once.
3. Push branch: `git push -u <remote> <BRANCH>`.
4. Open **draft PR** from `FT` (`gh pr create --draft --base <BASE> --title "<conventional title>" --body "<body>"`). Body includes: Summary (with change kind), Changes, Key Decisions, Verification & Benchmarks, and User-facing impact (only if applicable). Never convert draft to ready automatically.
5. Update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` (`pr_url`, `pr_number`, `ci_status: 'pending'`).
6. **Watch CI & auto-fix loop (max 3 rounds)**:
   - Run `gh pr checks <pr_number> --watch --fail-fast` from `FT` (`run_in_background: true` / `background: true`).
   - Exit `0` (green): update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` (`status: 'done'`, `ci_status: 'green'`, `completed_at`), promote reusable scripts & scoped gotchas to `_shared/` (`python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" promote-shared "$VAULT" "$SCRIPTS" "$GC" "$FT"`), and go to Final Report.
   - Non-zero (red): keep the orchestrator context-blind — never dump full raw CI logs into this context. Extract only the failing check name(s) and last ~30 error lines via filtered `gh` output (e.g. `gh run view <run-id> --log-failed | grep -E -i -C 2 'error|fail|assert|panic|exception' | tail -n 30`) or delegate log extraction to a read-only `relate-code-researcher` subagent.
     - If round cap hit → update `Feature` via `${CLAUDE_PLUGIN_ROOT}/cypher/set-feature.cypher` (`status: 'escalated'`, `ci_status: 'unresolved'`, preserving `stage: 'pr'`), report failing checks & logs, and stop.
     - Otherwise, in **one** Cypher statement spawn remediation `Task` node(s) (`origin: 'ci'`) and set `f.stage = 'execute', f.ci_status = 'red'`. Validate via `${CLAUDE_PLUGIN_ROOT}/cypher/validate.cypher`, execute Stage 4 for the delta (which returns to Stage 6 step 6 because `pr_number` is set), push `git -C FT push`, update `ci_status: 'pending'`, and re-watch CI.

## Final Report

Run `${CLAUDE_PLUGIN_ROOT}/cypher/telemetry.cypher` and `${CLAUDE_PLUGIN_ROOT}/cypher/script-list.cypher` (`--read-only=live`) in parallel and output a concise summary:
- Draft PR URL + CI status (`green`)
- Feature branch, worktree path (`FT`), and local Markdown vault path (`VAULT`)
- Key decisions taken (`d-1`, …)
- Audit & benchmark results
- Code Mode scripts created (if any)
- Telemetry roll-up (total duration, tokens in/out across both tasks and audits, models & harnesses used)
- Cleanup hint: `/relate-code:cleanup <slug>` once merged.

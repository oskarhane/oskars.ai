# rbuild — Feature Specification

## 1. Overview & Goals

**rbuild** (`plugins/rbuild`) is an autonomous, graph-native coding workflow plugin for Claude Code and OpenCode. It evolves `gbuild` from a manually checkpointed multi-command tool into a **fully automatic end-to-end pipeline** backed by a **local Relate Markdown vault**, taking work from raw input (prompt, Linear card, issue, or spec file) all the way to a **green draft PR**.

### Core Principles

1. **Fully automatic end-to-end**: No manual checkpoints between stages. Prompt the user only when destination, quality priorities, architecture, or scope are genuinely ambiguous or need a human decision.
2. **Front-loaded alignment**: User prompting is concentrated early (Design), minimal in FeatureSpec, and near-zero in Execution, Audit, and PR CI loop.
3. **Proportionality / Fast-path**: Never over-engineer small or straightforward features. Triage up front into `fast` or `standard`; a sharp, simple spec skips heavy ceremony and moves directly to implementation, audit, and draft PR.
4. **Always git worktrees**: Every run — including `fast` track — works in an isolated feature git worktree (and per-task worktrees for concurrent file-touching tasks). The user's main checkout is never touched or branch-switched.
5. **Direct, elegant implementation, no unnecessary comments**: Prefer no abstraction unless keeping it direct is genuinely awkward. Avoid code comments unless a repo convention explicitly requires them (e.g., linter directives or required docstrings).
6. **Local Relate Markdown vault with rich ontology**: Store the full graph locally in Markdown (`--snapshot-format markdown`), structured cleanly so it can optionally be pushed to a central store later (`relate push`).
7. **One node per decision**: Conflict-free decision log (`Decision` nodes) linked to `Design`, `FeatureSpec`, and `Task` nodes, supporting superseding, cancelling, and spawning tasks dynamically.
8. **Dynamic graph**: Research tasks and mid-run decisions can add, modify, or cancel task nodes during execution.
9. **Adaptive verification & review**: Always run cheap deterministic checks per task (lint, format, scoped typecheck, targeted unit tests, contract check). Reserve LLM review for tasks integrating into existing codebase or flagged uncertain; reserve full slow suites and benchmarks for the final audit (or targeted uncertainty).
10. **Test- & benchmark-first thinking**: During task extraction, determine how to test what matters for each task and whether the feature needs an isolated test/benchmark harness charted up front.
11. **Graph-Scoped Live Blackboard (RLM L0/L1/L2)**: `Message` nodes carry `scope` (`global` or repo path prefix) and `resolved` (`boolean`). `brief.cypher` pushes only up to 8 relevant unresolved messages (L0) + `other_messages_count` (L1); agents pull `board-read.cypher --read-only=live` (L2) only on error/conflict, and resolve fixed gotchas via `board-resolve.cypher`.
12. **RLM Context-Blind Orchestrator, Warm Retries & Deterministic Plumbing**: Orchestrator holds handles/pointers (never raw diffs, `feature.cypher` dumps, or full CI logs), reuses implementer subagent handles (`sessionID`) on `retry` while keeping reviewers/auditors fresh, and runs mechanical worktree/gate/merge+record+rollback steps via pure Python 3 stdlib `scripts/orch.py`.
13. **Fleet Layer (`/rfleet`)**: Coordinates up to N issues (default `max_parallel = 10`, unbounded token budget unless `--budget-tokens` set) via a persistent Fleet Relate Markdown vault (`${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/fleets/<batch>/vault`) and `scripts/fleet.py` — tracker-tool-agnostic intake & full writeback, cross-issue conflict detection & **stacked branches/PRs** for overlapping work, headless `--headless` park-on-question (`waiting_human` + `Question` nodes) batched into one human digest with warm resume, OpenChamber `session.create` + stall recovery nudge + CLI fallback.
14. **Self-Improving Per-Repo Layer (Tier 2 `_shared/` + Tier 3 `/rbuild-distill`)**: Only explicitly `durable: true` messages and scripts promote to persistent per-repo `_shared/` under XDG data dir (preventing ticket-specific notes/repros from polluting future runs); `bootstrap-shared` seeds ≤5 matching repo notes while filtering out external tooling quirks (kept only for `/rbuild-distill`); `cleanup` runs `promote-shared` + `archive-feature` (appending compact decisions + audit + telemetry history to `_shared/history.jsonl`) and removes ephemeral worktrees while preserving the persistent XDG feature vault by default (`--purge` deletes the vault too); `/rbuild-distill` curates durable scripts and verified repo invariants into a separate maintenance draft PR.
12. **Code Mode shared scripts**: When a workflow takes **3+ steps** or produces **token-heavy** output, agents atomically write an executable script beside the vault (`scripts/`), register a `Script` node, and announce it on the message board.
13. **Full per-task & audit telemetry**: Every `TaskRun` and `Audit` records `model_used`, `harness_used`, `duration_ms`, `tokens_in`, and `tokens_out` plus a `cache_read`/`cache_write` breakdown (measured per harness — OpenCode via the plugin's `rbuild_usage` tool per `sessionID`, Claude Code via the Task-result usage hook; unmeasured renders `n/a`, never `0`), alongside advisory `model_hint` on `Task` (no plugin-maintained model mapping).

---

## 2. End-to-End Autonomous Stages

Entry command: `/rbuild <prompt | Linear URL/ID | issue URL | file path>`. Auxiliary commands: `status`, `resume`, `cleanup`.

### Stage 0: Triage & Worktree Setup
- Derive kebab-case feature slug (≤4 words, outcome-focused) and resolve `base_branch`.
- Create/reuse feature branch (`<prefix>/<slug>`) and feature git worktree (`<git-common-dir>/rbuild/<slug>/tree/`, or harness worktree convention).
- Initialize persistent Relate Markdown vault at `${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/features/<slug>/vault/` with `--snapshot-format markdown` and `--markdown-body-properties` from `cypher/body-properties.txt`. Create ephemeral `scripts/` and `inbox/` under `<git-common-dir>/rbuild/<slug>/`.
- Ingest raw input into an `Input` node linked from `Feature`.
- Classify execution track:
  - **`fast`**: Small, straightforward change (1–3 files) or sharp complete spec. Skip research fan-out; write compact `Design` + `FeatureSpec` in one transaction; extract minimal tasks (often 1); mostly `auto` review; lean audit; green draft PR.
  - **`standard`**: Multi-file feature, codebase integration, performance/memory critical, or underspecified input. Parallel read-only codebase research; front-loaded batched Q&A only on real gaps; full `FeatureSpec` + upfront test/benchmark `Harness` tasks where warranted; parallel worktrees; adaptive review; full audit + benchmarks; green draft PR.

### Stage 1: Design
- On `standard`: fan out read-only `rbuild-researcher` subagents to inspect existing architecture, modules, conventions, and constraints.
- Identify whether **destination**, **quality priorities** (correctness, performance, memory footprint, latency, maintainability, compatibility), and **key architecture choices** are already settled.
- Prompt the user in batched rounds (≤5 questions/round) *only* for genuine ambiguities or unstated priorities.
- Atomically persist `Design` + one `Decision` node per settled choice + `Feature.stage = 'spec'`. Auto-advance to Stage 2.

### Stage 2: Plan (`FeatureSpec`)
- Inspect exact integration points, files/symbols to touch, dependencies, and existing test/benchmark tooling.
- Atomically persist `FeatureSpec` (`in_scope`, `out_of_scope`, `integration_plan`, `technologies`, `test_strategy`, `benchmark_strategy`) + `Acceptance` nodes + any new `Decision`s + `Feature.stage = 'extract'`.
- Prompt user only if deep inspection reveals a contradiction or hidden scope trade-off. Auto-advance to Stage 3.

### Stage 3: Extract Tasks
- Decompose `Design` + `FeatureSpec` + `Decision`s into narrowly scoped `Task` nodes (`type`: `research | code | test | harness | decision | verify | chore`) with typed `INPUT`/`OUTPUT` `Field`s and cut-test-verified `DEPENDS_ON` / `FROM` edges.
- Do not split for ceremony: if one context cleanly owns a small change, make it one task.
- Test- & benchmark-first: specify `test_plan` and concrete narrow `acceptance` per task; chart isolated `harness` tasks up front whenever feature priorities (perf, memory, tricky correctness) require dedicated fixtures or benchmarks.
- Assign advisory `model_hint` (`cheap | medium | large`), initial `review_tier` (`auto | targeted | deep`), and `failure_policy` (`retry | fallback | skip | escalate | stop`).
- Validate via `validate.cypher`. Auto-advance to Stage 4.

### Stage 4: Execute (Dynamic Dataflow)
- Claim frontier tasks (`dispatch.cypher`) as soon as dependencies complete or cancel.
- Run file-touching tasks (`code`, `test`, `harness`, `chore`) concurrently in isolated per-task git worktrees (`rbuild/<feature>/<task-slug>`); read-only tasks (`research`, `decision`, `verify`) read the feature worktree.
- **Dynamic Graph Mutation**: All mid-run mutations (`Research` spawning tasks, or `Decision` superseding/cancelling/spawning tasks) run atomically in one `.begin ... .commit` transaction and re-validate via `validate.cypher`.
- **Adaptive Verification & Review**:
  - Always run deterministic cheap checks per task (lint, format, scoped typecheck, targeted unit tests, task acceptance checks, `check-result.cypher`). Never run full slow suites per task unless uncertain.
  - `auto`: deterministic checks + clean scope pass → merge & record immediately.
  - `targeted`: fast background/batched `rbuild-reviewer` for tasks integrating into existing codebase.
  - `deep`: dedicated background reviewer + expanded checks on retries, merge conflicts, or `[uncertain]` reply.
- **Live Agent Message Board**: Agents read live via `--read-only=live` and post terse (`≤400` chars) `gotcha | workaround | conflict | cache | script` messages via fast direct writes with bounded retry on exit `5` (`storage locked`).
- **Code Mode**: Triggered at **3+ steps** or **token-heavy** operations. Agents write atomic executable scripts into `<feature-dir>/scripts/`, register a `Script` node, and post a `script` message on the board.
- **Telemetry**: Orchestrator records canonical `TaskRun` telemetry (`model_used`, `harness_used`, `started_at`, `completed_at`, `duration_ms`, `tokens_in`, `tokens_out`, `cache_read`, `cache_write` — measured via `rbuild_usage` (OpenCode) or the Task-result usage hook (Claude Code), null when unmeasured) in `record.cypher`, with atomic merge rollback on record failure.
- When frontier drains: if `Feature.pr_number` is set (CI remediation), return to Stage 6; else auto-advance to Stage 5.

### Stage 5: Audit & Auto-Remediation
- Dispatch fresh `rbuild-auditor` in the feature worktree with full traceability (`Input`, `Design`, `FeatureSpec`, `Decision`s, `base_branch`, accumulated diff).
- Run full repo test suite, lint, typecheck, any feature-specific `harness` / benchmark suites, and — for user-facing features (CLI, API, UI, plugin, library entry) — actually execute the feature end-to-end as a user would in `FT`, evaluating against quality priorities.
- Record `Audit` node via `record-audit.cypher` (with telemetry). If blocking findings exist, atomically spawn remediation `Task` nodes and set `Feature.stage = 'execute'`, run Stage 4 for the delta, and re-audit (capped at 3 rounds; escalate via `status = 'escalated'` only if cap hit). Auto-advance to Stage 6 when clean.

### Stage 6: Green Draft PR
- Push feature branch to appropriate remote and create a **draft PR** (`gh pr create --draft`) from the feature worktree.
- Watch CI checks (`gh pr checks <pr> --watch --fail-fast`).
- On red check: inspect failing logs, atomically spawn remediation `Task` node(s) + set `Feature.stage = 'execute'`, `ci_status = 'red'`, execute Stage 4, push, and re-watch (capped at 3 rounds; escalate with `status = 'escalated'`, `ci_status = 'unresolved'` only if cap hit).
- Finish when draft PR is open and CI checks are green (`status = 'done'`, `ci_status = 'green'`). Never convert draft to ready automatically.

---

## 3. Vault Ontology & Storage

- **Vault path**: `${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/features/<slug>/vault` (persistent across worktree cleanup & clone deletion; `<repo>` is derived from the normalized git remote with `_local/<dir>-<hash8>` fallback; globally unique IDs designed for future `relate push`). Ephemeral worktrees, `scripts/`, and `inbox/` stay under `<git-common-dir>/rbuild/<slug>/`.
- **Nodes**: `Feature`, `Input`, `Design`, `FeatureSpec`, `Acceptance`, `Decision`, `Task`, `TaskRun`, `Field`, `Message`, `Script`, `Symbol`, `Audit`.
- **Edges**: `FROM_INPUT`, `HAS_DESIGN`, `HAS_SPEC`, `DERIVES_FROM`, `HAS_ACCEPTANCE`, `GOVERNS`, `SUPERSEDES`, `CANCELS`, `SPAWNS`, `SPAWNED_BY`, `DEPENDS_ON`, `INPUT`, `OUTPUT`, `FROM`, `SATISFIES`, `HAS_RUN`, `POSTED`, `CREATED_SCRIPT`, `DEFINES`, `HAS_AUDIT`, `AUDITED`.

Normative schema and validation rules live in `reference/ontology.md`, `cypher/schema.cypher`, and `cypher/validate.cypher`.

# rbuild Ontology & Vault Model — Normative

This document is normative. Where a skill or agent file disagrees with it, this doc wins.

## Vault Storage

Persistent Relate Markdown vaults and `_shared/` state live under the XDG data directory (`${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/`), keyed by the normalized git remote (e.g. `github.com/org/repo`, or `_local/<dir>-<hash8>` when no remote is configured), so databases survive worktree cleanup and repo clone deletion. Ephemeral git worktrees, scripts, and hand-off files remain under `<git-common-dir>/rbuild/`:

```text
${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/
  features/<slug>/vault/   Persistent per-feature Relate Markdown vault (--snapshot-format markdown)
  fleets/<batch>/vault/    Persistent per-fleet Relate Markdown vault
  _shared/                 Durable repo scripts, gotcha notes, and history.jsonl

<git-common-dir>/rbuild/<slug>/
  scripts/        Code Mode executable scripts created by agents
  inbox/          Per-task atomic hand-off JSON files (<task-slug>.json)
  tree/           Feature git worktree (default placement; harness convention overrides)
  <task-slug>/    Temporary per-task git worktree during Stage 4 execution

<git-common-dir>/rbuild/_fleet/<batch>/
  runs/           Ephemeral fleet run logs, prompts, and manifests
```

Use `orch.py paths [<slug>]` or `fleet.py paths [<batch>]` to resolve canonical paths (including automatic read fallback to legacy `<git-common-dir>/rbuild/<slug>/vault` and `<git-common-dir>/rbuild/_fleet/<batch>/vault` vaults).

Vault initialization reads the canonical `--markdown-body-properties` string from `<plugin>/cypher/body-properties.txt`:

```bash
mkdir -p "$VAULT"
relate query --database "$VAULT" \
  --snapshot-format markdown \
  --markdown-body-properties "$(cat <plugin>/cypher/body-properties.txt)" \
  < <plugin>/cypher/schema.cypher
```

Markdown body properties keep long prose readable as Markdown body / `##` sections while every structured property remains queryable in Cypher. **Every node label in the ontology uses `name` as its unique primary key** (`Feature.name`, `Input.name`, `Design.name`, `FeatureSpec.name`, `Acceptance.name`, `Decision.name`, `Task.name`, `Field.name`, `TaskRun.name`, `Message.name`, `Script.name`, `Symbol.name`, `Audit.name`, `Question.name`, `Batch.name`, `Issue.name`, `Session.name`, `RunTelemetry.name`, `BoardMessage.name`). Relate's Markdown vault codec always selects `name` over `title` and body properties, guaranteeing short, collision-free `.md` filenames (never prose filenames like `Design/<architecture>.md`) and clean `relate push` identity.

## Nodes

Every node carries exactly **one** label from the table below (`Task.type` is a property, not a secondary label). Every label uses unique `name` as its primary key (read queries alias `name` as `slug` or `id` where helpful).

| Label | Meaning | Cardinality |
| --- | --- | --- |
| `Feature` | Root anchor for the feature run | Exactly 1 |
| `Input` | Original prompt, Linear card, issue, or file | ≥ 1 |
| `Design` | Stage 1 destination, priorities, architecture | 0–1 (1 once Stage 1 completes) |
| `FeatureSpec` | Stage 2 PRD / implementation description | 0–1 (1 once Stage 2 completes) |
| `Acceptance` | One feature-level acceptance criterion | ≥ 1 once Stage 2 completes |
| `Decision` | One discrete decision (conflict-free log) | 0+ (1 node per decision) |
| `Task` | One narrowly scoped work unit | ≥ 1 once Stage 3 completes |
| `TaskRun` | One execution attempt of a `Task` with telemetry | 0+ per `Task` |
| `Field` | One typed `INPUT` or `OUTPUT` contract field | ≥ 1 `OUTPUT` per `Task` |
| `Message` | One terse Agent Message Board post | 0+ |
| `Script` | One Code Mode reusable script in `scripts/` | 0+ |
| `Symbol` | One reusable code helper added by a completed `Task` | 0+ |
| `Audit` | One end-of-feature audit pass | 0+ |

### `Feature`
- `name` (string, unique, kebab-case feature slug, immutable)
- `branch` (string)
- `base_branch` (string — base branch for diffs, audit, PR, and cleanup checks)
- `track` (string: `fast | standard`)
- `stage` (string: `triage | design | spec | extract | execute | audit | pr` — pipeline position only)
- `status` (string: `active | waiting_human | done | escalated | abandoned` — run lifecycle only)
- `pr_url` (string, optional)
- `pr_number` (integer, optional)
- `ci_status` (string, optional: `pending | green | red | unresolved`)
- `external_id` (string, optional, unique — canonical tracker key such as `linear:ENG-142` or `github:org/repo#88`)
- `created_at` (string, UTC ISO-8601)
- `completed_at` (string, optional)

### `Input`
- `name` (string, unique, e.g. `i-1`)
- `kind` (string: `prompt | linear | github | file | url`)
- `source_ref` (string, e.g. URL, issue key, path, or `inline`)
- `raw_text` (string)
- `captured_at` (string)

### `Design`
- `name` (string, unique, e.g. `design-1`)
- `destination` (string, one line: what is true once done)
- `priorities` (list of string, ordered, e.g. `['correctness', 'memory', 'performance']`)
- `architecture` (string)
- `constraints` (string)
- `findings` (string)
- `created_at` (string)

### `FeatureSpec`
- `name` (string, unique, e.g. `spec-1`)
- `title` (string)
- `in_scope` (list of string)
- `out_of_scope` (list of string)
- `integration_plan` (string)
- `technologies` (list of string)
- `test_strategy` (string)
- `benchmark_strategy` (string)
- `created_at` (string)

### `Acceptance`
- `name` (string, unique, `a-1`, `a-2`, …)
- `text` (string, non-blank)
- `verification_method` (string, non-blank concrete command or check)

### `Decision`
One node per decision so concurrent or sequential work never collides on a single document.
- `name` (string, unique, `d-1`, `d-2`, …)
- `title` (string, concise)
- `choice` (string, non-blank)
- `rationale` (string, why)
- `alternatives_ruled_out` (list of string)
- `stage` (string: `design | spec | extract | execute | audit | pr`)
- `status` (string: `active | superseded`)
- `decided_by` (string: `user | agent`)
- `at` (string, UTC ISO-8601)

### `Task`
- `name` (string, unique, kebab-case task slug; `tree`, `vault`, `scripts`, `inbox` reserved)
- `title` (string)
- `type` (string: `research | code | test | harness | decision | verify | chore`)
- `status` (string: `pending | in_progress | completed | cancelled | failed`)
- `acceptance` (list of string, non-empty, concrete, narrow)
- `test_plan` (string, non-blank: how to verify what matters for this task)
- `model_hint` (string: `cheap | medium | large` — advisory only, no mapping table)
- `review_tier` (string: `auto | targeted | deep`)
- `failure_policy` (string: `retry | fallback | skip | escalate | stop`)
- `origin` (string: `planned | research | decision | audit | ci`)
- `paths` (list of string, optional — repo path prefixes touched by this task, driving scoped blackboard briefs and `auto`-tier scope checks)
- `cancel_reason` (string, optional — set when `cancelled`, cleared otherwise)

File-touching types (`code`, `test`, `harness`, `chore`) always run in their own git worktree (`rbuild/<feature>/<task-slug>`).
Read-only types (`research`, `decision`, `verify`) read the feature worktree (`FT`) and never edit or commit files.
Per-task telemetry lives exclusively on `TaskRun` nodes and is rolled up by `status.cypher` and `telemetry.cypher`.

### `TaskRun`
Immutable record per attempt of a `Task` (telemetry owned canonically by the orchestrator's `$verdict`):
- `name` (string, unique, `<task-slug>.run.<attempt>` — Markdown vault filename key)
- `attempt` (integer, 1-based)
- `verdict` (string: `pass | fail`)
- `review_tier_used` (string: `auto | targeted | deep`)
- `failed_criteria` (list of string)
- `model_used` (string, non-blank, e.g. `anthropic/claude-sonnet-4-6`)
- `harness_used` (string, non-blank, e.g. `claude-code | opencode`)
- `started_at` (string, UTC ISO-8601)
- `completed_at` (string, UTC ISO-8601)
- `duration_ms` (integer, `>= 0`)
- `tokens_in` (integer, optional; measured via `rbuild_usage` (OpenCode) or the Task-result usage hook (Claude Code); null when unmeasured — rendered n/a, never 0)
- `tokens_out` (integer, optional; same measurement rule as `tokens_in`)
- `cache_read` (integer, optional; cached input tokens read — a subset of `tokens_in`, same measurement rule)
- `cache_write` (integer, optional; cached input tokens written — a subset of `tokens_in`, same measurement rule)
- `checks_run` (list of string, from `<INBOX>/<slug>.json`)
- `at` (string)

### `Field`
- `name` (string, unique, `<task-slug>.<in|out>.<key>` — Markdown vault filename key)
- `key` (string, unique per `Task` and direction)
- `shape` (string, e.g. `<list of changed file paths>`, `<json string: ...>`)
- `value` (scalar or homogeneous list of scalars, optional; set on `OUTPUT` when `Task` completes)

### `Message` (Graph-Scoped Agent Message Board)
- `name` (string, unique, `m-<author_task>-<seq>` — Markdown vault filename key)
- `category` (string: `gotcha | workaround | conflict | cache | script`)
- `scope` (string, non-blank: `'global'` for all tasks in this feature, or repo path prefix such as `'src/csv'`)
- `resolved` (boolean, default `false`; resolved entries drop out of downstream L0 briefs)
- `resolved_by` (string, optional: task slug or `'orchestrator'`)
- `durable` (boolean, default `false`; only `durable: true` messages promote to `_shared/notes.jsonl` for future features)
- `text` (string, non-blank, ≤400 chars; messages >400 chars are rejected rather than truncated mid-identifier)
- `author_task` (string, task slug or `orchestrator`)
- `at` (string, UTC ISO-8601)

### `Script` (Code Mode)
- `name` (string, unique, `^[a-z0-9][a-z0-9._-]*$`, e.g. `bench-parser.sh`)
- `path` (string, relative to feature dir, e.g. `scripts/bench-parser.sh`)
- `purpose` (string, non-blank, ≤160 chars)
- `usage` (string, non-blank, ≤240 chars)
- `created_by_task` (string, task slug or `orchestrator`)
- `durable` (boolean, default `false`; only `durable: true` scripts promote to `_shared/scripts/` for future features)
- `at` (string, UTC ISO-8601)

### `Symbol`
- `name` (string, unique, injective `replace(replace(file, '_', '__'), '/', '_') + '--' + symbol` — Markdown vault filename key)
- `symbol` (string, non-blank identifier)
- `file` (string, non-blank repo-relative path)
- `purpose` (string, non-blank, ≤160 chars)
- `by_task` (string, task slug)
- `at` (string)

### `Audit`
- `name` (string, unique, `audit-<round>` — Markdown vault filename key)
- `round` (integer, 1-based)
- `verdict` (string: `pass | fail`)
- `tests_passed` (boolean)
- `benchmarks_summary` (string)
- `blocking_findings` (list of string)
- `report` (string)
- `model_used` (string, non-blank)
- `harness_used` (string, non-blank)
- `duration_ms` (integer, `>= 0`)
- `tokens_in` (integer, optional; measured as for `TaskRun`)
- `tokens_out` (integer, optional; measured as for `TaskRun`)
- `cache_read` (integer, optional; measured as for `TaskRun`)
- `cache_write` (integer, optional; measured as for `TaskRun`)
- `at` (string)

### `Question` (Headless / Fleet Human Q&A)
- `name` (string, unique, `q-1`, `q-2`, … — Markdown vault filename key)
- `text` (string, non-blank)
- `options` (list of string, optional)
- `stage` (string: `design | spec | extract | execute | audit | pr`)
- `status` (string: `open | answered`)
- `answer` (string, optional)
- `at` (string, UTC ISO-8601)

### Fleet Vault Ontology (`${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/fleets/<batch>/vault`)
- `Batch`: `name`, `source`, `max_parallel`, `limit`, `budget_tokens` (optional), `status` (`active | paused | done`), `created_at`, `completed_at`.
- `Issue`: `name`, `external_id`, `tracker` (`linear | github | custom`), `title`, `url`, `priority`, `predicted_paths`, `feature_slug`, `feature_vault` (resolved persistent feature vault path), `branch`, `base_branch`, `stacked_on`, `status` (`queued | claimed | running | waiting_human | pr_open | done | failed | skipped`), `pr_url`, `pr_number`, `skip_reason`, `at`.
- `Session`: `name`, `backend` (`openchamber | cli`), `status` (`running | parked | done | failed`), `started_at`, `completed_at`, `duration_ms`, `tokens_in`, `tokens_out`, `cache_read`, `cache_write`, `models_used`, `harnesses_used`, `track`, `task_runs_count`, `audits_count`.
- `RunTelemetry`: `name` (`<issue>--<kind>-<subject>-<round>`), `issue_name`, `feature_slug`, `kind` (`task | audit`), `subject`, `type`, `round`, `verdict` (`pass | fail`), `review_tier_used`, `model_used`, `harness_used`, `duration_ms`, `tokens_in`, `tokens_out`, `cache_read`, `cache_write`. Persists every rbuild `TaskRun` and `Audit` in the fleet DB so timing, token spend, and model breakdown survive per-feature worktree deletion.
- `BoardMessage`: `name` (`<issue>--<original_id>`), `issue_name`, `feature_slug`, `original_id`, `category` (`gotcha | workaround | conflict | cache | script`), `scope`, `author_task`, `durable`, `resolved`, `resolved_by`, `text` (body property), `at`. Archives every rbuild agent message board entry into the fleet DB.
- Edges: `(:Batch)-[:CONTAINS]->(:Issue)`, `(:Issue)-[:DEPENDS_ON]->(:Issue)`, `(:Issue)-[:CONFLICTS_WITH]->(:Issue)`, `(:Issue)-[:RAN_IN]->(:Session)`, `(:Issue)-[:HAS_TELEMETRY]->(:RunTelemetry)`, `(:Issue)-[:HAS_MESSAGE]->(:BoardMessage)`.

## Relationships

| Type | From → To | Meaning |
| --- | --- | --- |
| `FROM_INPUT` | `Feature` → `Input` | Raw input for this feature |
| `HAS_DESIGN` | `Feature` → `Design` | Settled design |
| `HAS_SPEC` | `Feature` → `FeatureSpec` | Implementation specification |
| `DERIVES_FROM` | `FeatureSpec` → `Design` | Spec derives from design |
| `HAS_ACCEPTANCE` | `FeatureSpec` → `Acceptance` | Feature acceptance bar |
| `GOVERNS` | `Decision` → `Design \| FeatureSpec \| Task` | Decision constrains artifact/task |
| `SUPERSEDES` | `Decision` → `Decision` | New decision replaces older one |
| `CANCELS` | `Decision` → `Task` | Mid-run decision cancels task |
| `SPAWNS` | `Decision` → `Task` | Mid-run decision spawns task |
| `SPAWNED_BY` | `Task` → `Task \| Audit` | Dynamic task created by research or audit |
| `DEPENDS_ON` | `Task` → `Task` | Acyclic execution dependency (cut-test checked) |
| `INPUT` | `Task` → `Field` | Task reads field |
| `OUTPUT` | `Task` → `Field` | Task produces field |
| `FROM` | `Field` → `Field` | Input field reads upstream output field |
| `SATISFIES` | `Task` → `Acceptance` | Task covers feature acceptance item |
| `HAS_RUN` | `Task` → `TaskRun` | Attempt & telemetry record |
| `POSTED` | `Task` → `Message` | Task posted to message board |
| `CREATED_SCRIPT` | `Task` → `Script` | Task created a Code Mode script |
| `DEFINES` | `Task` → `Symbol` | Task introduced reusable helper |
| `HAS_AUDIT` | `Feature` → `Audit` | End-of-feature audit pass |
| `AUDITED` | `Audit` → `Input \| Design \| FeatureSpec` | Traceability link for audit |

## Status Lifecycle & Cut Test

```text
pending ──dispatch──▶ in_progress ──record (pass)──▶ completed
                          │
                          ├──record (fail + next_status)──▶ pending | failed | cancelled
                          └──set-status──▶ pending | failed | cancelled

frontier = pending ∧ every DEPENDS_ON target completed-or-cancelled
blocked  = pending ∧ some DEPENDS_ON target not completed-or-cancelled
```

- `completed` is written **only** by `record.cypher` when `verdict = 'pass'` and every `OUTPUT` field has a valid scalar or homogeneous scalar-list value.
- Cut test (enforced by `validate.cypher` for non-cancelled tasks): every `DEPENDS_ON` carries at least one `FROM` edge from consumer `INPUT` to producer `OUTPUT`, and every `FROM` has a matching `DEPENDS_ON`.

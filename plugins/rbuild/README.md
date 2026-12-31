# rbuild — Claude Code + OpenCode plugin

Autonomous, graph-native coding workflow backed by a local [Relate](https://github.com/relatedb/relate)
Markdown vault: from prompt or ticket through front-loaded design, `FeatureSpec`, test-first task
extraction, parallel git worktrees, adaptive review, live inter-agent message board, Code Mode
shared scripts, full telemetry, end-to-end audit, and a green draft PR.

See [`SPEC.md`](./SPEC.md) for the full feature specification.

## Workflow

One command drives the entire pipeline automatically inside an isolated git worktree:

```
/rbuild <prompt | Linear URL/ID | issue URL | file path>
```

1. **Triage & Fast Track** — creates/reuses an isolated feature worktree (`feat/<slug>` fallback) and local Relate Markdown vault. Cohesive changes (`fast`, default) run end-to-end via `orch.py fast-start` / `fast-finish` in repo-native idioms (with an opt-in 1-shot pre-edit design critic via `RBUILD_CRITIC_MODEL`) and jump straight to Stage 6; multi-subsystem parallel work or ambiguous designs take `standard` track through Stages 1–5.
2. **Design (`standard`)** — researches the codebase in parallel, clarifies destination, quality priorities (correctness, performance, memory, etc.), and architecture upfront; logs one `Decision` node per settled decision.
3. **FeatureSpec (`standard`)** — inspects exact integration points, writes scope, acceptance criteria, tech choices, and test/benchmark strategy.
4. **Extract Tasks (`standard`)** — decomposes into a wide, shallow task DAG maximizing real parallel fan-out with typed `INPUT`/`OUTPUT` contracts, concrete test plans, upfront test/benchmark `harness` tasks where needed, and advisory `model_hint` (`cheap | medium | large`).
5. **Execute (`standard`)** — runs ready tasks concurrently in per-task git worktrees (`rbuild/<feature>/<task>`); enforces direct code, explicit tested state machines (no implicit boolean/flag state machines), and zero narrative comments; adapts review (`auto`, `targeted`, `deep`, or single combined Review+Audit for 1-task features); coordinates via a live graph-scoped Agent Message Board (`--read-only=live`) and Code Mode shared scripts (`scripts/`); records per-task telemetry (`model_used`, `harness_used`, `duration_ms`, measured `tokens_in`/`tokens_out` + `cache_read`/`cache_write` — `n/a` when unmeasured).
6. **Audit (`standard`)** — runs a fresh auditor across `Input` → `Design` → `FeatureSpec` → `Decision`s → full diff, executing scoped/full tests, real E2E user flows, and feature benchmarks; auto-remediates blockers.
7. **Green Draft PR** — pushes the branch, opens a draft PR via `gh`, watches CI, auto-fixes red checks until green, promotes durable `_shared/` learnings, and prints a fixed summary + machine-readable `` ```json rbuild-summary `` block (`orch.py summary`) for humans, log tools, and `rfleet`.

## Fleet Coordination (`rfleet`)

Run parallel `rbuild` sessions across Linear or GitHub issues (default up to 10 concurrent):
- Dedupes against existing vaults/PRs, builds a conflict & dependency graph, and stacks PR branches for overlapping work.
- Parks ambiguous issues into one batched human Q&A digest without blocking other slots.
- Records holistic per-run telemetry (`RunTelemetry` — timing, tokens, models, harnesses) and archives every agent's Message Board (`BoardMessage`) into the Fleet Relate DB via `fleet.py record-report` so statistics and learnings survive per-feature worktree deletion.
- Renders a consistent final summary every run from `templates/fleet-summary.md` via `fleet.py summary`.

## Commands

Claude Code:

```
/rbuild:rbuild <prompt | URL | path>
/rbuild:rfleet <Linear board / GitHub issues / list> [--limit 20] [--max-parallel 10]
/rbuild:distill
/rbuild:status [slug]
/rbuild:resume <slug>
/rbuild:cleanup <slug>
```

OpenCode:

```
/rbuild <prompt | URL | path>
/rfleet <Linear board / GitHub issues / list> [--limit 20] [--max-parallel 10]
/rbuild-distill
/rbuild-status [slug]
/rbuild-resume <slug>
/rbuild-cleanup <slug>
```

## Install

Requires the `relate` CLI (`>= 1.4.0`, with `--snapshot-format markdown` and `--read-only=live`), `python3` (`>= 3.9`, stdlib only — zero pip deps), and `gh` (for Stage 6 PR creation):

```bash
curl -sSfL https://relatedb.ai/install.sh | bash
relate --version
```

### Claude Code

```bash
claude plugin marketplace add oskarhane/oskars.ai
claude plugin install rbuild@oskars.ai
```

Local development:

```bash
claude --plugin-dir ./plugins/rbuild
```

### OpenCode

```bash
opencode plugin add @oskars.ai/rbuild-opencode
```

Local development in `opencode.json(c)`:

```jsonc
{
  "plugins": ["/path/to/oskars.ai/plugins/rbuild"]
}
```

## Local Vault & Workspace Layout

Persistent Relate Markdown vaults and `_shared/` learnings live under the XDG data directory (`${XDG_DATA_HOME:-~/.local/share}/rbuild/<repo>/`, overrideable via `RBUILD_DATA_DIR`) keyed by the normalized git remote (e.g. `github.com/org/repo`, or `_local/<dir>-<hash8>` when no remote is set). Vaults survive `/rbuild:cleanup` (pass `--purge` to delete a feature vault) and repo clone deletion. Ephemeral git worktrees, scripts, and hand-off files remain under `<git-common-dir>/rbuild/`:

```text
${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/
  features/<slug>/vault/   Persistent per-feature Relate Markdown vault (--snapshot-format markdown)
  fleets/<batch>/vault/    Persistent per-fleet Relate Markdown vault
  _shared/                 Durable repo scripts, gotcha notes, and history.jsonl

<git-common-dir>/rbuild/<slug>/
  scripts/        Code Mode reusable scripts created by agents (3+ steps / token-heavy)
  inbox/          Atomic per-task deliverable hand-off files (<task-slug>.json)
  tree/           Feature git worktree (feature branch; never touches main checkout)
  <task-slug>/    Temporary per-task git worktree during execution
```

## Layout

```text
plugins/rbuild/
  .claude-plugin/plugin.json   Claude Code plugin manifest
  package.json                 OpenCode plugin manifest ("@oskars.ai/rbuild-opencode")
  index.ts                     OpenCode adapter (skills + slash commands)
  SPEC.md                      Feature specification
  reference/                   Normative ontology, Cypher operating rules, adaptive review & Code Mode
  cypher/                      Schema, body-properties, validate, dispatch, record, audit, feature, board, scripts, telemetry
  agents/                      researcher, implementer, reviewer, auditor
  scripts/_paths.py            Shared XDG persistent vault & ephemeral worktree path resolver (normalized remote key + legacy fallback)
  scripts/orch.py              Mechanical orchestrator helper (paths, fast-start/finish, batch worktrees, auto-gate, atomic land+record+rollback; Python 3 stdlib)
  scripts/critic.py            Opt-in zero-tool single-turn design/diff critic (opencode/claude; RBUILD_CRITIC_MODEL)
  scripts/fleet.py             Fleet coordinator helper (dedupe, conflict-aware slot scheduler, stacked branches, Q&A batching, record-report, summary, _shared cache; Python 3 stdlib)
  scripts/bump-versions.mjs    Lockstep semver bump for package.json & .claude-plugin/plugin.json
  stages/                      ICM L2 per-stage contracts (00_triage.md … 06_pr.md — loaded on demand, never all upfront)
  skills/                      rbuild (thin L1 router), rfleet, distill, status, resume, cleanup
  templates/                   example.cypher, rbuild-summary.md, fleet-summary.md
  cypher.test.ts               Contract tests against real `relate` binary & orch.py/critic.py
  fleet.test.ts                Fleet coordinator, telemetry/board persistence & summary template tests
  bump-versions.test.ts        Lockstep manifest bump tests
  smoke.test.ts                OpenCode translation & registration tests
```

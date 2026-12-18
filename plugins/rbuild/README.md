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

1. **Triage & Worktree** — creates/reuses an isolated feature worktree and local Relate Markdown vault; picks `fast` or `standard` track so small features skip ceremony.
2. **Design** — researches the codebase (on `standard`), clarifies destination, quality priorities (correctness, performance, memory, etc.), and architecture upfront; logs one `Decision` node per settled decision.
3. **FeatureSpec** — inspects exact integration points, writes scope, acceptance criteria, tech choices, and test/benchmark strategy.
4. **Extract Tasks** — decomposes into narrowly scoped tasks with typed `INPUT`/`OUTPUT` contracts, concrete test plans, upfront test/benchmark `harness` tasks where needed, and advisory `model_hint` (`cheap | medium | large`).
5. **Execute** — runs ready tasks concurrently in per-task git worktrees; adapts review (`auto` for isolated leaf work, `targeted` for codebase integration, `deep` for retries/uncertainty); mutates the graph dynamically from research & decisions; coordinates via a live Agent Message Board (`--read-only=live`) and Code Mode shared scripts (`scripts/` for 3+ step or token-heavy workflows); records per-task telemetry (`model_used`, `harness_used`, `duration_ms`, `tokens_in`, `tokens_out`).
6. **Audit** — runs a fresh auditor across `Input` → `Design` → `FeatureSpec` → `Decision`s → full diff, executing the full test suite and feature benchmarks; auto-remediates blockers.
7. **Green Draft PR** — pushes the branch, opens a draft PR via `gh`, watches CI, and auto-fixes red checks through the graph until green.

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
opencode plugin add @oskars.ai/rbuild
```

Local development in `opencode.json(c)`:

```jsonc
{
  "plugins": ["/path/to/oskars.ai/plugins/rbuild"]
}
```

## Local Vault Layout

Everything lives under `<git-common-dir>/rbuild/<slug>/` (untracked, machine-local, never committed):

```text
<git-common-dir>/rbuild/<slug>/
  vault/          Relate Markdown vault (--snapshot-format markdown)
  scripts/        Code Mode reusable scripts created by agents (3+ steps / token-heavy)
  inbox/          Atomic per-task deliverable hand-off files (<task-slug>.json)
  tree/           Feature git worktree (feature branch; never touches main checkout)
  <task-slug>/    Temporary per-task git worktree during execution
```

## Layout

```text
plugins/rbuild/
  .claude-plugin/plugin.json   Claude Code plugin manifest
  package.json                 OpenCode plugin manifest ("@oskars.ai/rbuild")
  index.ts                     OpenCode adapter (skills + slash commands)
  SPEC.md                      Feature specification
  reference/                   Normative ontology, Cypher operating rules, adaptive review & Code Mode
  cypher/                      Schema, body-properties, validate, dispatch, record, audit, feature, board, scripts, telemetry
  agents/                      researcher, implementer, reviewer, auditor
  scripts/orch.py              Mechanical orchestrator helper (fast-start/finish, batch worktrees, auto-gate, atomic land+record+rollback; Python 3 stdlib)
  scripts/critic.py            Opt-in zero-tool single-turn design/diff critic (opencode/claude; RBUILD_CRITIC_MODEL)
  scripts/fleet.py             Fleet coordinator helper (dedupe, conflict-aware slot scheduler, stacked branches, Q&A batching, record-report, summary, _shared cache; Python 3 stdlib)
  stages/                      ICM L2 per-stage contracts (00_triage.md … 06_pr.md — loaded on demand, never all upfront)
  skills/                      rbuild (thin L1 router), rfleet, distill, status, resume, cleanup
  templates/                   example.cypher, fleet-summary.md
  cypher.test.ts               Contract tests against real `relate` binary
  smoke.test.ts                OpenCode translation & registration tests
```

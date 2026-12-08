---
description: Runs the full autonomous Relate Code workflow end-to-end inside an isolated git worktree backed by a local Relate Markdown vault — Triage (fast/standard), front-loaded Design + Decision log, FeatureSpec, test-first Task extraction, parallel worktree execution with adaptive review, live Agent Message Board, Code Mode scripts (3+ steps), per-task telemetry, end-to-end Audit, and Green Draft PR.
---

Run the autonomous Relate Code pipeline for `$ARGUMENTS` (a prompt, Linear card/URL, GitHub issue URL, or file path; optional flags: `--headless`, `--external-id <id>`, `--base <branch>`).

**CRITICAL: run in the main conversation context, never inside a forked subagent.**

## Plugin Root & Standing Invariants

- `<plugin>` = `${CLAUDE_PLUGIN_ROOT}`. Use this path wherever a stage file writes `<plugin>`.
- **Always work in an isolated git worktree** (`FT`) — never touch or branch-switch the user's main checkout.
- **Vault discipline**: `relate --version >= 1.4.0`, always `--mode jsonl` (never `--timings`), reads use `--read-only=live`, writes go through `<plugin>/scripts/orch.py` or single atomic Cypher statements with buffered-stdin retry on exit `5` (`storage locked`). Never hand-edit vault Markdown files.
- **Context-blind orchestrator**: read **only** the current stage file below; never load all stages or full reference docs upfront, and never read task diffs, inbox JSONs, raw CI logs, or agent files into this context.

## Stage Routing Table (L1 → L2)

Load **only** the active stage file, follow its contract, verify its Check, and auto-advance to the next stage without pausing for manual checkpoints:

| Stage | Contract File | Produces |
| --- | --- | --- |
| 0. Triage & Fast Track | `${CLAUDE_PLUGIN_ROOT}/stages/00_triage.md` | `fast`: repo-native end-to-end (opt-in Critic) → Stage 6; `standard`: `FT`, `VAULT` → Stage 1 |
| 1. Design | `${CLAUDE_PLUGIN_ROOT}/stages/01_design.md` | `Design` + `Decision` log (or `waiting_human`) |
| 2. FeatureSpec | `${CLAUDE_PLUGIN_ROOT}/stages/02_spec.md` | `FeatureSpec` + `Acceptance` bar |
| 3. Extract Tasks | `${CLAUDE_PLUGIN_ROOT}/stages/03_extract.md` | Validated `Task` DAG + `Field` contracts |
| 4. Execute | `${CLAUDE_PLUGIN_ROOT}/stages/04_execute.md` | Landed tasks + `TaskRun` telemetry |
| 5. Audit | `${CLAUDE_PLUGIN_ROOT}/stages/05_audit.md` | Full suite + E2E + benchmarks + `Audit` |
| 6. Green Draft PR | `${CLAUDE_PLUGIN_ROOT}/stages/06_pr.md` | Draft PR + green CI + `_shared/` + Final Report |

**Do NOT load:** future stage files before reaching them, `reference/ontology.md` (unless authoring a custom Stage 4 dynamic mutation), or `agents/*.md` (subagents read their own agent files).

Start now by reading `${CLAUDE_PLUGIN_ROOT}/stages/00_triage.md`.

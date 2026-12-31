---
description: Reports a rbuild feature's live vault state — stage, track, active decisions, task waves & statuses, Agent Message Board, Code Mode scripts, telemetry roll-up (models, harnesses, duration, tokens across tasks and audits), audit history, and draft PR status.
---

Inspect the rbuild vault for `$ARGUMENTS` (optional feature slug).

## Step 0: Resolve vault

- If `$ARGUMENTS` is given, use its first non-flag token as `<slug>`.
- If absent, run `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" paths`: if exactly one feature has `vault_exists: true`, use it; otherwise list available feature slugs and ask which one.
- Resolve `VAULT` via `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/orch.py" paths <slug>` (persistent XDG vault, with legacy `<GC>/rbuild/<slug>/vault` fallback — works even after `/rbuild:cleanup` removed the worktree). Verify `relate --version` (`>= 1.4.0`) and that `VAULT` exists.

## Step 1: Query live read-only (in parallel)

Run all 6 `--read-only=live --mode jsonl` queries in parallel (never `--timings`):

```bash
relate query --read-only=live --database "$VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/feature.cypher"
relate query --read-only=live --database "$VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/status.cypher"
relate query --read-only=live --database "$VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/attention.cypher"
relate query --read-only=live --database "$VAULT" --mode jsonl --param 'filter={}' < "${CLAUDE_PLUGIN_ROOT}/cypher/board-read.cypher"
relate query --read-only=live --database "$VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/script-list.cypher"
relate query --read-only=live --database "$VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/telemetry.cypher"
```

## Step 2: Report concisely

Present:
1. **Feature**: slug, branch, base branch, track (`fast|standard`), current stage & status, destination, priorities, PR URL & CI status (if opened).
2. **Tasks**: wave, title, type, state (`completed|in_progress|frontier|blocked|failed|cancelled`), `model_hint` vs `model_used`, `harness_used`, `review_tier`, duration, tokens (render null as `n/a`, never `0`).
3. **Attention** (if any): `failed`, `in_progress`, or `blocked-by-failed` tasks with last failed criteria.
4. **Decisions**: active and superseded `Decision` log entries (`id`, `title`, `choice`, `stage`, `decided_by`).
5. **Agent Message Board**: recent posts (category, `author_task`, text).
6. **Code Mode Scripts**: registered scripts (`name`, `path`, `purpose`, `usage`).
7. **Telemetry Roll-up**: totals across both task runs and audit passes (`duration_ms`, `tokens_in`, `tokens_out`, `cache_read`, `cache_write` — null when unmeasured, render `n/a` never `0`, breakdown by `model_used` and `harness_used`).
8. **Audits**: round, verdict, tests passed, benchmark summary, telemetry.

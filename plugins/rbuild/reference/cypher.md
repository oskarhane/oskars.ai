# rbuild — Cypher & Vault Operating Rules

## Runtime Requirement

Requires `relate >= 1.4.0` on `PATH` (supports `--snapshot-format markdown` and `--read-only=live`).
Always run `relate --version` at start.

## Vault Creation

Create the empty directory, then apply `<plugin>/cypher/schema.cypher` using the canonical body properties from `<plugin>/cypher/body-properties.txt`:

```bash
mkdir -p "$VAULT"
relate query --database "$VAULT" \
  --snapshot-format markdown \
  --markdown-body-properties "$(cat <plugin>/cypher/body-properties.txt)" \
  < <plugin>/cypher/schema.cypher
```

## Concurrency Rules

- **Live reads (`--read-only=live`)**: Every subagent reads the vault with `--read-only=live` so it tails the WAL and sees live commits (Message Board posts, newly registered Code Mode scripts, completed symbols) without taking a writer lock.
- **Fast direct writes with retry**: Subagents may write **only** `Message` (`board-post.cypher`) and `Script` (`script-register.cypher`) directly to `$VAULT`. Keep writes single-statement and sub-100ms. On exit code `5` (`storage locked`), sleep `0.2`–`0.9`s and retry up to 5 times.
- **Orchestrator-owned lifecycle writes**: Only the main orchestrator runs `dispatch.cypher`, `record.cypher`, `set-status.cypher`, `record-audit.cypher`, `set-feature.cypher`, and transactional graph mutations. An implementer can never mark its own task `completed`.

## Invocation Rules

- Always pass `--mode jsonl` and never `--timings` (0 rows = empty stdout, N rows = N JSON lines).
- Pass values via `--param 'key=<json>'` or `--fetch-params key=<file.json>` — never string-interpolate untrusted text into Cypher.
- Always bind every parameter a script references:
  - `record.cypher`: always bind both `verdict` and `result` (pass `--param 'result={}'` on fail when `<INBOX>/<slug>.json` is absent). Token fields ride one `measured` map everywhere: `record.cypher`/`record-audit.cypher` apply it via `SET x += coalesce(….measured, {})` — Python paths (`land-and-record`, `fast-finish`, `record-report`) build it with `_measured.coerce_measured` (non-negative ints, loud on garbage), and agents invoking the cypher files directly pass the same `measured` sub-map (malformed values fail the INTEGER constraints loudly).
  - `board-read.cypher`: always bind `--param 'filter={}'` (or `{"since":"...","scope":"src/csv","include_resolved":false}`).
- **Atomicity**: Every single multi-clause Cypher statement (`MATCH ... CREATE ... SET ...;`) is already atomic in Relate — prefer one statement over multi-statement blocks whenever possible. When using `.begin` / `.commit` for multiple statements, pipe via stdin/heredoc with `.begin` and `.commit` **each on their own line** — never put Cypher on the same line as `.begin` (Relate treats the entire line as a dot-command and silently ignores the rest) and never use SQL `BEGIN;`/`COMMIT;` (syntax error, exit `6`).
- Single-quote `--param` arguments in bash; escape literal `'` inside JSON strings as `\u0027`.
- Never edit vault Markdown files by hand during a run — always go through `relate query`.

## Fast-Write Retry Helper (Shell)

Always buffer stdin once (or reopen the script file on each attempt) so retries never feed EOF to `relate query`:

```bash
relate_write() {
  local q
  q=$(cat)
  local tries=0
  while true; do
    printf '%s\n' "$q" | relate query --database "$VAULT" --mode jsonl "$@" && return 0
    local rc=$?
    tries=$((tries + 1))
    if [ "$rc" -ne 5 ] || [ "$tries" -ge 5 ]; then
      return "$rc"
    fi
    sleep "0.$(( (RANDOM % 8) + 2 ))"
  done
}
```

## Script Catalog

| Script | Mode | Purpose |
| --- | --- | --- |
| `cypher/body-properties.txt` | config | Canonical `--markdown-body-properties` list |
| `cypher/schema.cypher` | write (init) | Engine type & uniqueness constraints for all labels |
| `cypher/validate.cypher` | `--read-only=live` | Format & invariant gate; 0 rows = valid |
| `cypher/dispatch.cypher` | write (orch) | Claim frontier `Task`s → `in_progress`, return routing cols |
| `cypher/record.cypher` | write (orch) | Record `TaskRun` + telemetry, complete on pass or apply `next_status` atomically |
| `cypher/set-status.cypher` | write (orch) | Move tasks to `pending`, `failed`, or `cancelled` via `$update` map |
| `cypher/record-audit.cypher` | write (orch) | Atomically record `Audit`, link traceability edges, optionally update `Feature` |
| `cypher/set-feature.cypher` | write (orch) | Update `Feature` `stage`, `status`, PR metadata, or `ci_status` via `$patch` map |
| `cypher/brief.cypher` | `--read-only=live` | One task's scoped brief: priorities, active decisions, inputs, outputs, failures, L0 scoped board + L1 count, scripts, symbols |
| `cypher/check-result.cypher` | `--read-only=live` | Validate `<inbox>/<slug>.json` output keys & scalar/list types |
| `cypher/status.cypher` | `--read-only=live` | Per-wave task state + rolled-up `TaskRun` telemetry & history |
| `cypher/attention.cypher` | `--read-only=live` | `failed`, `in_progress`, and genuinely `blocked-by-failed` tasks |
| `cypher/feature.cypher` | `--read-only=live` | Full traceability bundle: Feature, Input, Design, FeatureSpec, Acceptance, Decisions, Audits |
| `cypher/board-post.cypher` | fast write (any) | Post terse scoped `Message` (≤400 chars, deduplicated, ≤5 per task; rejects >400 rather than truncating) |
| `cypher/board-resolve.cypher` | fast write (any) | Mark a `Message` resolved so stale gotchas/conflicts stop appearing in briefs |
| `cypher/board-read.cypher` | `--read-only=live` | Read live board posts via `$filter` (`{since?, scope?, include_resolved?}`) |
| `cypher/script-register.cypher` | fast write (any) | Register Code Mode `Script` node |
| `cypher/script-list.cypher` | `--read-only=live` | List registered Code Mode scripts |
| `cypher/telemetry.cypher` | `--read-only=live` | Roll up duration and tokens across both `TaskRun` and `Audit` records |
| `cypher/answer-questions.cypher` | write (orch/fleet) | Record human answers on `Question` nodes and flip `waiting_human` → `active` |
| `cypher/fleet-schema.cypher` | write (fleet init) | Constraints for Fleet vault (`Batch`, `Issue`, `Session`) |
| `cypher/fleet-validate.cypher` | `--read-only=live` | Fleet vault invariant check |
| `cypher/fleet-status.cypher` | `--read-only=live` | Full Fleet batch, issues, conflict/dep edges, sessions |
| `scripts/orch.py` | Python 3 stdlib | JSON-driven stage writers (`init-feature`, `save-fast`, `save-design`, `save-spec`, `save-tasks` with size & redundant-verify guards), `post-msg`/`resolve-msg`, batch `worktrees`, `auto-gate`, and atomic `land-and-record` |
| `scripts/fleet.py` | Python 3 stdlib | Fleet vault init, dedupe+conflict ingest, stacked conflict-free slot claims, Q&A batching, durable-only `_shared` promotion, tooling-filtered bootstrap, `_shared/history.jsonl` archiving (`archive-feature`), `distill-candidates`, CLI spawner |

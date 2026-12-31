---
description: Coordinates a fleet of parallel rbuild sessions across N Linear or GitHub issues (default up to 10 concurrent) — dedupes against existing vaults/PRs, builds a conflict & dependency graph, stacks branches for overlapping issues, parks ambiguous issues into one batched human Q&A digest, syncs tracker states, and shares cross-session scripts and gotchas.
---

Coordinate a fleet of rbuild sessions for `$ARGUMENTS` (e.g. a Linear team/board/project filter, GitHub repo/label/milestone, or list of issue IDs/URLs, with optional `--limit N`, `--max-parallel N` default `10`, `--budget-tokens N` unbounded when omitted).

**CRITICAL: run in the main conversation context, never inside a forked subagent.**

Read `${CLAUDE_PLUGIN_ROOT}/reference/ontology.md` and `${CLAUDE_PLUGIN_ROOT}/reference/cypher.md` before starting.

## Prerequisites & Principles

- Verify `relate --version` (`>= 1.4.0`) and `python3 --version` (`>= 3.9`).
- **Tracker-tool-agnostic**: Use whatever Linear or GitHub tool is available in this environment (e.g. Linear MCP, `everything-cli`, `gh`, or user-configured CLI) — never hardcode one vendor wrapper.
- **Unbounded budget by default**: Only enforce a fleet token cap when the user passes `--budget-tokens N`.
- **Stacked branches for overlapping issues**: When Issue B depends on or conflicts with Issue A and A reaches `pr_open`, B forks off A's branch (`base_branch = A.branch`) and opens its draft PR against A's branch instead of waiting for A to merge.
- **Non-blocking human Q&A**: Ambiguous issues run with `--headless`, park in `waiting_human`, and free their concurrency slot immediately. Batch all parked questions into **one** digest for the user, apply answers, and warm-resume parked sessions.

## Step 0: Initialize Fleet Vault

Resolve `BASE` = repo default branch, `BATCH` = kebab-case batch slug (e.g. `fleet-20261206-1600`), then resolve paths via:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" paths "$BATCH"
```

Parse `GC` (`gc`), `FLEET_DIR` (`fleet_dir` = `<GC>/rbuild/_fleet/<BATCH>`, ephemeral run logs & manifests), and `FLEET_VAULT` (`fleet_vault` under `${RBUILD_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/fleets/<BATCH>/vault`, persistent).

Write `<FLEET_DIR>/batch.json` (`{name, source, max_parallel, limit, budget_tokens}`) and initialize the Fleet Markdown vault:

```bash
mkdir -p "$FLEET_DIR/runs"
python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" init "$FLEET_VAULT" "$FLEET_DIR/batch.json"
```

## Step 1: Intake, Scope Prediction & Conflict Graph

1. **Fetch candidate issues** from the requested Linear board / GitHub repo / issue list (up to `--limit`, default `20`), capturing `external_id` (canonical e.g. `linear:ENG-142` or `github:org/repo#88`), `tracker`, `title`, `url`, `priority` (1 = highest), `body`, and any explicit `depends_on` blockers.
2. **Pre-flight scope prediction (fast, batched)**: Dispatch 1–2 parallel read-only `rbuild-researcher` subagents (`Agent file: ${CLAUDE_PLUGIN_ROOT}/agents/rbuild-researcher.md`) to inspect the repo structure and estimate `predicted_paths` (top file/directory prefixes) for all candidate issues in one batch — do not spawn one researcher per issue.
3. **Ingest, dedupe & build conflict graph**: Write `<FLEET_DIR>/issues.json` and run:
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" ingest "$FLEET_VAULT" "$GC" "$FLEET_DIR/issues.json"
   ```
   This automatically skips issues already tracked in active/completed per-feature vaults, creates pairwise `CONFLICTS_WITH` edges for overlapping `predicted_paths`, and wires explicit `DEPENDS_ON` edges.
4. Validate:
   ```bash
   relate query --read-only=live --database "$FLEET_VAULT" --mode jsonl < "${CLAUDE_PLUGIN_ROOT}/cypher/fleet-validate.cypher"
   ```
   Report the batch summary (queued, skipped, conflict pairs, dependency chains).

## Step 2: Slot Scheduling & Session Spawning Loop

Repeat until no `queued`, `claimed`, `running`, or `waiting_human` issues remain (or `budget_exhausted`):

1. **Claim next conflict-free slots**:
   ```bash
   python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" claim-slots "$FLEET_VAULT" "$BASE"
   ```
   Each returned entry carries `name`, `external_id`, `feature_slug`, `feature_vault`, `base_branch` (automatically set to an upstream/conflicting peer's `pr_open` branch when stacking!), `stacked_on`, `title`, and `url`.
2. **For every claimed issue**:
   - **Tracker writeback (claim)**: move the issue to *In Progress* (Linear) or label/assign it (GitHub) using the environment's tracker tool.
   - **Spawn isolated rbuild session** passing `--headless --external-id <external_id> --base <base_branch>`:
     - **OpenChamber backend** (preferred when `tools.openchamber` is available):
       Call `session.create` with `ownWork: true`, `returnResult: true`, `worktree: <feature_slug>`, `branch: <prefix>/<feature_slug>`, `startRef: <base_branch>`, and prompt:
       ```text
       /rbuild --headless --external-id <external_id> --base <base_branch> <url-or-full-issue-text>
       ```
     - **CLI fallback** (outside OpenChamber):
       Write prompt to `<FLEET_DIR>/runs/<name>.prompt.txt` and launch:
       ```bash
       python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" spawn-cli <opencode|claude> <worktree> "$FLEET_DIR/runs/<name>.log" "$FLEET_DIR/runs/<name>.prompt.txt"
       ```
   - Record `status: 'running'`, `branch`, and `session: {id, backend, status: 'running'}` via:
     ```bash
     python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" update-issue "$FLEET_VAULT" "$FLEET_DIR/runs/<name>.patch.json"
     ```
3. **Handle session completions as they arrive** (never wait for all 10 to finish before refilling a freed slot):
   - **Parked on questions** (`PARKED_QUESTIONS <slug> <count>`):
     - Update fleet issue to `status: 'waiting_human'`, `session.status: 'parked'`.
     - Immediately loop back to step 1 to backfill the freed slot with the next non-conflicting issue.
   - **Green Draft PR opened / Merged (`pr_open` or `done`)**:
     - **Record holistic telemetry & message board into the Fleet Relate DB** (ALWAYS run when a child finishes — captures per-run timing, tokens, models, harnesses as `RunTelemetry` and every agent message board entry as `BoardMessage`, and links `Issue.feature_vault` to the persistent feature vault):
       ```bash
       python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" record-report "$FLEET_VAULT" "$ISSUE_NAME" auto --gc "$GC" --session-id "$SESSION_ID" --status <pr_open|done> [--tokens-in <N>] [--tokens-out <N>] [--cache-read <N>] [--cache-write <N>] [--duration-ms <N>]
       ```
       (`auto --gc "$GC"` automatically resolves the issue's persistent `feature_vault` — or pass the explicit `$FEATURE_VAULT` path. If the child emitted a `` ```json rbuild-summary `` block or session token totals, pass them via `--tokens-in` / `--tokens-out` / `--cache-read` / `--cache-write` / `--duration-ms` or `--report-json`; when the PR is later merged, re-run `record-report` with `--status done` — it is idempotent.)
     - **Tracker writeback (In Review / Done)**: comment on the Linear/GitHub issue with the draft PR URL + concise summary (noting if stacked on `<stacked_on>`) and move Linear state to *In Review* (or *Done* when merged).
     - Promote reusable scripts & global gotchas to `_shared/` (if not already promoted by Stage 6).
     - Immediately loop back to step 1 — any issue waiting on or stacking onto this branch is now unblocked!
   - **Failed / escalated**:
     - Record partial telemetry & message board via `fleet.py record-report "$FLEET_VAULT" "$ISSUE_NAME" auto --gc "$GC" --session-id "$SESSION_ID" --status failed` (so failure timing, tokens, models, and board gotchas are preserved), leave a concise failure note on the tracker (if appropriate), and backfill the freed slot.
4. **Stall Recovery (Nudge Rule)**:
   - Whenever checking progress (e.g. on a wake or timer, or reading `${CLAUDE_PLUGIN_ROOT}/cypher/fleet-status.cypher` with `--read-only=live`), check `session.status` for every `running` issue and list active child subagents (`session.list(busy: true, children: true)`).
   - If a `running` child session is `idle` AND has **zero** busy child subagents AND has not reported `pr_open`, `PARKED_QUESTIONS`, or `failed`: read its last assistant message (`session.messages(lastAssistant: true)`) and nudge it via `session.send(sessionId, "Your background work appears idle/complete — pick up its result and continue through draft PR.")` (cap at 2 nudges per session before escalating).
5. **Batched Human Q&A Digest**:
   - Whenever `waiting_human` issues exist AND either (a) no more runnable `queued` issues can fill slots or (b) the initial wave has settled:
     ```bash
     python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" collect-questions "$FLEET_VAULT" "$GC"
     ```
   - Present **all** parked issues' open questions in **one** batched prompt (using `openchamber_render` with `ui` + `awaitAnswer` in OpenChamber, or one consolidated message otherwise — one section/Card per issue). Notify the user via `openchamber_notify` if away.
   - Once answered, write `<FLEET_DIR>/answers.json` and apply:
     ```bash
     python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" apply-answers "$FLEET_VAULT" "$GC" "$FLEET_DIR/answers.json"
     ```
   - **Warm-resume each answered session**: in OpenChamber call `session.send(sessionId, "Answers recorded in the vault. Resume with /rbuild-resume <feature_slug> --headless.")`; on CLI fallback launch `spawn-cli` with `/rbuild-resume <feature_slug> --headless`.

## Step 3: Final Fleet Report (Fixed Template)

Always generate the final summary from the Fleet Relate DB using the standardized template (`${CLAUDE_PLUGIN_ROOT}/templates/fleet-summary.md`) so every fleet run produces the exact same format:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/scripts/fleet.py" summary "$FLEET_VAULT" --gc "$GC" --complete
```

Present the rendered Markdown summary verbatim to the user (covering Overview, Model Breakdown, Issues, Stacked PR Chains, Message Board Archive, Skipped & Failed Issues, and Next Steps — including `/rbuild:distill` when `_shared/` collected durable learnings) and notify the user (`openchamber_notify`) when the batch finishes.

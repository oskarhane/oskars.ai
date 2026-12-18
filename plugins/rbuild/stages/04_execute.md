# Stage 4: Execute (Dynamic Dataflow)

One job: run the task DAG concurrently in isolated worktrees using adaptive review, warm retries, atomic land+record, and dynamic graph mutations while keeping the orchestrator context-blind.

## Inputs
- Working: routing rows from `<plugin>/cypher/dispatch.cypher`, one-line agent replies, JSON output from `<plugin>/scripts/orch.py`
- Reference: none needed (inline prompts below)

**Do NOT load:** task diffs, `<INBOX>/<slug>.json` contents, `agents/rbuild-implementer.md`, `agents/rbuild-reviewer.md`, `agents/rbuild-auditor.md`, or Stages 00–03/05–06.

## Process
Clear `INBOX` (`find "$INBOX" -type f -delete`). Loop until `dispatch.cypher` returns no rows and zero subagents are in flight:

1. **CLAIM**: run `<plugin>/cypher/dispatch.cypher` (buffered-stdin retry on exit `5`).
2. **DISPATCH (parallel, warm retries, STRICT 1-LINE PROMPTS)**:
   - **Single-task shortcut**: if there is only **1** task in the entire graph (zero concurrent siblings), **still dispatch `rbuild-implementer`** (the orchestrator NEVER edits code or runs builds/tests itself — always delegate!) and simply pass `Worktree: <FT>` (already an isolated git worktree, avoiding a duplicate `target/`/`node_modules`; pass `--no-merge` to `land-and-record`).
   - Else create/reuse worktrees for all claimed file-touching tasks (`code|test|harness|chore`) in one call:
     ```bash
     python3 "<plugin>/scripts/orch.py" worktrees "$WT" "$BRANCH" <slug1> <slug2> ...
     ```
     Read-only tasks (`research|decision`) receive `FT` read-only.
   - Record start time (`started_at`, `START_MS`) and **launch the ENTIRE claimed frontier in parallel in a single turn** (`run_in_background: true` / `background: true`; never serialize independent ready tasks one-by-one):
     - **Fresh attempt** (attempt 1, `fallback`, or resumed without handle): dispatch `rbuild-implementer` with **ONLY this exact 1-line prompt (≤ 350 chars — append NOTHING: no title, acceptance, design, file paths, or code snippets; the agent reads its brief from the vault itself)**:
       ```text
       rbuild task `<task-slug>`. Vault: <VAULT>. Worktree: <worktree>. Feature branch: <BRANCH>. Agent file: <plugin>/agents/rbuild-implementer.md.
       ```
       Keep the returned subagent handle (`sessionID` / agent resume ID).
     - **Warm retry** (`retry` policy with live handle, **only after Step 4 recorded the failed attempt**): resume that handle with ONLY the failed criteria (`Retry <task-slug>. Fix these failed criteria, re-run checks, rewrite <INBOX>/<task-slug>.json, reply done <task-slug>:\n- <criterion>`).
   - Stay context-blind while subagents run — end the turn and wait for completions.
3. **ADAPTIVE REVIEW (or Combined Review+Audit on 1-task features)**:
   - `failed <slug>: <reason>` or missing `<INBOX>/<slug>.json` → verdict `fail`.
   - **1-task combined Review+Audit**: when the feature graph has **only 1 task total** (no multi-task merge seams), do NOT run `rbuild-reviewer` followed by a duplicate Stage 5 auditor on the identical commit. Instead dispatch **one** fresh `rbuild-auditor` in combined mode with **ONLY this exact 1-line prompt (≤ 350 chars — append NOTHING)**:
     ```text
     rbuild audit `<feature-slug>` [mode:single-task task:<task-slug>]. Vault: <VAULT>. Worktree: <FT>. Feature branch: <BRANCH>. Base branch: <BASE>. Scripts: <SCRIPTS>. Agent file: <plugin>/agents/rbuild-auditor.md.
     ```
     - On `<task-slug>: VERDICT: pass` AND `AUDIT_VERDICT: pass`: run Step 4 (`land-and-record --no-merge`); if recorded `verdict == "pass"`, immediately run `<plugin>/cypher/record-audit.cypher` (`next_stage: "pr"`) and **jump directly to `stages/06_pr.md`** (skipping Stage 5!).
     - On fail: run Step 4 (`verdict: fail`, `next_status` per `failure_policy`) and warm-retry the implementer with ONLY the `[fail]`/`BLOCKER:` lines.
   - **Multi-task (2+ tasks)** on `done <slug>` (or `done <slug> [uncertain]`): promote to `deep` on retry (`attempt > 1`), `[uncertain]`, or prior merge conflict; else use `review_tier`:
     - **`auto`**: run `python3 "<plugin>/scripts/orch.py" auto-gate "$VAULT" "$INBOX" "$BRANCH" <slug> [worktree]`. `ok: true` → `pass` (zero LLM cost). `ok: false` only for `out-of-scope change:` → promote to `targeted`; missing/invalid output → `fail`.
     - **`targeted` / `deep`**: dispatch a **fresh** `rbuild-reviewer` in background (batch up to 4 `targeted` tasks; run `deep` alone) with **ONLY this exact 1-line prompt per task (append NOTHING else)**:
       ```text
       rbuild task `<task-slug>` [tier:<targeted|deep>]. Vault: <VAULT>. Worktree: <worktree>. Feature branch: <BRANCH>. Agent file: <plugin>/agents/rbuild-reviewer.md.
       ```
4. **LAND + RECORD + CLEANUP (ALWAYS run on BOTH pass and fail — before any retry!)**:
   - Compute `completed_at`, `duration_ms`, `model_used`, `harness_used`, and `tokens_in`/`tokens_out` (+ `cache_read`/`cache_write` breakdown) when measured — OpenCode: `rbuild_usage` tool with the subagent's `sessionID`; Claude Code: the `rbuild subagent usage:` line the rbuild hook attaches to the Task result; never invent, omit when unmeasured (rendered n/a, never 0) — and on fail `next_status` (`retry`/`fallback` with `attempt < 2` → `pending`; `skip` → `cancelled`; `escalate`/`stop`/exhausted → `failed`).
   - Write `<INBOX>/<slug>.verdict.json` and run:
     ```bash
     python3 "<plugin>/scripts/orch.py" land-and-record "$VAULT" "$INBOX" "$FT" "$WT" "$BRANCH" <slug> "<INBOX>/<slug>.verdict.json" [--worktree <worktree>] [--no-merge] [--drop-worktree]
     ```
     Pass `--no-merge` on fail/read-only/single-task-FT; pass `--drop-worktree` on `fallback` retry. On `stop` with `failed`, claim nothing more and drain in-flight work.
5. **DYNAMIC GRAPH MUTATION (atomic)**:
   - If a completed `research` task or `CONTRADICTS` finding requires new/cancelled tasks or a superseding `Decision`, execute the full mutation in one Cypher statement (linking `GOVERNS` on mid-run decisions) and validate via `<plugin>/cypher/validate.cypher`. Prompt the user only if a user-locked destination/scope must change.
6. **True dataflow (no wave barriers)**: re-run `dispatch.cypher` immediately after every record or mutation and dispatch newly unblocked tasks right away without waiting for unrelated in-flight tasks.
7. **Exit**: when frontier is empty and nothing is in flight, run `<plugin>/cypher/attention.cypher` (`--read-only=live`):
   - Any `failed` task → update `Feature` via `<plugin>/cypher/set-feature.cypher` (`status: 'escalated'`, preserving `stage: 'execute'`) and report to user.
   - Else if combined 1-task Review+Audit already passed and set `stage = 'pr'` → go straight to `stages/06_pr.md`.
   - Else read `pr_number` from `feature.cypher`: if set → `set-feature.cypher` (`stage: 'pr'`) and return to `stages/06_pr.md`; else `set-feature.cypher` (`stage: 'audit'`) and auto-advance to `stages/05_audit.md`.

## Outputs
- All tasks `completed` or `cancelled`, passing code merged into `FT`, every attempt recorded as `TaskRun` (plus passing `Audit` on 1-task features).

## Check
`<plugin>/cypher/attention.cypher` returns 0 rows.

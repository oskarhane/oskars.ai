# Stage 5: End-to-End Audit & Auto-Remediation

One job: dispatch a fresh end-to-end auditor in `FT` (handle-only), record the `Audit` node, and auto-remediate any blockers (max 3 rounds).

## Inputs
- Working: `<slug>`, `<VAULT>`, `<FT>`, `<BRANCH>`, `<BASE>`, `<SCRIPTS>`
- Reference: none needed

**Do NOT load:** `feature.cypher` JSON into the orchestrator, raw diffs, `agents/rbuild-auditor.md`, or Stages 00–04/06.

## Process
If Stage 4 already recorded a passing `Audit` via the 1-task combined Review+Audit pass (`Feature.stage == 'pr'`), skip Stage 5 and go straight to `stages/06_pr.md`.

Run up to 3 audit rounds:

1. Dispatch a **fresh** `rbuild-auditor` in `FT` (foreground) with **ONLY this exact 1-line handle prompt (≤ 350 chars — append NOTHING else; the auditor reads `feature.cypher` live itself)**:
   ```text
   rbuild audit `<slug>`. Vault: <VAULT>. Worktree: <FT>. Feature branch: <BRANCH>. Base branch: <BASE>. Scripts: <SCRIPTS>. Agent file: <plugin>/agents/rbuild-auditor.md.
   ```
   Capture telemetry (`model_used`, `harness_used`, `duration_ms`, and measured `tokens_in`/`tokens_out` + `cache_read`/`cache_write` as in Stage 4 — never invent, omit when unmeasured).
2. Parse the closing contract block (`AUDIT_VERDICT`, `TESTS_PASSED`, `BENCHMARKS`, and any `BLOCKER:` lines).
3. **If `AUDIT_VERDICT: pass`**: record via `<plugin>/cypher/record-audit.cypher` (`next_stage: "pr"`) and auto-advance to `stages/06_pr.md`.
4. **If `AUDIT_VERDICT: fail`**:
   - If `round >= 3`: record via `<plugin>/cypher/record-audit.cypher` (`next_status: "escalated"`, keeping `stage: "audit"`), relay blocking findings verbatim to user, and stop.
   - Else: record `Audit`, convert each `BLOCKER:` into narrowly scoped remediation task(s) (`origin: 'audit'`, `SPAWNED_BY` the `Audit` node) and set `f.stage = 'execute'` in one Cypher statement, validate via `<plugin>/cypher/validate.cypher`, run `stages/04_execute.md` for the delta, and loop to step 1.

## Outputs
- `Audit` node(s) in `VAULT` with traceability (`HAS_AUDIT`, `AUDITED`) and telemetry; `Feature.stage = 'pr'` on pass.

## Check
Latest `Audit` has `verdict: 'pass'` and `tests_passed: true`. Auto-advance to `stages/06_pr.md`.

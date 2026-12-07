# Stage 3: Extract Tasks

One job: decompose `Design` + `FeatureSpec` into the **fewest coherent `Task` nodes** that capture real parallelism — zero ceremony tasks, zero redundant `verify` tasks.

## Inputs
- Working: `$WT/design.json`, `$WT/spec.json`
- Reference (selective): `<plugin>/reference/adaptive-review.md` (§3 Adaptive Verification & Review only)

**Do NOT load:** Stages 00–02, 04–06, `agents/*.md`, or source files already summarized in `spec.json`.

## Process
1. **Chart the largest coherent task one context can implement precisely — including its own unit tests.**
   - Every extra task costs a full worktree, compile, subagent run, review, and merge (~5–10 min in compiled repos).
   - **Never split a task from its own unit tests**, and **never build a sequential chain** of tasks one agent could implement cleanly in one pass.
   - Split ONLY when 2+ tasks truly run in parallel (real fan-out), or a join integration test depends on 2+ parallel code tasks.
2. **Hard bans (enforced by `orch.py save-tasks` & `validate.cypher`)**:
   - **NEVER chart a `verify` task** (`verify-gates`, `verify-full-gates`, etc.) to run fmt, clippy, lint, or test suites — Stage 5 Audit already runs full verification once (`orch.py save-tasks` rejects `type: 'verify'`).
   - **NEVER chart standalone ceremony tasks** for unrequested ADRs (`decision`), changelogs (`.changes/`), or broad doc sweeps (`docs/`). Orphan `chore` tasks fail `validate.cypher`. If the repo needs a tiny changelog fragment or doc note, fold it into the `code` task or handle it in Stage 6 right before `gh pr create`.
3. Apply the **cut test**: declare `inputs: [{key, shape, from_task, from_key}]` *only* when a task genuinely reads an upstream task's output (`orch.py save-tasks` auto-wires `Field.name`, `FROM`, and `DEPENDS_ON`).
4. **Write terse `$WT/tasks.json` (target ≤ 4 KB, hard cap 8 KB)**:
   - Typically **1–4 tasks** total; **1–3** concrete `acceptance` bullets per task; `test_plan` ≤ 150 chars.
   - Each task sets: `name`, `title`, `type` (`research|code|test|harness|decision|chore`), `acceptance`, `test_plan`, advisory `model_hint` (`cheap|medium|large`), `review_tier` (`auto` for isolated new files/tests/harnesses/chores; `targeted` for integrating into existing modules; `deep` for high-risk concurrency/security/migration), `failure_policy` (`retry|fallback|skip|escalate|stop`), `paths`, `outputs: [{key, shape}]`, `satisfies: ['a-1', ...]`, optional `governed_by: ['d-1', ...]`.
   - Chart an upfront `harness` task ONLY when a dedicated perf/memory benchmark harness is required by `Design.priorities`.
5. Persist + validate in one call:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-tasks "$VAULT" "$WT/tasks.json"
   ```
   Fix any reported violation rows until `violations` is `[]`.

## Outputs
- Validated task DAG in `VAULT`, `Feature.stage = 'execute'`.

## Check
`orch.py save-tasks` exits `0` with `"violations": []`. Auto-advance to `stages/04_execute.md`.

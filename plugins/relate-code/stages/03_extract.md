# Stage 3: Extract Tasks

One job: decompose `Design` + `FeatureSpec` into narrowly scoped `Task` nodes with explicit contracts, test/benchmark plans, advisory `model_hint`, and adaptive `review_tier`.

## Inputs
- Working: `$WT/design.json`, `$WT/spec.json`
- Reference (selective): `<plugin>/reference/adaptive-review.md` (§3 Adaptive Verification & Review only)

**Do NOT load:** Stages 00–02, 04–06, `agents/*.md`, or source files already summarized in `spec.json`.

## Process
1. Decompose into crisp, narrowly scoped tasks — **never split for ceremony** (on `fast`, a single `code` task is often ideal).
2. Apply the **cut test**: declare `inputs: [{key, shape, from_task, from_key}]` *only* when a task genuinely reads an upstream task's output (`orch.py save-tasks` auto-wires `Field.name`, `FROM`, and `DEPENDS_ON`). Independent tasks have no `from_task` and run concurrently.
3. For each task set:
   - `name` (kebab-case), `title`, `type` (`research|code|test|harness|decision|verify|chore`)
   - Concrete narrow `acceptance` bullets + explicit `test_plan` (how to prove what matters for this task)
   - `model_hint` (`cheap|medium|large` — advisory only, no mapping table)
   - `review_tier`: `auto` for isolated new files/tests/harnesses/chores; `targeted` for tasks integrating into existing codebase modules/shared interfaces; `deep` for high-risk concurrency/security/migration
   - `failure_policy`: `retry|fallback|skip|escalate|stop`
   - `paths`: expected repo path prefixes touched (drives scoped blackboard briefs & `auto`-tier scope checks)
   - `outputs: [{key, shape}]`, `satisfies: ['a-1', ...]`, optional `governed_by: ['d-1', ...]`
4. **Test- & benchmark-first**: whenever `Design.priorities` stresses performance, memory, latency, or tricky correctness invariants, chart an upfront `harness` task. Chart unresolved technical unknowns as Wave 0 `research` tasks.
5. Write `$WT/tasks.json` (`{tasks: [...]}`) and persist + validate in one call:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-tasks "$VAULT" "$WT/tasks.json"
   ```
   Fix any reported violation rows until `violations` is `[]`.

## Outputs
- Validated task DAG in `VAULT`, `Feature.stage = 'execute'`.

## Check
`orch.py save-tasks` exits `0` with `"violations": []`. Auto-advance to `stages/04_execute.md`.

# Stage 2: Plan (`FeatureSpec`)

One job: inspect exact integration points and test/benchmark infrastructure in `FT`, then persist `FeatureSpec` and feature-level `Acceptance` nodes.

## Inputs
- Working: `$WT/design.json` and exact target modules/test configs in `FT`
- Reference: none required

**Do NOT load:** Stages 00, 01, 03–06, or `agents/relate-code-{implementer,reviewer,auditor}.md`.

## Process
1. Inspect exact integration points in `FT` (direct read on `fast`; targeted inspection or `relate-code-researcher` on `standard`):
   - Files, types, interfaces, and canonical helpers to reuse.
   - Test runner, linter, formatter, typechecker, and benchmark tooling.
2. Prompt the user *only* if deep code inspection uncovers a genuine contradiction, breaking change, or hidden scope trade-off (if `HEADLESS = true`, park `Question` nodes with `stage: 'spec'` and `f.status = 'waiting_human'`, replying `PARKED_QUESTIONS <slug> <count>`).
3. Write `$WT/spec.json` (`{title, in_scope, out_of_scope, integration_plan, technologies, test_strategy, benchmark_strategy, acceptance: [{text, verification_method}], decisions?: [...]}`), aligning `test_strategy` and `benchmark_strategy` with `Design.priorities`.
4. Persist atomically:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-spec "$VAULT" "$WT/spec.json"
   ```

## Outputs
- `FeatureSpec` (`spec-1`) + `Acceptance` (`a-1`, …) + any new `Decision`s in `VAULT`, `Feature.stage = 'extract'`.

## Check
`orch.py save-spec` exits `0` with `acceptance_added >= 1`. Auto-advance to `stages/03_extract.md`.

# Stage 2: Plan (`FeatureSpec`)

One job: inspect exact integration points and test/benchmark commands in `FT`, then persist a terse `FeatureSpec` and feature-level `Acceptance` nodes.

## Inputs
- Working: `$WT/design.json` and exact target modules/test configs in `FT`
- Reference: none required

**Do NOT load:** Stages 00, 01, 03–06, or `agents/relate-code-{implementer,reviewer,auditor}.md`.

## Process
1. Inspect exact integration points in `FT` (direct read; avoid extra researcher subagents if Stage 1 already mapped the files):
   - Files, types, interfaces, and canonical helpers to reuse.
   - Narrow scoped test command, linter/formatter, and benchmark command (if applicable).
2. Prompt the user *only* if deep code inspection uncovers a genuine contradiction, breaking change, or hidden scope trade-off (if `HEADLESS = true`, park `Question` nodes with `stage: 'spec'` and `f.status = 'waiting_human'`, replying `PARKED_QUESTIONS <slug> <count>`).
3. **Write terse `$WT/spec.json` (target ≤ 2.5 KB, hard cap 5 KB)**:
   - Keep prose compact (`integration_plan` ≤ 600 chars, `test_strategy` ≤ 400 chars, `benchmark_strategy` ≤ 300 chars).
   - Write **2–5** crisp feature-level `acceptance` bullets (`{text, verification_method}`) — never pad with 10+ redundant criteria.
   - Only include docs/ADRs/changelogs in `in_scope` if the user prompt explicitly requested them.
4. Persist atomically:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-spec "$VAULT" "$WT/spec.json"
   ```

## Outputs
- `FeatureSpec` (`spec-1`) + `Acceptance` (`a-1`, …) + any new `Decision`s in `VAULT`, `Feature.stage = 'extract'`.

## Check
`orch.py save-spec` exits `0` with `acceptance_added >= 1`. Auto-advance to `stages/03_extract.md`.

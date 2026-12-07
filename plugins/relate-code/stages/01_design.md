# Stage 1: Design (Front-Loaded Alignment)

One job: settle the one-line destination, ranked quality priorities, architecture, and key decisions — tersely, prompting the user only for genuine gaps.

## Inputs
- Working: `$WT/stage0.json` and `FT` codebase (read-only)
- Reference: none required (only `<plugin>/agents/relate-code-researcher.md` path when dispatching researchers)

**Do NOT load:** Stages 02–06, `agents/relate-code-implementer.md`, `agents/relate-code-reviewer.md`, or `agents/relate-code-auditor.md`.

## Process
1. **Research**:
   - On `fast`: read the 1–5 relevant files in `FT` directly (never spawn researcher subagents on `fast`).
   - On `standard`: dispatch 1–2 parallel read-only `relate-code-researcher` subagents (`Agent file: <plugin>/agents/relate-code-researcher.md`) with a **terse ≤ 5-line prompt** (exact question + target paths only).
2. **Check ambiguity**: verify whether **destination** (one line), **quality priorities** (e.g. correctness, memory, performance), and **key architecture trade-offs** are already settled.
3. **Resolve gaps (front-loaded)**:
   - Clear: ask nothing and proceed.
   - `HEADLESS = true` with genuine ambiguities: write one `(:Question {name: 'q-1', text, options, stage: 'design', status: 'open', at})` per question linked `(:Feature)-[:HAS_QUESTION]->(:Question)`, set `f.status = 'waiting_human'` (keeping `f.stage = 'design'`) in one Cypher statement, reply `PARKED_QUESTIONS <slug> <count>`, and stop cleanly.
   - Interactive with genuine ambiguities: ask in concise batched rounds (≤5 questions/round) and fold answers in immediately.
4. **Persist tersely (`design.json` target ≤ 2.5 KB, hard cap 5 KB)**:
   - Bullets, not essays: `architecture` ≤ 600 chars, `constraints` ≤ 400 chars, `findings` ≤ 600 chars, ≤ 5 key `decisions` (1-sentence `rationale` each).
   - Write `$WT/design.json` and run:
     ```bash
     python3 "<plugin>/scripts/orch.py" save-design "$VAULT" "$WT/design.json"
     ```

## Outputs
- `Design` (`design-1`) + one `Decision` node per settled choice (`d-1`, …) in `VAULT`, `Feature.stage = 'spec'`.

## Check
`orch.py save-design` exits `0`. Auto-advance to `stages/02_spec.md`.

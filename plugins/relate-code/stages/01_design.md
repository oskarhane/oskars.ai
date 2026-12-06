# Stage 1: Design (Front-Loaded Alignment)

One job: settle the one-line destination, ranked quality priorities, architecture, and decisions — prompting the user only for genuine gaps.

## Inputs
- Working: `$WT/stage0.json` and `FT` codebase (read-only)
- Reference: none required (only `<plugin>/agents/relate-code-researcher.md` path when dispatching researchers)

**Do NOT load:** Stages 02–06, `agents/relate-code-implementer.md`, `agents/relate-code-reviewer.md`, or `agents/relate-code-auditor.md`.

## Process
1. **Research**:
   - On `fast`: read the 1–3 relevant files in `FT` directly (skip subagent fan-out).
   - On `standard`: dispatch 1–3 parallel read-only `relate-code-researcher` subagents (`Agent file: <plugin>/agents/relate-code-researcher.md`) against `FT` to map existing architecture, modules, conventions, and constraints.
2. **Check ambiguity**: verify whether **destination** (one line), **quality priorities** (e.g. correctness, memory, performance, latency, compatibility), and **key architecture trade-offs** are already settled.
3. **Resolve gaps (front-loaded)**:
   - Clear (especially on `fast` or a thorough spec): ask nothing and proceed.
   - `HEADLESS = true` with genuine ambiguities: write one `(:Question {name: 'q-1', text, options, stage: 'design', status: 'open', at})` per question linked `(:Feature)-[:HAS_QUESTION]->(:Question)`, set `f.status = 'waiting_human'` (keeping `f.stage = 'design'`) in one Cypher statement, reply `PARKED_QUESTIONS <slug> <count>`, and stop cleanly.
   - Interactive with genuine ambiguities: ask in concise batched rounds (≤5 questions/round) and fold answers in immediately.
4. **Persist atomically**: write `$WT/design.json` (`{destination, priorities, architecture, constraints, findings, decisions: [{title, choice, rationale, alternatives_ruled_out, decided_by}]}`) and run:
   ```bash
   python3 "<plugin>/scripts/orch.py" save-design "$VAULT" "$WT/design.json"
   ```

## Outputs
- `Design` (`design-1`) + one `Decision` node per settled choice (`d-1`, …) in `VAULT`, `Feature.stage = 'spec'`.

## Check
`orch.py save-design` exits `0`. Auto-advance to `stages/02_spec.md`.

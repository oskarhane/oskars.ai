# Proportionality, Adaptive Review, Code Mode & Engineering Bar

## 1. Proportionality Tracks (No Over-Engineering)

Classify every incoming request in Stage 0 before spawning subagents:

| Track | When to use | Behavior |
| --- | --- | --- |
| `fast` **(default for cohesive work)** | Well-specified change fitting in one coherent context (typically 1–12 related files sharing invariants) — **even if it modifies existing modules or is a performance fix** | 2-command vault (`orch.py fast-start` / `fast-finish`) in isolated worktree `FT`; read relevant files and design in repo-native idioms directly (opt-in 1-shot pre-edit Design Critic via `scripts/critic.py --mode design` ONLY when `RELATE_CODE_CRITIC_MODEL` is set, e.g. pairing a fast coder with a stronger critic model); implement cleanly with public-API/full-pipeline test + proportional scoped verify + single pre-commit `git diff` self-review; skip Stages 01–05 → green draft PR |
| `standard` | Whenever **2+ independent subsystems/modules/layers** can genuinely run **in parallel** across separate worktrees (maximize real fan-out) OR the destination/architecture is genuinely ambiguous/underspecified | 1–2 parallel read-only researchers (≤5-line prompts); front-loaded batched Q&A only on real gaps; terse `design.json` / `spec.json` / `tasks.json`; wide shallow DAG maximizing real parallel fan-out (zero serial chains, zero `verify-gates`, zero unrequested ADR/changelog/doc-sweep tasks); parallel worktrees with true dataflow; adaptive review; full audit + benchmarks; green draft PR |

Even on `fast`, **always work in an isolated git worktree** and persist vault artifacts so audit and PR have full traceability.

## 2. Engineering Bar (Binding on All Agents)

- **Most fitting, direct, elegant solution**: Prefer **no abstraction** unless keeping code direct is genuinely awkward. Never add speculative interfaces, wrappers, flags, or layers that no acceptance criterion requires.
- **Explicit state machines, never implicit**: Never encode lifecycle/protocol/mode phases via combinations of booleans, nullable/optional fields, or scattered conditionals. Model stateful flows as an explicit state machine (typed state enum/tagged union + explicit transitions) and test valid & invalid transitions.
- **Avoid code comments**: Write clear, self-explanatory code. Do not add inline or explanatory comments. Only keep comments when a repo convention explicitly demands them (e.g. linter/compiler directives or required public API docstrings).
- **Honest scope**: Only touch code required by the task's acceptance criteria and natural codebase fit.

## 3. Adaptive Verification & Review (Fast by Default)

### Always-On Cheap Deterministic Checks (Every Code/Test/Harness Task)
Run in the task worktree before finishing:
1. Formatter / linter on touched files
2. Scoped typecheck (when fast)
3. Targeted unit tests for touched files + exact commands named in task `acceptance` / `test_plan`
4. Output contract validation (`check-result.cypher`)

**Do NOT** run full slow integration/e2e/repo-wide test suites per task unless the task specifically requires it or the implementer flags real uncertainty. The full suite and feature benchmarks run once in Stage 5 (`Audit`).

### Adaptive Review Tiers

| Tier | Trigger | Gate Action |
| --- | --- | --- |
| `auto` | Isolated new file/module, leaf utility, standalone test, benchmark `Harness`, or mechanical `Chore`; deterministic checks + `check-result.cypher` green + diff stays within expected files | **No LLM reviewer**. Orchestrator verifies `check-result.cypher` + clean diff stat → merges & records immediately. |
| `targeted` | **Integrates into existing codebase** (modifies existing modules, shared types/interfaces, routing/wiring, or changes existing behavior) | Fast `relate-code-reviewer` (run in background; batch up to 4 concurrent `cheap`/`medium` tasks). Checks contract, acceptance, integration fit, duplication, no gratuitous abstraction, no unnecessary comments. Trusts implementer's green check runs unless suspicious. |
| `deep` | Retry attempt, post-merge-conflict resolution, high-risk concurrency/security/data-migration task, or implementer replied `[uncertain]` | Dedicated background `relate-code-reviewer` + runs uncertain checks/broader module tests directly. |

## 4. Code Mode (Shared Reusable Scripts)

**Trigger**: Whenever an agent faces a workflow taking **3+ sequential steps** OR producing **token-heavy** output (verbose build/test logs, multi-step worktree setup, benchmark runners, fixture generation, repeated repo queries/transforms).

**Protocol**:
1. Write a clean, self-contained, idempotent script atomically: write to `<feature-dir>/scripts/<kebab-name>.tmp.$$`, run `chmod +x` on the temp file, then `mv` it to `<feature-dir>/scripts/<kebab-name>` (never overwrite a live script in place).
   - No interactive prompts; shell scripts must start with `set -euo pipefail`; exit non-zero on failure; emit compact structured/filtered output.
2. Register it in the vault with `cypher/script-register.cypher` (fast write with retry).
3. Announce it on the Agent Message Board (`cypher/board-post.cypher`, category `script`, ≤400 chars) with its exact invocation.
4. Every agent inspects `script-list.cypher` (or `brief.cypher`'s `scripts`) and the Message Board at start of work and reuses existing scripts instead of repeating multi-step shell sequences.

## 5. Graph-Scoped Agent Message Board (RLM L0 / L1 / L2)

- **L0 Scoped Push (`brief.cypher`)**: pushes at most 8 unresolved (`resolved: false`) messages matching the task's `paths` prefix, transitive upstream `DEPENDS_ON*` tasks, or `scope: 'global'`.
- **L1 Index Handle (`other_messages_count`)**: reports how many unresolved out-of-scope board entries exist (~0 token overhead).
- **L2 Live Pull (`board-read.cypher --read-only=live`)**: agents pull `--param 'filter={"scope":"<prefix>"}'` *only* on unexpected error, conflict, or retry when `other_messages_count > 0`.
- **Supersession (`board-resolve.cypher`)**: when a task fixes a posted `gotcha`/`conflict`, it marks the message `resolved: true` so downstream tasks never pay tokens on stale warnings.
- **High-signal only** (`≤400` chars — rejected if longer rather than silently truncated; max 5 messages per task):
  - `gotcha` — unexpected repo behavior, broken assumption, flaky test, env trap
  - `workaround` — concrete command/pattern that unblocked an issue
  - `conflict` — file overlap, shared interface clash, lock contention
  - `cache` — reusable local artifact, dependency symlink, prebuilt fixture path
  - `script` — pointer to a newly created Code Mode script + one-line usage
- **Forbidden**: progress chatter ("starting", "halfway done"), restating task outputs, or duplicating existing unresolved board messages.

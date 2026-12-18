import assert from "node:assert"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import plugin from "./index.js"

const root = dirname(fileURLToPath(import.meta.url))

interface RegisteredSkill {
  id: string
  name: string
  description: string
  location?: string
  path: string
  content: string
}

interface RegisteredCommand {
  name: string
  description: string
  execute: (input: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>
}

interface PromptCall {
  sessionID: string
  delivery: string
  text: string
}

const skills: RegisteredSkill[] = []
const commands: RegisteredCommand[] = []
const prompted: PromptCall[] = []

type SetupCtx = Parameters<Plugin.Plugin["setup"]>[0]

const ctx = {
  skill: {
    transform: async (cb: (editor: { add: (s: RegisteredSkill) => void }) => void) => {
      cb({ add: (s) => skills.push(s) })
      return { dispose: async () => {} }
    },
  },
  command: {
    transform: async (cb: (editor: { add: (c: RegisteredCommand) => void }) => void) => {
      cb({ add: (c) => commands.push(c) })
      return { dispose: async () => {} }
    },
  },
  session: {
    prompt: async (input: PromptCall) => {
      prompted.push(input)
    },
  },
} as unknown as SetupCtx

await plugin.setup(ctx)

const UNTRANSLATED_REF = /\/relate-code:(relate-code|fleet|distill|status|resume|cleanup)\b/
const STAGE_FILES = [
  "00_triage.md",
  "01_design.md",
  "02_spec.md",
  "03_extract.md",
  "04_execute.md",
  "05_audit.md",
  "06_pr.md",
] as const

test("registers relate-code skills and commands", () => {
  assert.deepEqual(
    skills.map((s) => s.id),
    [
      "relate-code",
      "relate-code-fleet",
      "relate-code-distill",
      "relate-code-status",
      "relate-code-resume",
      "relate-code-cleanup",
    ],
  )
  assert.deepEqual(
    commands.map((c) => c.name),
    [
      "relate-code",
      "relate-code-fleet",
      "relate-code-distill",
      "relate-code-status",
      "relate-code-resume",
      "relate-code-cleanup",
    ],
  )
})

test("translates paths, command refs, and every cypher script reference for OpenCode", () => {
  for (const skill of skills) {
    assert.ok(skill.description.length > 20, `${skill.id}: description present`)
    assert.ok(!skill.content.startsWith("---"), `${skill.id}: frontmatter stripped`)
    assert.ok(!skill.content.includes("${CLAUDE_PLUGIN_ROOT}"), `${skill.id}: CLAUDE_PLUGIN_ROOT translated`)
    assert.ok(!UNTRANSLATED_REF.test(skill.content), `${skill.id}: no untranslated /relate-code: refs`)
    assert.ok(skill.content.includes("## OpenCode runtime notes"), `${skill.id}: runtime notes appended`)
    assert.equal(skill.location, skill.path, `${skill.id}: location matches path`)

    const cypherMentions = [...skill.content.matchAll(/([^\s`"']*cypher\/[a-z0-9-]+\.(?:cypher|txt))/g)]
    if (!["relate-code", "relate-code-distill"].includes(skill.id)) {
      assert.ok(cypherMentions.length > 0, `${skill.id}: references at least one cypher asset`)
    }
    for (const m of cypherMentions) {
      assert.ok(
        m[1].startsWith(join(root, "cypher")),
        `${skill.id}: unprefixed cypher path "${m[1]}"`,
      )
    }
  }
})

test("main skill is a thin ICM L1 router pointing to all 7 L2 stage contracts", () => {
  const main = skills.find((s) => s.id === "relate-code")
  assert.ok(main)
  const rawMain = readFileSync(join(root, "skills", "relate-code", "SKILL.md"), "utf8")
  assert.ok(rawMain.split("\n").length <= 60, "L1 router SKILL.md stays compact (<=60 lines)")
  assert.ok(main.content.includes("Do NOT load:"))
  assert.ok(main.content.includes("sessionID"))
  assert.ok(main.content.includes("--read-only=live"))
  for (const stage of STAGE_FILES) {
    const stagePath = join(root, "stages", stage)
    assert.ok(existsSync(stagePath), `stage file exists: ${stage}`)
    assert.ok(main.content.includes(stagePath), `L1 router references ${stagePath}`)
    const body = readFileSync(stagePath, "utf8")
    assert.ok(body.split("\n").length <= 95, `${stage} stays under 95 lines`)
    assert.ok(!body.includes("${CLAUDE_PLUGIN_ROOT}"), `${stage} stays harness-neutral (<plugin>)`)
    for (const heading of ["## Inputs", "Do NOT load:", "## Process", "## Outputs", "## Check"]) {
      assert.ok(body.includes(heading), `${stage} contains ${heading}`)
    }
  }
  for (const agent of [
    "relate-code-researcher",
    "relate-code-implementer",
    "relate-code-reviewer",
    "relate-code-auditor",
  ]) {
    const p = join(root, "agents", `${agent}.md`)
    assert.ok(main.content.includes(p), `references ${p}`)
    assert.ok(readFileSync(p, "utf8").includes("Do NOT load:"), `${agent}.md carries Do NOT load guardrail`)
  }
  const stage0Body = readFileSync(join(root, "stages", "00_triage.md"), "utf8")
  assert.ok(stage0Body.includes("fast-start"), "Stage 0 uses lean orch.py fast-start")
  assert.ok(stage0Body.includes("fast-finish"), "Stage 0 uses lean orch.py fast-finish")
  assert.ok(stage0Body.includes("critic.py"), "Stage 0 wires opt-in pre-edit design critic.py")
  assert.ok(stage0Body.includes("RELATE_CODE_CRITIC_MODEL"), "Stage 0 gates critic.py on RELATE_CODE_CRITIC_MODEL")
  assert.ok(stage0Body.includes("never copy critic rationale"), "Stage 0 forbids copying critic rationale into comments")
  assert.ok(stage0Body.includes("Forbid implicit state machines"), "Stage 0 forbids implicit state machines")
  assert.ok(!stage0Body.includes("fireworks-ai/"), "Stage 0 has no hardcoded Fireworks model")
  const criticBody = readFileSync(join(root, "scripts", "critic.py"), "utf8")
  assert.ok(!criticBody.includes("fireworks-ai/"), "critic.py has no hardcoded Fireworks model")
  assert.ok(criticBody.includes("implicit state machines"), "critic.py checks for implicit state machines")
  const orchBody = readFileSync(join(root, "scripts", "orch.py"), "utf8")
  assert.ok(!orchBody.includes('prefix = "oskar"'), "orch.py has no hardcoded personal branch prefix")

  const stage4Body = readFileSync(join(root, "stages", "04_execute.md"), "utf8")
  assert.ok(stage4Body.includes("mode:single-task"), "Stage 4 collapses 1-task review+audit into a single combined pass")
  assert.ok(stage4Body.includes("still dispatch `relate-code-implementer`"), "Stage 4 delegates 1-task work instead of root self-implementing")
  const stage6Body = readFileSync(join(root, "stages", "06_pr.md"), "utf8")
  assert.ok(stage6Body.includes("FLEET_REPORT:"), "Stage 6 emits structured FLEET_REPORT for fleet ingestion")
  const auditorBody = readFileSync(join(root, "agents", "relate-code-auditor.md"), "utf8")
  assert.ok(auditorBody.includes("mode:single-task"), "auditor supports mode:single-task combined pass")
  assert.ok(auditorBody.includes("Pre-existing unrelated flakes"), "auditor caps unrelated flake chasing")
  assert.ok(auditorBody.includes("poll it with `sleep`"), "auditor forbids sleep-polling builds/tests")
  assert.ok(auditorBody.includes("unoptimized base binary"), "auditor caps ad-hoc CLI/baseline perf runs")
  assert.ok(auditorBody.includes("Explicit state machines, never implicit"), "auditor enforces explicit tested state machines")
  const reviewerBody = readFileSync(join(root, "agents", "relate-code-reviewer.md"), "utf8")
  assert.ok(reviewerBody.includes("NEVER fail"), "reviewer enforces strict fail bar against unrequested scope/ceremony")
  assert.ok(reviewerBody.includes("Forbid implicit state machines"), "reviewer enforces explicit tested state machines")
  const implBody = readFileSync(join(root, "agents", "relate-code-implementer.md"), "utf8")
  assert.ok(implBody.includes("ZERO narrative code comments"), "implementer carries explicit zero-narrative-comment bar")
  assert.ok(implBody.includes("poll with `sleep`"), "implementer forbids sleep-polling builds/tests")
  assert.ok(implBody.includes("Forbid implicit state machines"), "implementer enforces explicit tested state machines")
})

test("resume, fleet, and distill skills wire stage contracts and helpers cleanly", () => {
  const resume = skills.find((s) => s.id === "relate-code-resume")
  assert.ok(resume)
  for (const stage of STAGE_FILES) {
    assert.ok(resume.content.includes(join(root, "stages", stage)), `resume routes directly to ${stage}`)
  }

  const fleet = skills.find((s) => s.id === "relate-code-fleet")
  assert.ok(fleet)
  assert.ok(fleet.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(fleet.content.includes(join(root, "cypher", "fleet-validate.cypher")))
  assert.ok(fleet.content.includes(join(root, "cypher", "fleet-status.cypher")))
  assert.ok(fleet.content.includes(join(root, "templates", "fleet-summary.md")))
  assert.ok(existsSync(join(root, "templates", "fleet-summary.md")), "fleet summary template file exists")
  assert.ok(fleet.content.includes("record-report"))
  assert.ok(fleet.content.includes("fleet.py\" summary"))
  assert.ok(fleet.content.includes("Stall Recovery"))
  assert.ok(fleet.content.includes("/relate-code-distill"))

  const distill = skills.find((s) => s.id === "relate-code-distill")
  assert.ok(distill)
  assert.ok(distill.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(distill.content.includes("distill-candidates"))
  assert.ok(distill.content.includes("Docs over outputs"))

  const cleanup = skills.find((s) => s.id === "relate-code-cleanup")
  assert.ok(cleanup)
  assert.ok(cleanup.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(cleanup.content.includes("promote-shared"))
  assert.ok(cleanup.content.includes("archive-feature"))
})

test("commands forward arguments to session.prompt", async () => {
  const main = commands.find((c) => c.name === "relate-code")
  assert.ok(main)
  await main.execute({ sessionID: "ses_1", prompt: { text: "add streaming parser" }, delivery: "steer" })
  assert.equal(prompted[0].sessionID, "ses_1")
  assert.ok(prompted[0].text.includes('"relate-code"'))
  assert.ok(prompted[0].text.includes("add streaming parser"))

  const status = commands.find((c) => c.name === "relate-code-status")
  assert.ok(status)
  await status.execute({ sessionID: "ses_1", prompt: { text: "" }, delivery: "queue" })
  assert.ok(prompted[1].text.includes('"relate-code-status"'))
  assert.ok(prompted[1].text.includes("no arguments"))
})

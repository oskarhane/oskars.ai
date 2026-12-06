import assert from "node:assert"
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
    if (skill.id !== "relate-code-distill") {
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

test("main skill references all bundled agent files and canonical schema path", () => {
  const main = skills.find((s) => s.id === "relate-code")
  assert.ok(main)
  for (const agent of [
    "relate-code-researcher",
    "relate-code-implementer",
    "relate-code-reviewer",
    "relate-code-auditor",
  ]) {
    const p = join(root, "agents", `${agent}.md`)
    assert.ok(main.content.includes(p), `references ${p}`)
  }
  assert.ok(main.content.includes(join(root, "cypher", "validate.cypher")))
  assert.ok(main.content.includes(join(root, "scripts", "orch.py")))
  assert.ok(main.content.includes("init-feature"))
  assert.ok(main.content.includes("save-tasks"))
  assert.ok(main.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(main.content.includes("sessionID"))
  assert.ok(main.content.includes("--read-only=live"))

  const fleet = skills.find((s) => s.id === "relate-code-fleet")
  assert.ok(fleet)
  assert.ok(fleet.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(fleet.content.includes(join(root, "cypher", "fleet-validate.cypher")))
  assert.ok(fleet.content.includes(join(root, "cypher", "fleet-status.cypher")))
  assert.ok(fleet.content.includes("Stall Recovery"))
  assert.ok(fleet.content.includes("/relate-code-distill"))

  const distill = skills.find((s) => s.id === "relate-code-distill")
  assert.ok(distill)
  assert.ok(distill.content.includes(join(root, "scripts", "fleet.py")))
  assert.ok(distill.content.includes("distill-candidates"))
})

test("resume skill delegates via translated skill reference rather than raw disk read", () => {
  const resume = skills.find((s) => s.id === "relate-code-resume")
  assert.ok(resume)
  assert.ok(resume.content.includes("`/relate-code`"))
  assert.ok(!resume.content.includes("Read `${CLAUDE_PLUGIN_ROOT}/skills/relate-code/SKILL.md`"))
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

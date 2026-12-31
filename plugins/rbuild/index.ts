import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"

const root = dirname(fileURLToPath(import.meta.url))

const SLUGS = ["rbuild", "rfleet", "distill", "status", "resume", "cleanup"] as const
type Slug = (typeof SLUGS)[number]
type SkillId = "rbuild" | "rfleet" | `rbuild-${Exclude<Slug, "rbuild" | "rfleet">}`

const skillId = (slug: Slug): SkillId =>
  slug === "rbuild" || slug === "rfleet" ? slug : `rbuild-${slug}`

const SLUG_REF_RE = new RegExp(`/rbuild:(${SLUGS.join("|")})\\b`, "g")

const USAGE_INPUT = {
  type: "object",
  properties: {
    sessionID: {
      type: "string",
      description: "OpenCode session ID — a completed subagent's ses_... handle or $OPENCODE_SESSION_ID for the current session",
    },
  },
  required: ["sessionID"],
  additionalProperties: false,
}

const USAGE_OUTPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    tokens_in: { type: "number" },
    tokens_out: { type: "number" },
    total_tokens: { type: "number" },
    cache_read: { type: "number" },
    cache_write: { type: "number" },
    cost: { type: "number" },
    model: { type: "string" },
  },
  required: ["sessionID", "tokens_in", "tokens_out", "total_tokens", "cache_read", "cache_write", "cost", "model"],
  additionalProperties: false,
}

const OPENCODE_NOTES = `

## OpenCode runtime notes

You are running under OpenCode, not Claude Code. Apply these mappings to the instructions above:

- Set \`harness_used\` to \`"opencode"\` in telemetry records.
- Subagent dispatches use the \`subagent\` tool (parallel calls in one message). Handle each completion as it arrives. On a warm \`retry\` of an implementer, pass the implementer's returned \`sessionID\` to \`subagent\` with only the failed-criteria delta prompt so it keeps its warm context; always spawn a fresh \`subagent\` (no \`sessionID\`) for \`fallback\`, reviewers, and auditors.
- Token telemetry: after each subagent completes, call the \`rbuild_usage\` tool with the subagent's \`sessionID\` (or \`$OPENCODE_SESSION_ID\` in fast track) and put its \`tokens_in\`/\`tokens_out\` (and \`cache_read\`/\`cache_write\`) into the verdict JSON / \`record-audit\` \`measured\` map / \`fast-finish --tokens-in <n> --tokens-out <n> [--cache-read <n>] [--cache-write <n>]\`; never invent counts, omit them when unmeasured (rendered n/a, never 0).
- \`rbuild-researcher\`, \`rbuild-implementer\`, \`rbuild-reviewer\`, and \`rbuild-auditor\` are not registered agents here. Dispatch the built-in \`general\` subagent instead, moving the closing \`Agent file: <path>.\` field to the front as \`Read <path> and follow it.\` so each path appears once:
  - \`rbuild-researcher\`: \`${join(root, "agents", "rbuild-researcher.md")}\`
  - \`rbuild-implementer\`: \`${join(root, "agents", "rbuild-implementer.md")}\`
  - \`rbuild-reviewer\`: \`${join(root, "agents", "rbuild-reviewer.md")}\`
  - \`rbuild-auditor\`: \`${join(root, "agents", "rbuild-auditor.md")}\`
  Never paste agent file contents, design prose, acceptance criteria, or file diffs into subagent prompts — send ONLY the exact 1-line dispatch handle; each subagent reads its agent file and vault brief directly.
- \`$ARGUMENTS\` refers to the arguments this skill was invoked with.
- Worktrees & vaults: always work in an isolated git worktree; follow the harness worktree convention if one is configured. Persistent \`vault/\` stores live under \`\${RBUILD_DATA_DIR:-\${XDG_DATA_HOME:-~/.local/share}/rbuild}/<repo>/features/<slug>/vault/\` (resolved via \`orch.py paths <slug>\`), while ephemeral \`scripts/\`, \`inbox/\`, and worktrees live under \`<git-common-dir>/rbuild/<slug>/\`.
- Stage 6 CI watching under OpenChamber: prefer native \`tools.openchamber({ action: "wait.start", parameters: { source: "pr", args: { url: "<pr_url>" } } })\` over a long-lived background \`gh pr checks --watch\` shell, which can exit prematurely before checks register or complete.
`

const frontmatter = (raw: string, path: string): { description: string; body: string } => {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error(`rbuild: missing YAML frontmatter in ${path}`)
  const description = match[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? ""
  if (!description) throw new Error(`rbuild: missing description in frontmatter of ${path}`)
  return { description, body: match[2] ?? "" }
}

const translate = (text: string): string =>
  text
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", root)
    .replace(SLUG_REF_RE, (_, s: Slug) => `/${skillId(s)}`)

interface LoadedSkill {
  readonly id: SkillId
  readonly description: string
  readonly path: string
  readonly content: string
}

const load = (slug: Slug): LoadedSkill => {
  const path = join(root, "skills", slug, "SKILL.md")
  const { description, body } = frontmatter(readFileSync(path, "utf8"), path)
  return {
    id: skillId(slug),
    description: translate(description),
    path,
    content: translate(body) + OPENCODE_NOTES,
  }
}

const plugin: Plugin.Plugin = {
  id: "rbuild",
  async setup(ctx) {
    const skills = SLUGS.map(load)

    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        const entry: Parameters<typeof editor.add>[0] & { location: string } = {
          id: skill.id,
          name: skill.id,
          description: skill.description,
          location: skill.path,
          path: skill.path,
          content: skill.content,
        }
        editor.add(entry)
      }
    })

    await ctx.command.transform((editor) => {
      for (const skill of skills) {
        editor.add({
          name: skill.id,
          description: skill.description,
          execute: async ({ sessionID, prompt, delivery }) => {
            const args = prompt.text.trim()
            await ctx.session.prompt({
              sessionID,
              delivery,
              text: [
                `The user invoked /${skill.id}${args ? ` with these arguments:` : ` with no arguments.`}`,
                ...(args ? ["", args, ""] : []),
                `Load the skill with id "${skill.id}" using the skill tool now, then follow its instructions with the above as its $ARGUMENTS.`,
              ].join("\n"),
            })
          },
        })
      }
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "rbuild_usage",
        description:
          "Measured token usage for one OpenCode session. rbuild orchestrators call it with a completed subagent's sessionID before recording TaskRun/Audit telemetry: tokens_in = input + cache read/write, tokens_out = output + reasoning, cache_read/cache_write reported as a breakdown of tokens_in.",
        input: USAGE_INPUT,
        output: USAGE_OUTPUT,
        options: { codemode: false },
        execute: async (input) => {
          const { sessionID } = input as { sessionID: string }
          let info
          try {
            info = await ctx.session.get({ sessionID })
          } catch {
            return { content: `unknown session ${sessionID} — no usage recorded` }
          }
          const t = info.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
          const tokensIn = t.input + t.cache.read + t.cache.write
          const tokensOut = t.output + t.reasoning
          if (tokensIn === 0 && tokensOut === 0) {
            return { content: `session ${sessionID} has no usage recorded — omit token fields` }
          }
          const model = info.model ? `${info.model.providerID}/${info.model.id}` : "unknown"
          const output = {
            sessionID,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            total_tokens: tokensIn + tokensOut,
            cache_read: t.cache.read,
            cache_write: t.cache.write,
            cost: info.cost,
            model,
          }
          return {
            output,
            content: `tokens_in=${tokensIn} tokens_out=${tokensOut} total_tokens=${tokensIn + tokensOut} cache_read=${t.cache.read} cache_write=${t.cache.write} cost=${info.cost} model=${model}`,
          }
        },
      })
    })
  },
}

export default plugin

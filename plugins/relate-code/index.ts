import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"

const root = dirname(fileURLToPath(import.meta.url))

const SLUGS = ["relate-code", "fleet", "distill", "status", "resume", "cleanup"] as const
type Slug = (typeof SLUGS)[number]
type SkillId = "relate-code" | `relate-code-${Exclude<Slug, "relate-code">}`

const skillId = (slug: Slug): SkillId =>
  slug === "relate-code" ? "relate-code" : `relate-code-${slug}`

const SLUG_REF_RE = new RegExp(`/relate-code:(${SLUGS.join("|")})\\b`, "g")

const OPENCODE_NOTES = `

## OpenCode runtime notes

You are running under OpenCode, not Claude Code. Apply these mappings to the instructions above:

- Set \`harness_used\` to \`"opencode"\` in telemetry records.
- Subagent dispatches use the \`subagent\` tool (parallel calls in one message). Handle each completion as it arrives. On a warm \`retry\` of an implementer, pass the implementer's returned \`sessionID\` to \`subagent\` with only the failed-criteria delta prompt so it keeps its warm context; always spawn a fresh \`subagent\` (no \`sessionID\`) for \`fallback\`, reviewers, and auditors.
- \`relate-code-researcher\`, \`relate-code-implementer\`, \`relate-code-reviewer\`, and \`relate-code-auditor\` are not registered agents here. Dispatch the built-in \`general\` subagent instead, moving the closing \`Agent file: <path>.\` field to the front as \`Read <path> and follow it.\` so each path appears once:
  - \`relate-code-researcher\`: \`${join(root, "agents", "relate-code-researcher.md")}\`
  - \`relate-code-implementer\`: \`${join(root, "agents", "relate-code-implementer.md")}\`
  - \`relate-code-reviewer\`: \`${join(root, "agents", "relate-code-reviewer.md")}\`
  - \`relate-code-auditor\`: \`${join(root, "agents", "relate-code-auditor.md")}\`
  Never paste agent file contents, design prose, acceptance criteria, or file diffs into subagent prompts — send ONLY the exact 1-line dispatch handle (<= 350 chars); each subagent reads its agent file and vault brief directly.
- \`$ARGUMENTS\` refers to the arguments this skill was invoked with.
- Worktrees: always work in an isolated git worktree; follow the harness worktree convention if one is configured, while keeping \`vault/\`, \`scripts/\`, and \`inbox/\` under \`<git-common-dir>/relate-code/<slug>/\`.
- Stage 6 CI watching under OpenChamber: prefer native \`tools.openchamber({ action: "wait.start", parameters: { source: "pr", args: { url: "<pr_url>" } } })\` over a long-lived background \`gh pr checks --watch\` shell, which can exit prematurely before checks register or complete.
`

const frontmatter = (raw: string, path: string): { description: string; body: string } => {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error(`relate-code: missing YAML frontmatter in ${path}`)
  const description = match[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? ""
  if (!description) throw new Error(`relate-code: missing description in frontmatter of ${path}`)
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
  id: "relate-code",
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
  },
}

export default plugin

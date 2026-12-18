import assert from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const hook = join(root, "scripts", "claude-usage-hook.py")

const runHook = (payload: string | Record<string, unknown>, env: Record<string, string> = {}) =>
  spawnSync("python3", [hook], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  })

const transcriptLine = (id: string, model: string, usage: Record<string, number>) =>
  JSON.stringify({ type: "assistant", message: { id, model, usage } })

test("claude usage hook sums the subagent transcript and emits additionalContext next to the Task result", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-"))
  try {
    const subagents = join(dir, "subagents")
    mkdirSync(subagents)
    writeFileSync(
      join(subagents, "agent-abc.jsonl"),
      [
        transcriptLine("m1", "claude-sonnet-5", { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }),
        transcriptLine("m1", "claude-sonnet-5", { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 }),
        transcriptLine("m2", "claude-sonnet-5", { input_tokens: 1, output_tokens: 2 }),
        transcriptLine("m3", "<synthetic>", { input_tokens: 99, output_tokens: 99 }),
        JSON.stringify({ type: "user", message: { id: "m4", usage: { input_tokens: 50 } } }),
        "not-json\n",
      ].join("\n") + "\n",
    )
    const res = runHook(
      {
        tool_name: "Task",
        transcript_path: join(dir, "parent.jsonl"),
        cwd: dir,
        tool_response: {
          status: "completed",
          agentId: "abc",
          resolvedModel: "claude-sonnet-5",
          totalDurationMs: 1234,
        },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    const out = JSON.parse(res.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string }
    }
    assert.deepEqual(Object.keys(out), ["hookSpecificOutput"])
    assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse")
    assert.equal(
      out.hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=111 tokens_out=7 cache_read=100 cache_write=0 duration_ms=1234 model=claude-sonnet-5",
      "dedupes message ids, skips synthetic and user lines, folds cache tokens into tokens_in and reports the cache breakdown",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("claude usage hook falls back to Task tool_response usage when no transcript is found", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-"))
  try {
    const res = runHook(
      {
        tool_name: "Task",
        transcript_path: join(dir, "parent.jsonl"),
        cwd: dir,
        tool_response: {
          agentId: "zzz",
          usage: { input_tokens: 3, cache_creation_input_tokens: 1, cache_read_input_tokens: 4, output_tokens: 5 },
        },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      JSON.parse(res.stdout).hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=8 tokens_out=5 cache_read=4 cache_write=1",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("claude usage hook stays silent for non-Task tools, unmeasured runs, and malformed stdin", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-"))
  try {
    const bash = runHook({ tool_name: "Bash", tool_input: {}, tool_response: {} })
    assert.equal(bash.status, 0)
    assert.equal(bash.stdout, "")

    const unmeasured = runHook({ tool_name: "Task", tool_response: { agentId: "nope" } }, { HOME: dir })
    assert.equal(unmeasured.status, 0)
    assert.equal(unmeasured.stdout, "", "no transcript and no usage → no additionalContext")

    const malformed = runHook("not-json")
    assert.equal(malformed.status, 0)
    assert.equal(malformed.stdout, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

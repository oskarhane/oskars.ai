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

test("claude usage hook prefers tool_response.usage over a present transcript (harness accounting wins)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-order-"))
  try {
    const subagents = join(dir, "subagents")
    mkdirSync(subagents)
    writeFileSync(
      join(subagents, "agent-ord.jsonl"),
      [transcriptLine("m1", "claude-sonnet-5", { input_tokens: 500, output_tokens: 50 })].join("\n") + "\n",
    )
    const res = runHook(
      {
        tool_name: "Task",
        transcript_path: join(dir, "parent.jsonl"),
        tool_response: {
          agentId: "ord",
          resolvedModel: "claude-sonnet-5",
          totalDurationMs: 2000,
          usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 },
        },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      JSON.parse(res.stdout).hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=14 tokens_out=4 cache_read=5 cache_write=6 duration_ms=2000 model=claude-sonnet-5",
      "the transcript would have summed 500 in / 50 out; the usage dict must win",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("claude usage hook falls back to usage when the transcript sums to zero instead of going silent", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-zero-"))
  try {
    const subagents = join(dir, "subagents")
    mkdirSync(subagents)
    writeFileSync(
      join(subagents, "agent-zero.jsonl"),
      [
        transcriptLine("m1", "<synthetic>", { input_tokens: 99, output_tokens: 99 }),
        JSON.stringify({ type: "user", message: { id: "m2", usage: { input_tokens: 50 } } }),
      ].join("\n") + "\n",
    )
    const res = runHook(
      {
        tool_name: "Task",
        transcript_path: join(dir, "parent.jsonl"),
        tool_response: { agentId: "zero", usage: { input_tokens: 7, output_tokens: 8 } },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      JSON.parse(res.stdout).hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=7 tokens_out=8 cache_read=0 cache_write=0",
      "a found-but-empty transcript must not suppress real measured counts",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("claude usage hook falls back to transcript when tool_response.usage is all zeros", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-zero-usage-"))
  try {
    const subagents = join(dir, "subagents")
    mkdirSync(subagents)
    writeFileSync(
      join(subagents, "agent-zusage.jsonl"),
      [transcriptLine("m1", "claude-sonnet-5", { input_tokens: 40, output_tokens: 10 })].join("\n") + "\n",
    )
    const res = runHook(
      {
        tool_name: "Task",
        transcript_path: join(dir, "parent.jsonl"),
        tool_response: {
          agentId: "zusage",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      JSON.parse(res.stdout).hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=40 tokens_out=10 cache_read=0 cache_write=0",
      "an all-zero usage dict counts as no result and falls back to the transcript",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("claude usage hook pins the real captured Claude Code PostToolUse/Task payload (anthropics/claude-code#88107)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-usage-real-"))
  try {
    const res = runHook(
      {
        session_id: "7fbc5681-2bd6-45aa-b217-a1cf80004ba1",
        transcript_path: "/nonexistent/parent.jsonl",
        cwd: dir,
        permission_mode: "default",
        hook_event_name: "PostToolUse",
        tool_name: "Task",
        tool_input: { description: "Investigate flaky test", prompt: "Find the flaky test" },
        tool_use_id: "toolu_01ABC123DEF456789",
        duration_ms: 12,
        tool_response: {
          status: "completed",
          agentId: "ab52f22445470d454",
          agentType: "general-purpose",
          resolvedModel: "claude-sonnet-5",
          totalDurationMs: 5035,
          totalTokens: 44927,
          totalToolUseCount: 1,
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 1766,
            cache_read_input_tokens: 43110,
            output_tokens: 62,
            output_tokens_details: { thinking_tokens: 0 },
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: "standard",
            cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 1766 },
            inference_geo: "not_available",
            speed: "standard",
          },
        },
      },
      { HOME: dir },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      JSON.parse(res.stdout).hookSpecificOutput.additionalContext,
      "rbuild subagent usage: tokens_in=44878 tokens_out=62 cache_read=43110 cache_write=1766 duration_ms=5035 model=claude-sonnet-5",
      "folds the real captured usage: input + cache creation + cache read, cache split reported separately",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

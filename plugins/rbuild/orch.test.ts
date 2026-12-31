import assert from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const cypherDir = join(root, "cypher")
const exampleCypher = join(root, "templates", "example.cypher")
const orchPath = join(root, "scripts", "orch.py")
const BODY_PROPS = readFileSync(join(cypherDir, "body-properties.txt"), "utf8").trim()

const hasRelate = (() => {
  const res = spawnSync("relate", ["--version"], { encoding: "utf8" })
  return res.status === 0
})()

interface QueryResult {
  status: number
  stdout: string
  stderr: string
  rows: Record<string, unknown>[]
}

const runRelate = (
  vault: string,
  opts: {
    args?: string[]
    params?: Record<string, unknown>
    fetchParams?: Record<string, string>
    stdin?: string
  } = {},
): QueryResult => {
  const cliArgs = ["query", "--database", vault, "--mode", "jsonl", ...(opts.args ?? [])]
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    cliArgs.push("--param", `${k}=${JSON.stringify(v)}`)
  }
  for (const [k, filePath] of Object.entries(opts.fetchParams ?? {})) {
    cliArgs.push("--fetch-params", `${k}=${filePath}`)
  }
  const res = spawnSync("relate", cliArgs, {
    input: opts.stdin,
    encoding: "utf8",
  })
  if (res.error) throw res.error
  if (res.signal) throw new Error(`relate killed by signal ${res.signal}`)
  const stdout = (res.stdout ?? "").trim()
  const rows =
    res.status === 0 && stdout
      ? stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  return { status: res.status ?? 1, stdout, stderr: res.stderr ?? "", rows }
}

const script = (name: string): string => readFileSync(join(cypherDir, name), "utf8")

const baseVerdict = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  slug: "csv-bench-harness",
  verdict: "pass",
  review_tier_used: "auto",
  failed_criteria: [],
  model_used: "air/gemini-4-neon",
  harness_used: "opencode",
  started_at: "2026-12-06T10:10:00Z",
  completed_at: "2026-12-06T10:11:00Z",
  duration_ms: 60000,
  tokens_in: 4200,
  tokens_out: 1100,
  cache_read: 3900,
  cache_write: 300,
  measured: { tokens_in: 4200, tokens_out: 1100, cache_read: 3900, cache_write: 300 },
  ...overrides,
})

test("orch.py manages worktrees, auto-gate scope checks, and atomic land-and-record rollback", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = mkdtempSync(join(tmpdir(), "rbuild-orch-"))
  const repo = join(base, "repo")
  const wt = join(base, "wt", "fast-csv-parser")
  const ft = join(wt, "tree")
  const vault = join(wt, "vault")
  const inbox = join(wt, "inbox")
  mkdirSync(repo, { recursive: true })
  mkdirSync(vault, { recursive: true })
  mkdirSync(inbox, { recursive: true })

  const git = (args: string[], cwd = repo) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" })
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
    return (r.stdout ?? "").trim()
  }

  try {
    git(["init", "-b", "main"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test"])
    writeFileSync(join(repo, "README.md"), "init\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])
    git(["worktree", "add", ft, "-b", "oskar/fast-csv-parser", "main"])

    const init = runRelate(vault, {
      args: ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS],
      stdin: script("schema.cypher"),
    })
    assert.equal(init.status, 0, init.stderr)
    const seed = runRelate(vault, { stdin: readFileSync(exampleCypher, "utf8") })
    assert.equal(seed.status, 0, seed.stderr)
    runRelate(vault, { stdin: script("dispatch.cypher") })

    const wtRes = spawnSync(
      "python3",
      [orchPath, "worktrees", wt, "oskar/fast-csv-parser", "csv-bench-harness"],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(wtRes.status, 0, wtRes.stderr)
    const created = JSON.parse(wtRes.stdout) as { slug: string; worktree: string; reused: boolean }[]
    assert.equal(created[0].slug, "csv-bench-harness")
    assert.equal(created[0].reused, false)

    const taskWt = created[0].worktree
    mkdirSync(join(taskWt, "bench"), { recursive: true })
    writeFileSync(join(taskWt, "bench", "csv-bench.mjs"), "console.log('{}')\n")
    writeFileSync(join(taskWt, "stray.txt"), "oops\n")
    git(["add", "."], taskWt)
    git(["commit", "-m", "bench + stray"], taskWt)

    const resultPath = join(inbox, "csv-bench-harness.json")
    writeFileSync(
      resultPath,
      JSON.stringify({ outputs: { bench_path: "bench/csv-bench.mjs", baseline_json: "{}" } }),
    )

    const gateFail = spawnSync(
      "python3",
      [orchPath, "auto-gate", vault, inbox, "oskar/fast-csv-parser", "csv-bench-harness", taskWt],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(gateFail.status, 0, gateFail.stderr)
    const g1 = JSON.parse(gateFail.stdout) as { ok: boolean; reasons: string[] }
    assert.equal(g1.ok, false)
    assert.ok(g1.reasons.some((r) => r.includes("out-of-scope change: stray.txt")))

    rmSync(join(taskWt, "stray.txt"))
    git(["add", "-A"], taskWt)
    git(["commit", "-m", "remove stray"], taskWt)

    const gatePass = spawnSync(
      "python3",
      [orchPath, "auto-gate", vault, inbox, "oskar/fast-csv-parser", "csv-bench-harness", taskWt],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(gatePass.status, 0, gatePass.stderr)
    assert.equal(JSON.parse(gatePass.stdout).ok, true)

    writeFileSync(resultPath, JSON.stringify({ outputs: { bench_path: "bench/csv-bench.mjs" } }))
    const verdictPath = join(inbox, "csv-bench-harness.verdict.json")
    writeFileSync(verdictPath, JSON.stringify(baseVerdict({ next_status: "pending" })))
    const headBefore = git(["rev-parse", "HEAD"], ft)

    const rollbackRes = spawnSync(
      "python3",
      [orchPath, "land-and-record", vault, inbox, ft, wt, "oskar/fast-csv-parser", "csv-bench-harness", verdictPath, "--worktree", taskWt],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr)
    const rb = JSON.parse(rollbackRes.stdout) as { completed: boolean; rolled_back: boolean; status: string }
    assert.equal(rb.completed, false)
    assert.equal(rb.rolled_back, true, "merge rolled back when record downgraded pass for missing output")
    assert.equal(rb.status, "pending")
    assert.equal(git(["rev-parse", "HEAD"], ft), headBefore, "FT HEAD restored atomically")
    assert.ok(existsSync(taskWt), "task worktree kept for retry")

    runRelate(vault, { stdin: script("dispatch.cypher") })
    writeFileSync(
      resultPath,
      JSON.stringify({ outputs: { bench_path: "bench/csv-bench.mjs", baseline_json: "{}" } }),
    )
    writeFileSync(verdictPath, JSON.stringify(baseVerdict()))

    const landRes = spawnSync(
      "python3",
      [orchPath, "land-and-record", vault, inbox, ft, wt, "oskar/fast-csv-parser", "csv-bench-harness", verdictPath, "--worktree", taskWt],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(landRes.status, 0, landRes.stderr)
    const landed = JSON.parse(landRes.stdout) as { completed: boolean; merged: boolean; rolled_back: boolean }
    assert.equal(landed.completed, true)
    assert.equal(landed.merged, true)
    assert.equal(landed.rolled_back, false)
    assert.ok(!existsSync(taskWt), "merged task worktree cleaned up")
    assert.ok(!existsSync(resultPath), "inbox cleaned up after record")
    assert.ok(existsSync(join(ft, "bench", "csv-bench.mjs")), "committed file landed in FT")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("orch.py JSON stage writers (init-feature -> save-design -> save-spec -> save-tasks -> post-msg/resolve-msg) build a valid vault with zero hand-written Cypher", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = mkdtempSync(join(tmpdir(), "rbuild-stages-"))
  const vault = join(base, "vault")

  const runOrch = (args: string[]) => {
    const r = spawnSync("python3", [orchPath, ...args], { encoding: "utf8" })
    assert.equal(r.status, 0, `orch.py ${args[0]} failed: ${r.stderr}`)
    return JSON.parse(r.stdout.trim())
  }

  try {
    const s0 = join(base, "stage0.json")
    writeFileSync(
      s0,
      JSON.stringify({
        name: "json-driven-feature",
        branch: "oskar/json-driven-feature",
        base_branch: "main",
        track: "standard",
        external_id: "linear:ENG-555",
        input: { kind: "linear", source_ref: "ENG-555", raw_text: "Text with; semicolons & 'quotes'" },
      }),
    )
    const r0 = runOrch(["init-feature", vault, s0])
    assert.equal(r0.slug, "json-driven-feature")

    const des = join(base, "design.json")
    writeFileSync(
      des,
      JSON.stringify({
        destination: "Zero raw Cypher needed in stages 0-3.",
        priorities: ["correctness", "speed"],
        architecture: "A".repeat(400) + "; with semicolons; and 'quotes'",
        decisions: [
          {
            title: "Use JSON stage writers",
            choice: "Parameterize via orch.py",
            rationale: "Avoids Cypher escaping and splitting bugs.",
            alternatives_ruled_out: ["hand-written multi-statement Cypher"],
            decided_by: "agent",
          },
        ],
      }),
    )
    const r1 = runOrch(["save-design", vault, des])
    assert.equal(r1.design, "design-1")
    assert.equal(r1.decisions_added, 1)
    assert.ok(existsSync(join(vault, "Design", "design-1.md")), "400-char architecture still writes Design/design-1.md")

    const sp = join(base, "spec.json")
    writeFileSync(
      sp,
      JSON.stringify({
        title: "JSON stage writers spec",
        in_scope: ["init-feature", "save-design", "save-spec", "save-tasks"],
        out_of_scope: [],
        acceptance: [{ text: "All tests green", verification_method: "npm test" }],
      }),
    )
    const r2 = runOrch(["save-spec", vault, sp])
    assert.equal(r2.acceptance_added, 1)

    const tasks = join(base, "tasks.json")
    writeFileSync(
      tasks,
      JSON.stringify({
        tasks: [
          {
            name: "step-one",
            title: "First step",
            type: "code",
            acceptance: ["passes unit tests"],
            test_plan: "run unit tests",
            model_hint: "cheap",
            review_tier: "auto",
            paths: ["src/a.ts"],
            outputs: [{ key: "artifact", shape: "<path>" }],
            satisfies: ["a-1"],
            governed_by: ["d-1"],
          },
          {
            name: "step-two",
            title: "Second step consuming first",
            type: "test",
            acceptance: ["integration passes"],
            test_plan: "run integration",
            model_hint: "medium",
            review_tier: "targeted",
            paths: ["src/b.ts"],
            inputs: [{ key: "artifact", shape: "<path>", from_task: "step-one", from_key: "artifact" }],
            outputs: [{ key: "ok", shape: "<bool>" }],
            satisfies: ["a-1"],
          },
        ],
      }),
    )
    const r3 = runOrch(["save-tasks", vault, tasks])
    assert.equal(r3.created, 2)
    assert.deepEqual(r3.violations, [], "auto-wired DEPENDS_ON/FROM passes validate.cypher cleanly")

    const posted = runOrch(["post-msg", "--durable", vault, "gotcha", "src/a.ts", "step-one", "Watch out; semicolons & quotes work!"])
    assert.equal(posted.id, "m-step-one-1")
    assert.equal(posted.durable, true)
    const ephemeral = runOrch(["post-msg", vault, "cache", "global", "step-one", "ADR-0799 minted for this ticket"])
    assert.equal(ephemeral.durable, false)
    const tooLong = spawnSync("python3", [orchPath, "post-msg", vault, "gotcha", "src/a.ts", "step-one", "x".repeat(401)], {
      encoding: "utf8",
    })
    assert.notEqual(tooLong.status, 0, "orch.py post-msg rejects >400 chars instead of silently truncating")
    const resolved = runOrch(["resolve-msg", vault, posted.id, "step-two"])
    assert.equal(resolved.resolved, true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("orch.py save-fast collapses stages 1-3, rejects verify-gates, oversized JSONs, and orphan chores", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = mkdtempSync(join(tmpdir(), "rbuild-fast-"))
  const vault = join(base, "vault")

  const runOrch = (args: string[]) => spawnSync("python3", [orchPath, ...args], { encoding: "utf8" })

  try {
    const s0 = join(base, "stage0.json")
    writeFileSync(
      s0,
      JSON.stringify({
        name: "reduce-append-fast",
        branch: "oskar/reduce-append-fast",
        base_branch: "main",
        track: "fast",
        input: { kind: "prompt", source_ref: "inline", raw_text: "Append in place for reduce()" },
      }),
    )
    assert.equal(runOrch(["init-feature", vault, s0]).status, 0)

    const verifyJson = join(base, "fast-verify.json")
    writeFileSync(
      verifyJson,
      JSON.stringify({
        destination: "In-place append in reduce().",
        priorities: ["performance", "correctness"],
        acceptance: [{ text: "quantifier tests pass", verification_method: "cargo test -p relate-executor" }],
        tasks: [
          {
            name: "verify-gates",
            title: "Run all gates",
            type: "verify",
            acceptance: ["cargo test passes"],
            test_plan: "cargo test",
            outputs: [{ key: "ok", shape: "<bool>" }],
            satisfies: ["a-1"],
          },
        ],
      }),
    )
    const verifyRes = runOrch(["save-fast", vault, verifyJson])
    assert.notEqual(verifyRes.status, 0, "redundant verify task rejected")
    assert.ok(verifyRes.stderr.includes("redundant verify task"))

    const bigJson = join(base, "fast-big.json")
    writeFileSync(bigJson, JSON.stringify({ destination: "x".repeat(5200), tasks: [{ name: "a" }] }))
    const bigRes = runOrch(["save-fast", vault, bigJson])
    assert.notEqual(bigRes.status, 0, "oversized fast.json rejected")
    assert.ok(bigRes.stderr.includes("max 5000"))

    const fastJson = join(base, "fast.json")
    writeFileSync(
      fastJson,
      JSON.stringify({
        destination: "Append in place for reduce() list accumulators.",
        priorities: ["performance", "correctness"],
        architecture: "Mutate owned accumulator Vec in place in quantifier.rs.",
        acceptance: [{ text: "quantifier unit tests pass", verification_method: "cargo test -p relate-executor quantifier" }],
        tasks: [
          {
            name: "reduce-append-in-place",
            title: "Implement in-place append in reduce() with unit tests",
            type: "code",
            acceptance: ["cargo test -p relate-executor quantifier exits 0"],
            test_plan: "Run quantifier unit tests.",
            model_hint: "medium",
            review_tier: "targeted",
            paths: ["relate/relate-executor/src/eval/quantifier.rs"],
            outputs: [{ key: "changed_files", shape: "<list of paths>" }],
            satisfies: ["a-1"],
          },
        ],
      }),
    )
    const okRes = runOrch(["save-fast", vault, fastJson])
    assert.equal(okRes.status, 0, okRes.stderr)
    const out = JSON.parse(okRes.stdout.trim())
    assert.equal(out.created, 1)
    assert.deepEqual(out.violations, [])

    const choreErr = runRelate(vault, {
      stdin: `CREATE (c:Task {
        name: 'standalone-changelog', title: 'Add changelog fragment', type: 'chore',
        status: 'pending', acceptance: ['.changes file added'], test_plan: 'check file',
        model_hint: 'cheap', review_tier: 'auto', failure_policy: 'retry', origin: 'planned'
      })
      CREATE (c)-[:OUTPUT]->(:Field {name: 'standalone-changelog.out.file', key: 'file', shape: '<path>'});`,
    })
    assert.equal(choreErr.status, 0, choreErr.stderr)
    const val = runRelate(vault, { args: ["--read-only=live"], stdin: script("validate.cypher") })
    assert.ok(
      val.rows.some((r) => r.check === "orphan-chore"),
      `expected orphan-chore violation in ${JSON.stringify(val.rows)}`,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("orch.py fast-start and fast-finish manage isolated worktree, prefix detection, _shared bootstrap, and schema-valid Audit", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rbuild-fast2-")))
  const repo = join(base, "repo")
  const dataDir = join(base, "rbuild-data")
  const env = { ...process.env, RBUILD_DATA_DIR: dataDir }
  mkdirSync(repo, { recursive: true })

  const git = (args: string[], cwd = repo) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" })
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
    return r.stdout.trim()
  }

  try {
    git(["init", "-b", "main"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test"])
    git(["remote", "add", "origin", "git@github.com:OskarHane/Demo-Repo.git"])
    writeFileSync(join(repo, "README.md"), "# demo\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])

    const pathsRes = spawnSync("python3", [orchPath, "paths"], { cwd: repo, env, encoding: "utf8" })
    assert.equal(pathsRes.status, 0, pathsRes.stderr)
    const repoPaths = JSON.parse(pathsRes.stdout.trim()) as { repo_key: string; shared: string }
    assert.equal(repoPaths.repo_key, "github.com/oskarhane/demo-repo")
    mkdirSync(repoPaths.shared, { recursive: true })
    writeFileSync(
      join(repoPaths.shared, "notes.jsonl"),
      JSON.stringify({ category: "gotcha", scope: "global", text: "Run unit tests with --lib" }) + "\n",
    )

    const start1 = spawnSync(
      "python3",
      [orchPath, "fast-start", "lean-fix", "--external-id", "gh:42", "--input", "Fix reduce append"],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(start1.status, 0, start1.stderr)
    const s1 = JSON.parse(start1.stdout.trim()) as {
      slug: string
      gc: string
      repo_key: string
      data_dir: string
      wt: string
      ft: string
      vault: string
      scripts: string
      inbox: string
      branch: string
      base: string
      shared_notes: Array<{ text: string }>
    }
    assert.equal(s1.slug, "lean-fix")
    assert.equal(s1.repo_key, "github.com/oskarhane/demo-repo")
    assert.equal(s1.branch, "feat/lean-fix", "falls back to feat prefix when no prefixed branches exist")
    assert.equal(s1.base, "main")
    assert.ok(existsSync(s1.ft), "isolated worktree created")
    assert.ok(s1.vault.startsWith(dataDir), "vault stored in persistent XDG data dir, not inside worktree")
    assert.ok(!s1.vault.startsWith(s1.wt), "vault decoupled from ephemeral WT dir")
    assert.ok(s1.scripts.startsWith(s1.wt), "scripts stay in ephemeral WT dir")
    assert.ok(s1.inbox.startsWith(s1.wt), "inbox stays in ephemeral WT dir")
    assert.ok(existsSync(join(s1.vault, "Feature", "lean-fix.md")), "Markdown vault initialized")
    assert.ok(existsSync(join(s1.vault, "Input", "i-1.md")), "optional Input captured")
    assert.equal(s1.shared_notes.length, 1)
    assert.equal(s1.shared_notes[0].text, "Run unit tests with --lib")

    const taskWtRes = spawnSync("python3", [orchPath, "worktrees", s1.wt, s1.branch, "task-one"], {
      cwd: repo,
      env,
      encoding: "utf8",
    })
    assert.equal(taskWtRes.status, 0, `task worktree must not collide with fallback feature branch ref: ${taskWtRes.stderr}`)
    const taskWts = JSON.parse(taskWtRes.stdout.trim()) as Array<{ slug: string; branch: string; worktree: string }>
    assert.equal(taskWts[0].branch, "rbuild/lean-fix/task-one")
    assert.ok(existsSync(taskWts[0].worktree), "task worktree created cleanly alongside feat/<slug>")

    const badPrefix = spawnSync("python3", [orchPath, "fast-start", "reserved-pref", "--prefix", "rbuild"], {
      cwd: repo,
      env,
      encoding: "utf8",
    })
    assert.notEqual(badPrefix.status, 0, "rejects reserved rbuild prefix to prevent ref collision")

    const startAgain = spawnSync("python3", [orchPath, "fast-start", "lean-fix"], { cwd: repo, env, encoding: "utf8" })
    assert.equal(startAgain.status, 0, startAgain.stderr)
    assert.equal(JSON.parse(startAgain.stdout.trim()).ft, s1.ft, "idempotent reuse of existing worktree")

    const badFinish = spawnSync("python3", [orchPath, "fast-finish", s1.vault, "maybe", "100", "bad"], {
      cwd: repo,
      env,
      encoding: "utf8",
    })
    assert.notEqual(badFinish.status, 0, "rejects invalid verdict")

    const fin = spawnSync(
      "python3",
      [orchPath, "fast-finish", s1.vault, "pass", "12345", "Verified", "scoped", "tests", "--model", "test-model", "--harness", "opencode"],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(fin.status, 0, fin.stderr)
    const fOut = JSON.parse(fin.stdout.trim()) as { audit: string; verdict: string; stage: string }
    assert.deepEqual(fOut, { audit: "audit-1", verdict: "pass", stage: "pr" })

    const val = runRelate(s1.vault, { args: ["--read-only=live"], stdin: script("validate.cypher") })
    assert.deepEqual(val.rows, [], `expected clean validation after fast-finish, got ${JSON.stringify(val.rows)}`)

    const tel = runRelate(s1.vault, { args: ["--read-only=live"], stdin: script("telemetry.cypher") })
    assert.equal(tel.rows.length, 1)
    assert.equal(tel.rows[0].kind, "audit")
    assert.equal(tel.rows[0].model_used, "test-model")
    assert.equal(tel.rows[0].harness_used, "opencode")
    assert.equal(tel.rows[0].duration_ms, 12345)
    assert.ok(tel.rows[0].tokens_in == null, "unmeasured fast-finish audit leaves tokens_in null")

    const sumMdRes = spawnSync("python3", [orchPath, "summary", s1.vault, "--worktree", s1.ft], {
      cwd: repo,
      env,
      encoding: "utf8",
    })
    assert.equal(sumMdRes.status, 0, sumMdRes.stderr)
    assert.ok(sumMdRes.stdout.includes("# rbuild Summary: lean-fix"))
    assert.ok(!sumMdRes.stdout.includes("{{"))
    assert.ok(sumMdRes.stdout.includes("n/a (unmeasured)"), "summary renders n/a instead of 0 when no run measured tokens")
    const jsonBlock = sumMdRes.stdout.match(/```json rbuild-summary\n([\s\S]*?)\n```/)
    assert.ok(jsonBlock, "rbuild summary includes fenced json rbuild-summary block for log parsers")
    const parsedSummary = JSON.parse(jsonBlock[1]) as {
      schema: string
      slug: string
      duration_ms: number
      tokens_in: number | null
      tokens_out: number | null
      total_tokens: number | null
      cache_read: number | null
      cache_write: number | null
      models_used: string[]
      audits_count: number
    }
    assert.equal(parsedSummary.schema, "rbuild.summary.v1")
    assert.equal(parsedSummary.slug, "lean-fix")
    assert.equal(parsedSummary.duration_ms, 12345)
    assert.ok(parsedSummary.tokens_in == null, "summary JSON keeps unmeasured tokens_in null")
    assert.ok(parsedSummary.tokens_out == null, "summary JSON keeps unmeasured tokens_out null")
    assert.ok(parsedSummary.total_tokens == null, "summary JSON keeps unmeasured total_tokens null")
    assert.ok(parsedSummary.cache_read == null, "summary JSON keeps unmeasured cache_read null")
    assert.ok(parsedSummary.cache_write == null, "summary JSON keeps unmeasured cache_write null")
    assert.deepEqual(parsedSummary.models_used, ["test-model"])
    assert.equal(parsedSummary.audits_count, 1)

    git(["branch", "dev/one"])
    git(["branch", "dev/two"])
    const startDom = spawnSync("python3", [orchPath, "fast-start", "dom-prefix"], { cwd: repo, env, encoding: "utf8" })
    assert.equal(startDom.status, 0, startDom.stderr)
    assert.equal(JSON.parse(startDom.stdout.trim()).branch, "dev/dom-prefix", "picks dominant git branch prefix")

    const startExplicit = spawnSync("python3", [orchPath, "fast-start", "custom-pref", "--prefix", "team"], {
      cwd: repo,
      env,
      encoding: "utf8",
    })
    assert.equal(startExplicit.status, 0, startExplicit.stderr)
    assert.equal(JSON.parse(startExplicit.stdout.trim()).branch, "team/custom-pref", "honors explicit --prefix")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("orch.py fast-finish records measured tokens and cache, rendered exactly by summary", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = mkdtempSync(join(tmpdir(), "rbuild-fastokens-"))
  const repo = join(base, "repo")
  const env = { ...process.env, RBUILD_DATA_DIR: join(base, "rbuild-data") }
  mkdirSync(repo, { recursive: true })

  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" })
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
    return r.stdout.trim()
  }

  try {
    git(["init", "-b", "main"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test"])
    writeFileSync(join(repo, "README.md"), "# demo\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])

    const start = spawnSync("python3", [orchPath, "fast-start", "token-measure"], { cwd: repo, env, encoding: "utf8" })
    assert.equal(start.status, 0, start.stderr)
    const vault = (JSON.parse(start.stdout.trim()) as { vault: string }).vault

    const fin = spawnSync(
      "python3",
      [
        orchPath,
        "fast-finish",
        vault,
        "pass",
        "999",
        "Scoped",
        "--model",
        "m",
        "--harness",
        "opencode",
        "--tokens-in",
        "500",
        "--tokens-out",
        "60",
        "--cache-read",
        "480",
        "--cache-write",
        "20",
      ],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(fin.status, 0, fin.stderr)

    const sumJson = spawnSync("python3", [orchPath, "summary", vault, "--json"], { cwd: repo, env, encoding: "utf8" })
    assert.equal(sumJson.status, 0, sumJson.stderr)
    const parsed = JSON.parse(sumJson.stdout.trim()) as {
      tokens_in: number
      tokens_out: number
      total_tokens: number
      cache_read: number
      cache_write: number
    }
    assert.deepEqual(
      [parsed.tokens_in, parsed.tokens_out, parsed.total_tokens, parsed.cache_read, parsed.cache_write],
      [500, 60, 560, 480, 20],
    )

    const sumMd = spawnSync("python3", [orchPath, "summary", vault], { cwd: repo, env, encoding: "utf8" })
    assert.equal(sumMd.status, 0, sumMd.stderr)
    assert.ok(sumMd.stdout.includes("560 (500 in / 60 out)"), "measured tokens render exactly")
    assert.ok(sumMd.stdout.includes("500 (480 read / 20 write)"), "measured cache breakdown renders exactly")
    assert.ok(!sumMd.stdout.includes("{{"), "no unresolved template placeholders left")

    const neg = spawnSync(
      "python3",
      [orchPath, "fast-finish", vault, "pass", "-10", "Clamped", "--tokens-in", "-5", "--tokens-out", "-3"],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(neg.status, 0, neg.stderr)
    const sumAfter = JSON.parse(
      spawnSync("python3", [orchPath, "summary", vault, "--json"], { cwd: repo, env, encoding: "utf8" }).stdout.trim(),
    ) as { tokens_in: number; tokens_out: number }
    assert.deepEqual([sumAfter.tokens_in, sumAfter.tokens_out], [500, 60], "negative fast-finish flags clamp to 0")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("orch.py paths resolves XDG vaults by normalized remote across clones, local fallback, legacy fallback, and survives worktree deletion", { skip: !hasRelate }, () => {
  const orchPath = join(root, "scripts", "orch.py")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rbuild-xdg-")))
  const cloneA = join(base, "clone-a")
  const cloneB = join(base, "clone-b")
  const localOnly = join(base, "local-only")
  const xdgHome = join(base, "xdg-share")
  mkdirSync(cloneA, { recursive: true })
  mkdirSync(cloneB, { recursive: true })
  mkdirSync(localOnly, { recursive: true })

  const envXdg: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: xdgHome }
  delete envXdg.RBUILD_DATA_DIR

  const initRepo = (dir: string, remoteUrl?: string) => {
    const git = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
      return r.stdout.trim()
    }
    git(["init", "-b", "main"])
    git(["config", "user.email", "test@example.com"])
    git(["config", "user.name", "Test"])
    if (remoteUrl) git(["remote", "add", "origin", remoteUrl])
    writeFileSync(join(dir, "README.md"), "# demo\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])
  }

  try {
    initRepo(cloneA, "git@github.com:OskarHane/Oskars.AI.git")
    initRepo(cloneB, "https://github.com/oskarhane/oskars.ai.git")
    initRepo(localOnly)

    const startA = spawnSync("python3", [orchPath, "fast-start", "persist-me"], { cwd: cloneA, env: envXdg, encoding: "utf8" })
    assert.equal(startA.status, 0, startA.stderr)
    const aOut = JSON.parse(startA.stdout.trim()) as { vault: string; wt: string; ft: string; repo_key: string }
    assert.equal(aOut.repo_key, "github.com/oskarhane/oskars.ai")
    assert.equal(aOut.vault, join(xdgHome, "rbuild", "github.com", "oskarhane", "oskars.ai", "features", "persist-me", "vault"))

    // Simulate cleanup removing the worktree and even deleting cloneA entirely
    spawnSync("git", ["worktree", "remove", "--force", aOut.ft], { cwd: cloneA, encoding: "utf8" })
    rmSync(aOut.wt, { recursive: true, force: true })
    assert.ok(!existsSync(aOut.wt), "ephemeral WT deleted")
    assert.ok(existsSync(aOut.vault), "persistent XDG vault survives worktree cleanup")

    // Second clone with HTTPS remote resolves the exact same persistent vault
    const pathsB = JSON.parse(
      spawnSync("python3", [orchPath, "paths", "persist-me"], { cwd: cloneB, env: envXdg, encoding: "utf8" }).stdout.trim(),
    ) as { repo_key: string; vault: string; vault_exists: boolean; wt_exists: boolean }
    assert.equal(pathsB.repo_key, "github.com/oskarhane/oskars.ai")
    assert.equal(pathsB.vault, aOut.vault)
    assert.equal(pathsB.vault_exists, true)
    assert.equal(pathsB.wt_exists, false)

    // Summary still works cleanly when worktree no longer exists
    const sumAfterCleanup = spawnSync("python3", [orchPath, "summary", aOut.vault, "--json"], {
      cwd: cloneB,
      env: envXdg,
      encoding: "utf8",
    })
    assert.equal(sumAfterCleanup.status, 0, sumAfterCleanup.stderr)
    const sumObj = JSON.parse(sumAfterCleanup.stdout.trim()) as { slug: string; worktree: string }
    assert.equal(sumObj.slug, "persist-me")
    assert.equal(sumObj.worktree, "none")

    // Local repo without remote gets deterministic _local/<dir>-<hash8> key
    const localPaths = JSON.parse(
      spawnSync("python3", [orchPath, "paths"], { cwd: localOnly, env: envXdg, encoding: "utf8" }).stdout.trim(),
    ) as { repo_key: string; gc: string }
    assert.match(localPaths.repo_key, /^_local\/local-only-[0-9a-f]{8}$/)

    // Legacy in-repo vault under <gc>/rbuild/<slug>/vault is still discovered and resolved
    const legacyVault = join(localPaths.gc, "rbuild", "old-legacy", "vault")
    mkdirSync(legacyVault, { recursive: true })
    const legacyRes = JSON.parse(
      spawnSync("python3", [orchPath, "paths", "old-legacy"], { cwd: localOnly, env: envXdg, encoding: "utf8" }).stdout.trim(),
    ) as { vault: string; vault_exists: boolean }
    assert.equal(legacyRes.vault, legacyVault)
    assert.equal(legacyRes.vault_exists, true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})


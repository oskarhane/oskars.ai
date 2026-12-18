import assert from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const cypherDir = join(root, "cypher")
const exampleCypher = join(root, "templates", "example.cypher")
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

const withSeededVault = (fn: (ctx: { vault: string; inbox: string }) => void): void => {
  const base = mkdtempSync(join(tmpdir(), "rbuild-test-"))
  const vault = join(base, "vault")
  const inbox = join(base, "inbox")
  mkdirSync(vault, { recursive: true })
  mkdirSync(inbox, { recursive: true })
  try {
    const init = runRelate(vault, {
      args: ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS],
      stdin: script("schema.cypher"),
    })
    assert.equal(init.status, 0, `schema init failed: ${init.stderr}`)
    const seed = runRelate(vault, { stdin: readFileSync(exampleCypher, "utf8") })
    assert.equal(seed.status, 0, `seed failed: ${seed.stderr}`)
    fn({ vault, inbox })
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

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
  ...overrides,
})

test("markdown vault initializes cleanly, uses short name-keyed filenames, and validates the worked example", { skip: !hasRelate }, () => {
  withSeededVault(({ vault }) => {
    assert.ok(existsSync(join(vault, "index.md")), "markdown snapshot created")
    assert.ok(existsSync(join(vault, "Feature", "fast-csv-parser.md")), "Feature filename uses name, not base_branch")
    assert.ok(existsSync(join(vault, "Design", "design-1.md")), "Design filename uses name, not architecture prose")
    assert.ok(existsSync(join(vault, "Input", "i-1.md")), "Input filename uses name, not captured_at")
    assert.ok(existsSync(join(vault, "FeatureSpec", "spec-1.md")), "FeatureSpec filename uses name")
    assert.ok(existsSync(join(vault, "Decision", "d-1.md")), "Decision filename uses name")
    assert.ok(existsSync(join(vault, "Acceptance", "a-1.md")), "Acceptance filename uses name")
    assert.ok(existsSync(join(vault, "Task", "streaming-csv-scanner.md")), "Task filename uses name")
    assert.ok(
      existsSync(join(vault, "Field", "streaming-csv-scanner.in.bench_path.md")),
      "Field filename uses name",
    )

    const val = runRelate(vault, { args: ["--read-only=live"], stdin: script("validate.cypher") })
    assert.equal(val.status, 0, val.stderr)
    assert.deepEqual(val.rows, [])

    const feat = runRelate(vault, { args: ["--read-only=live"], stdin: script("feature.cypher") })
    assert.equal(feat.status, 0, feat.stderr)
    assert.equal(feat.rows.length, 1)
    assert.equal(feat.rows[0].slug, "fast-csv-parser")
    assert.equal(feat.rows[0].base_branch, "main")
    assert.deepEqual((feat.rows[0].design as Record<string, unknown>).priorities, [
      "memory",
      "performance",
      "correctness",
    ])
  })
})

test("dispatch, check-result, record, brief, and injective Symbol.id work end-to-end", { skip: !hasRelate }, () => {
  withSeededVault(({ vault, inbox }) => {
    const d1 = runRelate(vault, { stdin: script("dispatch.cypher") })
    assert.equal(d1.status, 0, d1.stderr)
    assert.deepEqual(d1.rows, [
      {
        slug: "csv-bench-harness",
        type: "harness",
        model_hint: "cheap",
        review_tier: "auto",
        failure_policy: "retry",
      },
    ])

    const resultPath = join(inbox, "csv-bench-harness.json")
    writeFileSync(
      resultPath,
      JSON.stringify({
        checks_run: ["node bench/csv-bench.mjs --rows 10000"],
        outputs: {
          bench_path: "bench/csv-bench.mjs",
          baseline_json: '{"rows_per_sec":120000,"peak_rss_mb":95}',
        },
        symbols: [
          { name: "gen", file: "a/b_c.ts", purpose: "path one" },
          { name: "gen", file: "a_b/c.ts", purpose: "path two (must not collide with a/b_c.ts)" },
        ],
      }),
    )

    const chk = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "csv-bench-harness" },
      fetchParams: { result: resultPath },
      stdin: script("check-result.cypher"),
    })
    assert.equal(chk.status, 0, chk.stderr)
    assert.deepEqual(chk.rows[0].missing_outputs, [])
    assert.deepEqual(chk.rows[0].invalid_outputs, [])
    assert.deepEqual(chk.rows[0].unknown_outputs, [])

    const rec = runRelate(vault, {
      params: { verdict: baseVerdict() },
      fetchParams: { result: resultPath },
      stdin: script("record.cypher"),
    })
    assert.equal(rec.status, 0, rec.stderr)
    assert.equal(rec.rows[0].completed, true)
    assert.equal(rec.rows[0].symbols_added, 2)

    const stat = runRelate(vault, { args: ["--read-only=live"], stdin: script("status.cypher") })
    const measured = stat.rows.find((r) => r.slug === "csv-bench-harness")
    assert.equal(measured?.tokens_in, 4200, "status roll-up sums measured task tokens")
    assert.equal(measured?.tokens_out, 1100)
    assert.equal(measured?.cache_read, 3900, "status roll-up sums measured cache_read")
    assert.equal(measured?.cache_write, 300)

    const d2 = runRelate(vault, { stdin: script("dispatch.cypher") })
    assert.equal(d2.status, 0, d2.stderr)
    assert.equal(d2.rows[0].slug, "streaming-csv-scanner")

    const brief = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "streaming-csv-scanner" },
      stdin: script("brief.cypher"),
    })
    assert.equal(brief.status, 0, brief.stderr)
    const inputs = brief.rows[0].inputs as Record<string, unknown>[]
    assert.equal(inputs[0].from, "csv-bench-harness.out.bench_path")
    assert.equal(inputs[0].value, "bench/csv-bench.mjs")
    assert.equal((brief.rows[0].symbols as unknown[]).length, 2)
  })
})

test("record enforces scalar output types, canonical verdict fields, and atomic fail transitions", { skip: !hasRelate }, () => {
  withSeededVault(({ vault, inbox }) => {
    runRelate(vault, { stdin: script("dispatch.cypher") })

    const badTier = runRelate(vault, {
      params: { verdict: baseVerdict({ review_tier_used: "bogus" }), result: {} },
      stdin: script("record.cypher"),
    })
    assert.equal(badTier.status, 0, badTier.stderr)
    assert.equal(badTier.rows.length, 0, "invalid review_tier_used rejected")

    const nestedPath = join(inbox, "nested.json")
    writeFileSync(
      nestedPath,
      JSON.stringify({
        outputs: { bench_path: "bench/csv.mjs", baseline_json: { nested: true } },
      }),
    )
    const badOut = runRelate(vault, {
      params: { verdict: baseVerdict({ next_status: "pending" }) },
      fetchParams: { result: nestedPath },
      stdin: script("record.cypher"),
    })
    assert.equal(badOut.status, 0, badOut.stderr)
    assert.equal(badOut.rows[0].completed, false)
    assert.deepEqual(badOut.rows[0].invalid_outputs, ["baseline_json"])
    assert.equal(badOut.rows[0].status, "pending", "atomically transitioned to pending on fail")

    runRelate(vault, { stdin: script("dispatch.cypher") })
    const failSkip = runRelate(vault, {
      params: {
        verdict: baseVerdict({
          verdict: "fail",
          failed_criteria: ["skipped"],
          next_status: "cancelled",
          cancel_reason: "superseded",
        }),
        result: {},
      },
      stdin: script("record.cypher"),
    })
    assert.equal(failSkip.status, 0, failSkip.stderr)
    assert.equal(failSkip.rows[0].status, "cancelled")

    const uncancel = runRelate(vault, {
      params: { update: { slugs: ["csv-bench-harness"], status: "pending" } },
      stdin: script("set-status.cypher"),
    })
    assert.equal(uncancel.status, 0, uncancel.stderr)
    assert.equal(uncancel.rows[0].status, "pending")
    assert.equal(uncancel.rows[0].cancel_reason, null, "cancel_reason cleared when un-cancelled")

    const rejectInProgress = runRelate(vault, {
      params: { update: { slugs: ["csv-bench-harness"], status: "in_progress" } },
      stdin: script("set-status.cypher"),
    })
    assert.equal(rejectInProgress.rows.length, 0, "set-status rejects in_progress")
  })
})

test("message board deduplicates, assigns sequence IDs, enforces 5-post cap; scripts preserve creator", { skip: !hasRelate }, () => {
  withSeededVault(({ vault }) => {
    for (let i = 1; i <= 6; i++) {
      const p = runRelate(vault, {
        params: { msg: { category: "gotcha", text: `finding ${i}`, author_task: "csv-bench-harness" } },
        stdin: script("board-post.cypher"),
      })
      assert.equal(p.status, 0, p.stderr)
      if (i <= 5) {
        assert.equal(p.rows.length, 1)
        assert.equal(p.rows[0].id, `m-csv-bench-harness-${i}`)
      } else {
        assert.equal(p.rows.length, 0, "6th message capped at 5 per task")
      }
    }

    const dupe = runRelate(vault, {
      params: { msg: { category: "gotcha", text: "finding 1", author_task: "orchestrator" } },
      stdin: script("board-post.cypher"),
    })
    assert.equal(dupe.rows.length, 0, "duplicate category+text skipped")

    const board = runRelate(vault, {
      args: ["--read-only=live"],
      params: { filter: {} },
      stdin: script("board-read.cypher"),
    })
    assert.equal(board.rows.length, 5)

    const s1 = runRelate(vault, {
      params: {
        script: {
          name: "run-bench.sh",
          path: "scripts/run-bench.sh",
          purpose: "Run isolated CSV bench",
          usage: "./scripts/run-bench.sh",
          created_by_task: "csv-bench-harness",
        },
      },
      stdin: script("script-register.cypher"),
    })
    assert.equal(s1.status, 0, s1.stderr)

    const s2 = runRelate(vault, {
      params: {
        script: {
          name: "run-bench.sh",
          path: "scripts/run-bench.sh",
          purpose: "Updated bench runner",
          usage: "./scripts/run-bench.sh --fast",
          created_by_task: "streaming-csv-scanner",
        },
      },
      stdin: script("script-register.cypher"),
    })
    assert.equal(s2.status, 0, s2.stderr)
    assert.equal(s2.rows[0].created_by_task, "csv-bench-harness", "creator preserved on update")

    const edges = runRelate(vault, {
      args: ["--read-only=live"],
      stdin: "MATCH (t:Task)-[:CREATED_SCRIPT]->(sc:Script {name: 'run-bench.sh'}) RETURN t.name AS slug;",
    })
    assert.deepEqual(edges.rows, [{ slug: "csv-bench-harness" }], "single CREATED_SCRIPT edge")

    const listed = runRelate(vault, { args: ["--read-only=live"], stdin: script("script-list.cypher") })
    assert.equal(listed.rows.length, 1)
  })
})

test("dynamic decisions appear in briefs, attention ignores cancelled passthrough, audit & feature scripts work", { skip: !hasRelate }, () => {
  withSeededVault(({ vault, inbox }) => {
    const mutate = runRelate(vault, {
      stdin: `MATCH (old:Decision {name: 'd-1'}), (t1:Task {name: 'csv-bench-harness'}), (t2:Task {name: 'streaming-csv-scanner'}), (a1:Acceptance {name: 'a-1'})
        SET old.status = 'superseded'
        CREATE (d2:Decision {
          name: 'd-2', title: 'Fast newline scan', choice: 'Use Buffer.indexOf for unquoted cells',
          rationale: 'Profiling showed byte loop spent 60% time in unquoted cells.',
          alternatives_ruled_out: ['byte loop only'], stage: 'execute', status: 'active',
          decided_by: 'agent', at: '2026-12-06T10:15:00Z'
        })
        CREATE (d2)-[:SUPERSEDES]->(old)
        CREATE (t3:Task {
          name: 'csv-downstream', title: 'Downstream verification task', type: 'test',
          status: 'pending', acceptance: ['npm test passes'], test_plan: 'run test',
          model_hint: 'cheap', review_tier: 'auto', failure_policy: 'retry', origin: 'decision'
        })
        CREATE (t3)-[:DEPENDS_ON]->(t2)
        CREATE (t3)-[:INPUT]->(:Field {name: 'csv-downstream.in.files', key: 'changed_files', shape: '<list>'})
          -[:FROM]->(:Field {name: 'streaming-csv-scanner.out.tmp', key: 'tmp', shape: '<list>'})<-[:OUTPUT]-(t2)
        CREATE (t3)-[:OUTPUT]->(:Field {name: 'csv-downstream.out.ok', key: 'ok', shape: '<bool>'})
        CREATE (t3)-[:SATISFIES]->(a1)
        CREATE (d2)-[:SPAWNS]->(t3);`,
    })
    assert.equal(mutate.status, 0, mutate.stderr)

    const briefSpawned = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "csv-downstream" },
      stdin: script("brief.cypher"),
    })
    assert.equal(briefSpawned.status, 0, briefSpawned.stderr)
    const decIds = (briefSpawned.rows[0].decisions as Record<string, unknown>[]).map((d) => d.id)
    assert.ok(decIds.includes("d-2"), "spawned task sees mid-run spawning/superseding decision d-2")

    runRelate(vault, {
      params: { update: { slugs: ["csv-bench-harness"], status: "failed" } },
      stdin: script("set-status.cypher"),
    })
    runRelate(vault, {
      params: { update: { slugs: ["streaming-csv-scanner"], status: "cancelled", reason: "replaced" } },
      stdin: script("set-status.cypher"),
    })
    const attn = runRelate(vault, { args: ["--read-only=live"], stdin: script("attention.cypher") })
    assert.equal(attn.status, 0, attn.stderr)
    assert.deepEqual(
      attn.rows.map((r) => [r.slug, r.reason]),
      [["csv-bench-harness", "failed"]],
      "csv-downstream behind cancelled task is NOT falsely blocked-by-failed",
    )

    const recAudit = runRelate(vault, {
      params: {
        audit: {
          verdict: "pass",
          tests_passed: true,
          benchmarks_summary: "1M rows in 0.8s, 21MB peak RSS",
          blocking_findings: [],
          report: "All checks green.",
          model_used: "air/gemini-4-neon",
          harness_used: "opencode",
          duration_ms: 15000,
          tokens_in: 6100,
          tokens_out: 900,
          cache_read: 5800,
          cache_write: 300,
          next_stage: "pr",
        },
      },
      stdin: script("record-audit.cypher"),
    })
    assert.equal(recAudit.status, 0, recAudit.stderr)
    assert.equal(recAudit.rows[0].id, "audit-1")
    assert.equal(recAudit.rows[0].stage, "pr")

    const patchFeat = runRelate(vault, {
      params: { patch: { pr_url: "https://github.com/o/r/pull/7", pr_number: 7, ci_status: "green", status: "done" } },
      stdin: script("set-feature.cypher"),
    })
    assert.equal(patchFeat.status, 0, patchFeat.stderr)
    assert.equal(patchFeat.rows[0].status, "done")
    assert.equal(patchFeat.rows[0].pr_number, 7)

    const feat = runRelate(vault, { args: ["--read-only=live"], stdin: script("feature.cypher") })
    const audits = feat.rows[0].audits as Record<string, unknown>[]
    assert.equal(audits[0].harness_used, "opencode")
    assert.equal(audits[0].tokens_in, 6100)
    assert.equal(audits[0].cache_read, 5800)

    const tel = runRelate(vault, { args: ["--read-only=live"], stdin: script("telemetry.cypher") })
    assert.equal(tel.rows.length, 1)
    assert.equal(tel.rows[0].kind, "audit")
    assert.equal(tel.rows[0].tokens_in, 6100)

    const stat = runRelate(vault, { args: ["--read-only=live"], stdin: script("status.cypher") })
    assert.equal(stat.rows.length, 3)
    assert.ok(
      stat.rows.every((r) => r.tokens_in == null && r.tokens_out == null && r.cache_read == null && r.cache_write == null),
      "status roll-up keeps runless task tokens null instead of 0",
    )

    const val = runRelate(vault, { args: ["--read-only=live"], stdin: script("validate.cypher") })
    assert.deepEqual(val.rows, [], `expected valid graph, got: ${JSON.stringify(val.rows)}`)
    void inbox
  })
})

test("validate catches cut-test violations, reserved slug, missing output, extra labels, and invalid stage", { skip: !hasRelate }, () => {
  withSeededVault(({ vault }) => {
    const mutate = runRelate(vault, {
      stdin: `MATCH (f:Feature), (t1:Task {name: 'csv-bench-harness'})
        SET f.stage = 'done'
        CREATE (bad:Task:Code {
          name: 'vault', title: 'Bad task', type: 'code', status: 'pending',
          acceptance: ['passes'], test_plan: 'run test', model_hint: 'cheap',
          review_tier: 'auto', failure_policy: 'retry', origin: 'planned'
        })
        CREATE (bad)-[:DEPENDS_ON]->(t1);`,
    })
    assert.equal(mutate.status, 0, mutate.stderr)

    const val = runRelate(vault, { args: ["--read-only=live"], stdin: script("validate.cypher") })
    assert.equal(val.status, 0, val.stderr)
    const checks = new Set(val.rows.map((r) => r.check))
    assert.ok(checks.has("bad-stage"), `expected bad-stage in ${JSON.stringify([...checks])}`)
    assert.ok(checks.has("unknown-node"), `expected unknown-node for secondary label in ${JSON.stringify([...checks])}`)
    assert.ok(checks.has("bad-slug"), `expected bad-slug in ${JSON.stringify([...checks])}`)
    assert.ok(checks.has("no-output"), `expected no-output in ${JSON.stringify([...checks])}`)
    assert.ok(checks.has("dependency-without-from"), `expected cut-test violation in ${JSON.stringify([...checks])}`)
  })
})

test("graph-scoped blackboard filters L0 by path/upstream/global, exposes L1 count, and hides resolved entries", { skip: !hasRelate }, () => {
  withSeededVault(({ vault }) => {
    const post = (msg: Record<string, unknown>) => {
      const r = runRelate(vault, { params: { msg }, stdin: script("board-post.cypher") })
      assert.equal(r.status, 0, r.stderr)
      return r.rows[0]
    }
    const mGlobal = post({ category: "cache", scope: "global", text: "global env cache", author_task: "orchestrator" })
    const mSrc = post({ category: "gotcha", scope: "src/csv", text: "CRLF edge case", author_task: "orchestrator" })
    post({ category: "gotcha", scope: "docs/unrelated", text: "unrelated doc note", author_task: "orchestrator" })

    const benchBrief = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "csv-bench-harness" },
      stdin: script("brief.cypher"),
    })
    assert.equal(benchBrief.status, 0, benchBrief.stderr)
    const benchMsgs = benchBrief.rows[0].messages as Record<string, unknown>[]
    assert.deepEqual(benchMsgs.map((m) => m.id), [mGlobal.id])
    assert.equal(benchBrief.rows[0].other_messages_count, 2, "L1 handle counts out-of-scope unresolved messages")

    const implBrief = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "streaming-csv-scanner" },
      stdin: script("brief.cypher"),
    })
    assert.equal(implBrief.status, 0, implBrief.stderr)
    const implMsgs = implBrief.rows[0].messages as Record<string, unknown>[]
    assert.deepEqual(implMsgs.map((m) => m.id), [mSrc.id, mGlobal.id], "path-scoped message ranks before global")
    assert.equal(implBrief.rows[0].other_messages_count, 1)

    const resolved = runRelate(vault, {
      params: { resolve: { id: mSrc.id, by: "streaming-csv-scanner" } },
      stdin: script("board-resolve.cypher"),
    })
    assert.equal(resolved.status, 0, resolved.stderr)
    assert.equal(resolved.rows[0].resolved, true)

    const afterResolve = runRelate(vault, {
      args: ["--read-only=live"],
      params: { slug: "streaming-csv-scanner" },
      stdin: script("brief.cypher"),
    })
    const afterMsgs = afterResolve.rows[0].messages as Record<string, unknown>[]
    assert.deepEqual(afterMsgs.map((m) => m.id), [mGlobal.id], "resolved gotcha disappears from L0 brief")
  })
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
  const base = mkdtempSync(join(tmpdir(), "rbuild-fast2-"))
  const repo = join(base, "repo")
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
    writeFileSync(join(repo, "README.md"), "# demo\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])

    const gc = git(["rev-parse", "--git-common-dir"])
    const sharedDir = join(repo, gc, "rbuild", "_shared")
    mkdirSync(sharedDir, { recursive: true })
    writeFileSync(
      join(sharedDir, "notes.jsonl"),
      JSON.stringify({ category: "gotcha", scope: "global", text: "Run unit tests with --lib" }) + "\n",
    )

    const start1 = spawnSync(
      "python3",
      [orchPath, "fast-start", "lean-fix", "--external-id", "gh:42", "--input", "Fix reduce append"],
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(start1.status, 0, start1.stderr)
    const s1 = JSON.parse(start1.stdout.trim()) as {
      slug: string
      gc: string
      wt: string
      ft: string
      vault: string
      scripts: string
      branch: string
      base: string
      shared_notes: Array<{ text: string }>
    }
    assert.equal(s1.slug, "lean-fix")
    assert.equal(s1.branch, "feat/lean-fix", "falls back to feat prefix when no prefixed branches exist")
    assert.equal(s1.base, "main")
    assert.ok(existsSync(s1.ft), "isolated worktree created")
    assert.ok(existsSync(join(s1.vault, "Feature", "lean-fix.md")), "Markdown vault initialized")
    assert.ok(existsSync(join(s1.vault, "Input", "i-1.md")), "optional Input captured")
    assert.equal(s1.shared_notes.length, 1)
    assert.equal(s1.shared_notes[0].text, "Run unit tests with --lib")

    const taskWtRes = spawnSync("python3", [orchPath, "worktrees", s1.wt, s1.branch, "task-one"], {
      cwd: repo,
      encoding: "utf8",
    })
    assert.equal(taskWtRes.status, 0, `task worktree must not collide with fallback feature branch ref: ${taskWtRes.stderr}`)
    const taskWts = JSON.parse(taskWtRes.stdout.trim()) as Array<{ slug: string; branch: string; worktree: string }>
    assert.equal(taskWts[0].branch, "rbuild/lean-fix/task-one")
    assert.ok(existsSync(taskWts[0].worktree), "task worktree created cleanly alongside feat/<slug>")

    const badPrefix = spawnSync("python3", [orchPath, "fast-start", "reserved-pref", "--prefix", "rbuild"], {
      cwd: repo,
      encoding: "utf8",
    })
    assert.notEqual(badPrefix.status, 0, "rejects reserved rbuild prefix to prevent ref collision")

    const startAgain = spawnSync("python3", [orchPath, "fast-start", "lean-fix"], { cwd: repo, encoding: "utf8" })
    assert.equal(startAgain.status, 0, startAgain.stderr)
    assert.equal(JSON.parse(startAgain.stdout.trim()).ft, s1.ft, "idempotent reuse of existing worktree")

    const badFinish = spawnSync("python3", [orchPath, "fast-finish", s1.vault, "maybe", "100", "bad"], {
      cwd: repo,
      encoding: "utf8",
    })
    assert.notEqual(badFinish.status, 0, "rejects invalid verdict")

    const fin = spawnSync(
      "python3",
      [orchPath, "fast-finish", s1.vault, "pass", "12345", "Verified", "scoped", "tests", "--model", "test-model", "--harness", "opencode"],
      { cwd: repo, encoding: "utf8" },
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
    const startDom = spawnSync("python3", [orchPath, "fast-start", "dom-prefix"], { cwd: repo, encoding: "utf8" })
    assert.equal(startDom.status, 0, startDom.stderr)
    assert.equal(JSON.parse(startDom.stdout.trim()).branch, "dev/dom-prefix", "picks dominant git branch prefix")

    const startExplicit = spawnSync("python3", [orchPath, "fast-start", "custom-pref", "--prefix", "team"], {
      cwd: repo,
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

    const start = spawnSync("python3", [orchPath, "fast-start", "token-measure"], { cwd: repo, encoding: "utf8" })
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
      { cwd: repo, encoding: "utf8" },
    )
    assert.equal(fin.status, 0, fin.stderr)

    const sumJson = spawnSync("python3", [orchPath, "summary", vault, "--json"], { cwd: repo, encoding: "utf8" })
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

    const sumMd = spawnSync("python3", [orchPath, "summary", vault], { cwd: repo, encoding: "utf8" })
    assert.equal(sumMd.status, 0, sumMd.stderr)
    assert.ok(sumMd.stdout.includes("560 (500 in / 60 out)"), "measured tokens render exactly")
    assert.ok(sumMd.stdout.includes("500 (480 read / 20 write)"), "measured cache breakdown renders exactly")
    assert.ok(!sumMd.stdout.includes("{{"), "no unresolved template placeholders left")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("critic.py supports design/diff modes, opencode/claude harnesses, env/flag model selection, and JSON parsing", () => {
  const criticPath = join(root, "scripts", "critic.py")
  const base = mkdtempSync(join(tmpdir(), "rbuild-critic-"))
  const specFile = join(base, "spec.txt")
  const designFile = join(base, "design.txt")
  writeFileSync(specFile, "Make reduce() append in place without quadratic copies.\n")
  writeFileSync(designFile, "Mutate owned Vec in eval/quantifier.rs; verify via public query API.\n")

  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.RBUILD_CRITIC_MODEL
    delete cleanEnv.RBUILD_HARNESS

    const ocDefault = spawnSync(
      "python3",
      [criticPath, "--mode", "design", "--harness", "opencode", "--worktree", base, "--spec-file", specFile, "--design-file", designFile, "--dry-run"],
      { env: cleanEnv, encoding: "utf8" },
    )
    assert.equal(ocDefault.status, 0, ocDefault.stderr)
    const ocObj = JSON.parse(ocDefault.stdout) as { harness: string; model: string; cmd: string[]; prompt: string }
    assert.equal(ocObj.harness, "opencode")
    assert.equal(ocObj.model, "")
    assert.ok(!ocObj.cmd.includes("--model"), "omits --model when neither flag nor env var is set")
    assert.ok(ocObj.cmd.includes("--standalone") && ocObj.cmd.includes("--archived"))
    assert.ok(ocObj.prompt.includes("pre-implementation design review"))

    const clEnv = spawnSync(
      "python3",
      [criticPath, "--mode", "diff", "--harness", "claude", "--worktree", base, "--spec-file", specFile, "--dry-run"],
      { env: { ...cleanEnv, RBUILD_CRITIC_MODEL: "custom/model-x" }, encoding: "utf8" },
    )
    assert.equal(clEnv.status, 0, clEnv.stderr)
    const clObj = JSON.parse(clEnv.stdout) as { harness: string; model: string; cmd: string[]; prompt: string }
    assert.equal(clObj.harness, "claude")
    assert.equal(clObj.model, "custom/model-x")
    assert.ok(clObj.cmd.includes("--bare") && clObj.cmd.includes("--model") && clObj.cmd.includes("custom/model-x"))
    assert.ok(clObj.prompt.includes("architectural diff review"))

    const pyCheck = spawnSync(
      "python3",
      [
        "-c",
        `
import importlib.util, json
spec = importlib.util.spec_from_file_location("critic", ${JSON.stringify(criticPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

oc_text = mod.parse_opencode_output('\\n'.join([
  json.dumps({"type": "step_start"}),
  json.dumps({"type": "text", "part": {"text": "{\\"verdict\\": \\"revise\\", \\"risks\\": [\\"leak\\"], \\"simpler_design\\": \\"own in scope\\"}"}}),
]))
d1 = mod.extract_json(oc_text, "design")
assert d1["verdict"] == "revise" and d1["risks"] == ["leak"], d1

cl_text = mod.parse_claude_output(json.dumps({"result": "Here:\\n\`\`\`json\\n{\\"verdict\\": \\"proceed\\", \\"risks\\": [], \\"simpler_design\\": \\"clean\\"}\\n\`\`\`"}))
d2 = mod.extract_json(cl_text, "design")
assert d2["verdict"] == "proceed" and d2["simpler_design"] == "clean", d2

f1 = mod.extract_json('{"score": 7, "verdict": "pass", "blockers": [], "summary": "ok"}', "diff")
assert f1["verdict"] == "fail", "diff mode enforces score < 8 => fail"

bad = mod.extract_json("not json at all", "design")
assert bad["verdict"] == "proceed" and bad["parse_error"] is True, bad
print("OK")
`,
      ],
      { encoding: "utf8" },
    )
    assert.equal(pyCheck.status, 0, pyCheck.stderr)
    assert.equal(pyCheck.stdout.trim(), "OK")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

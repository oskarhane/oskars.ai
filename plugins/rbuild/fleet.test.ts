import assert from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const cypherDir = join(root, "cypher")
const fleetPy = join(root, "scripts", "fleet.py")
const BODY_PROPS = readFileSync(join(cypherDir, "body-properties.txt"), "utf8").trim()

const hasTools = (() => {
  const r = spawnSync("relate", ["--version"], { encoding: "utf8" })
  const p = spawnSync("python3", ["--version"], { encoding: "utf8" })
  return r.status === 0 && p.status === 0
})()

const runFleet = (args: string[], env?: NodeJS.ProcessEnv) => {
  const res = spawnSync("python3", [fleetPy, ...args], { encoding: "utf8", env: env ?? process.env })
  assert.equal(res.status, 0, `fleet.py ${args[0]} failed: ${res.stderr}`)
  return JSON.parse(res.stdout.trim())
}

const runRelate = (vault: string, sql: string, extra: string[] = []) => {
  const res = spawnSync("relate", ["query", "--database", vault, "--mode", "jsonl", ...extra], {
    input: sql,
    encoding: "utf8",
  })
  assert.equal(res.status, 0, `relate failed: ${res.stderr}`)
  const out = res.stdout.trim()
  return out ? out.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
}

test("fleet.py ingests, dedupes, builds conflict graph, schedules conflict-free slots, and stacks PR branches", { skip: !hasTools }, () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rfleet-")))
  const gc = join(base, "git-common")
  const env = { ...process.env, RBUILD_DATA_DIR: join(base, "rbuild-data") }
  const fleetVault = join(gc, "rbuild", "_fleet", "batch-1", "vault")
  const existingVault = join(gc, "rbuild", "already-done", "vault")
  mkdirSync(existingVault, { recursive: true })

  try {
    runRelate(
      existingVault,
      readFileSync(join(cypherDir, "schema.cypher"), "utf8"),
      ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS],
    )
    runRelate(
      existingVault,
      `CREATE (:Feature {name: 'already-done', branch: 'oskar/already-done', base_branch: 'main', track: 'fast', stage: 'pr', status: 'done', external_id: 'linear:ENG-99', created_at: '2026-12-06T10:00:00Z'});`,
    )

    const batchJson = join(base, "batch.json")
    writeFileSync(
      batchJson,
      JSON.stringify({ name: "batch-1", source: "linear:ENG", max_parallel: 10, limit: 20 }),
    )
    const initRes = runFleet(["init", fleetVault, batchJson], env)
    assert.equal(initRes.batch, "batch-1")
    assert.equal(initRes.max_parallel, 10)
    assert.equal(initRes.budget_tokens, null, "unbounded budget by default")
    assert.ok(existsSync(join(fleetVault, "index.md")), "fleet vault uses markdown snapshot")

    const issuesJson = join(base, "issues.json")
    writeFileSync(
      issuesJson,
      JSON.stringify([
        {
          external_id: "linear:ENG-99",
          tracker: "linear",
          title: "Already done ticket",
          priority: 1,
          predicted_paths: ["src/old"],
        },
        {
          external_id: "linear:ENG-101",
          tracker: "linear",
          title: "Refactor auth token parser",
          priority: 1,
          predicted_paths: ["src/auth"],
          feature_slug: "auth-token-parser",
        },
        {
          external_id: "linear:ENG-102",
          tracker: "linear",
          title: "Add refresh token rotation",
          priority: 2,
          predicted_paths: ["src/auth/refresh.ts"],
          feature_slug: "refresh-token-rotation",
        },
        {
          external_id: "github:org/repo#42",
          tracker: "github",
          title: "Improve CSV export formatting",
          priority: 2,
          predicted_paths: ["src/export"],
          feature_slug: "csv-export-format",
        },
      ]),
    )

    const ingestRes = runFleet(["ingest", fleetVault, gc, issuesJson], env)
    assert.equal(ingestRes.ingested, 3)
    assert.equal(ingestRes.skipped.length, 1)
    assert.equal(ingestRes.skipped[0].external_id, "linear:ENG-99")
    assert.equal(ingestRes.conflicts_added, 1, "ENG-101 and ENG-102 share src/auth prefix")

    const val = runRelate(fleetVault, readFileSync(join(cypherDir, "fleet-validate.cypher"), "utf8"), ["--read-only=live"])
    assert.deepEqual(val, [])

    const wave1 = runFleet(["claim-slots", fleetVault, "main"], env)
    assert.deepEqual(
      wave1.claimed.map((c: { external_id: string; base_branch: string }) => [c.external_id, c.base_branch]),
      [
        ["linear:ENG-101", "main"],
        ["github:org/repo#42", "main"],
      ],
      "conflicting ENG-102 held back while ENG-101 runs",
    )
    assert.ok(
      wave1.claimed[0].feature_vault.startsWith(env.RBUILD_DATA_DIR),
      "claimed issue carries resolved persistent XDG feature_vault path",
    )

    const patch101 = join(base, "patch-101.json")
    writeFileSync(
      patch101,
      JSON.stringify({
        name: "linear-eng-101",
        status: "pr_open",
        branch: "oskar/auth-token-parser",
        pr_url: "https://github.com/org/repo/pull/101",
        pr_number: 101,
        session: { id: "ses_101", backend: "openchamber", status: "done", tokens_in: 12000, tokens_out: 3000 },
      }),
    )
    runFleet(["update-issue", fleetVault, patch101], env)

    const wave2 = runFleet(["claim-slots", fleetVault, "main"], env)
    assert.equal(wave2.claimed.length, 1)
    assert.equal(wave2.claimed[0].external_id, "linear:ENG-102")
    assert.equal(wave2.claimed[0].base_branch, "oskar/auth-token-parser", "ENG-102 stacks onto ENG-101 PR branch")
    assert.equal(wave2.claimed[0].stacked_on, "linear-eng-101")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("fleet.py batches waiting_human questions, applies answers, and promotes/bootstraps _shared", { skip: !hasTools }, () => {
  const base = mkdtempSync(join(tmpdir(), "rfleet-qa-"))
  const gc = join(base, "git-common")
  const env = { ...process.env, RBUILD_DATA_DIR: join(base, "rbuild-data") }
  const fleetVault = join(gc, "rbuild", "_fleet", "batch-qa", "vault")
  const f1Wt = join(gc, "rbuild", "api-rate-limit")
  const f1Vault = join(f1Wt, "vault")
  const f1Scripts = join(f1Wt, "scripts")
  mkdirSync(f1Vault, { recursive: true })
  mkdirSync(f1Scripts, { recursive: true })

  try {
    runRelate(
      f1Vault,
      readFileSync(join(cypherDir, "schema.cypher"), "utf8"),
      ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS],
    )
    runRelate(
      f1Vault,
      `CREATE (f:Feature {name: 'api-rate-limit', branch: 'oskar/api-rate-limit', base_branch: 'main', track: 'standard', stage: 'design', status: 'waiting_human', external_id: 'linear:ENG-200', created_at: '2026-12-06T10:00:00Z'})
       CREATE (q:Question {name: 'q-1', text: 'Sliding window or token bucket?', options: ['token bucket', 'sliding window'], stage: 'design', status: 'open', at: '2026-12-06T10:01:00Z'})
       CREATE (f)-[:HAS_QUESTION]->(q)
       CREATE (d:Decision {name: 'd-1', title: 'Token bucket', choice: 'token bucket', rationale: 'bounded burst', alternatives_ruled_out: ['sliding window'], stage: 'design', status: 'active', decided_by: 'user', at: '2026-12-06T10:02:00Z'})
       CREATE (:Message {name: 'm-orchestrator-1', category: 'cache', scope: 'global', resolved: false, durable: true, text: 'pnpm store cached locally', author_task: 'orchestrator', at: '2026-12-06T10:01:00Z'})
       CREATE (:Message {name: 'm-orchestrator-2', category: 'gotcha', scope: 'src/exec', resolved: false, durable: true, text: 'exec barrier requires eager drain on write', author_task: 'orchestrator', at: '2026-12-06T10:02:00Z'})
       CREATE (:Message {name: 'm-orchestrator-3', category: 'gotcha', scope: 'src/unrelated', resolved: false, durable: true, text: 'unrelated module quirk', author_task: 'orchestrator', at: '2026-12-06T10:03:00Z'})
       CREATE (:Message {name: 'm-orchestrator-4', category: 'gotcha', scope: 'global', resolved: false, durable: true, text: 'Relate 1.4.0 markdown vault codec picks body prop if name missing', author_task: 'orchestrator', at: '2026-12-06T10:04:00Z'})
       CREATE (:Message {name: 'm-orchestrator-5', category: 'cache', scope: 'global', resolved: false, durable: false, text: 'ADR-0795 minted for this ticket only', author_task: 'orchestrator', at: '2026-12-06T10:05:00Z'})
       CREATE (:Script {name: 'fast-lint.sh', path: 'scripts/fast-lint.sh', purpose: 'repo lint wrapper', usage: 'scripts/fast-lint.sh', created_by_task: 'orchestrator', durable: true, at: '2026-12-06T10:05:00Z'})
       CREATE (:Script {name: 'repro-ticket-only.sh', path: 'scripts/repro-ticket-only.sh', purpose: 'one-off ticket repro', usage: 'scripts/repro-ticket-only.sh', created_by_task: 'orchestrator', durable: false, at: '2026-12-06T10:05:00Z'});`,
    )
    const valBefore = runRelate(f1Vault, readFileSync(join(cypherDir, "validate.cypher"), "utf8"), ["--read-only=live"])
    assert.deepEqual(valBefore, [])

    const batchJson = join(base, "batch.json")
    writeFileSync(batchJson, JSON.stringify({ name: "batch-qa", source: "linear:ENG", max_parallel: 4 }))
    runFleet(["init", fleetVault, batchJson], env)

    const issuesJson = join(base, "issues.json")
    writeFileSync(
      issuesJson,
      JSON.stringify([
        { external_id: "linear:ENG-200", tracker: "linear", title: "API rate limit", feature_slug: "api-rate-limit" },
      ]),
    )
    runFleet(["ingest", fleetVault, gc, issuesJson], env)
    runRelate(
      fleetVault,
      `MATCH (i:Issue {name: 'linear-eng-200'}) SET i.status = 'waiting_human' CREATE (s:Session {name: 'ses_200', backend: 'openchamber', status: 'parked', started_at: '2026-12-06T10:00:00Z'}) CREATE (i)-[:RAN_IN]->(s);`,
    )

    const collected = runFleet(["collect-questions", fleetVault, gc], env)
    assert.equal(collected.length, 1)
    assert.equal(collected[0].session_id, "ses_200")
    assert.equal(collected[0].questions[0].id, "q-1")

    const answersJson = join(base, "answers.json")
    writeFileSync(
      answersJson,
      JSON.stringify([
        {
          issue: "linear-eng-200",
          feature_slug: "api-rate-limit",
          answers: [{ id: "q-1", answer: "token bucket" }],
        },
      ]),
    )
    const applied = runFleet(["apply-answers", fleetVault, gc, answersJson], env)
    assert.equal(applied.resumed[0].remaining_open, 0)
    assert.equal(applied.resumed[0].session_id, "ses_200")

    const fState = runRelate(f1Vault, readFileSync(join(cypherDir, "feature.cypher"), "utf8"), ["--read-only=live"])
    assert.equal(fState[0].status, "active", "feature flipped from waiting_human to active")
    assert.equal(fState[0].questions[0].answer, "token bucket")

    writeFileSync(join(f1Scripts, "fast-lint.sh"), "#!/bin/sh\necho ok\n")
    writeFileSync(join(f1Scripts, "repro-ticket-only.sh"), "#!/bin/sh\necho one-off\n")
    const promoted = runFleet(["promote-shared", f1Vault, f1Scripts, gc], env)
    assert.equal(promoted.scripts_promoted, 1, "only durable script promoted (one-off repro excluded)")
    assert.equal(promoted.notes_promoted, 4, "only durable notes promoted (ephemeral ADR note excluded)")

    const f2Wt = join(gc, "rbuild", "second-feature")
    const boot = runFleet(["bootstrap-shared", f2Wt, gc, "--paths", "src/exec/bar.ts", "--max-notes", "5"], env)
    assert.deepEqual(boot.scripts_copied, ["fast-lint.sh"])
    assert.equal(boot.shared_notes.length, 2, "only matching src/exec + non-tooling global note seeded; tooling & src/unrelated excluded")
    assert.equal(boot.shared_notes[0].scope, "src/exec", "path-scoped note ranks ahead of global")
    assert.ok(existsSync(join(f2Wt, "scripts", "fast-lint.sh")))
    assert.ok(!existsSync(join(f2Wt, "scripts", "repro-ticket-only.sh")))

    const distilled = runFleet(["distill-candidates", gc], env)
    assert.equal(distilled.scripts.length, 1)
    assert.equal(distilled.scripts[0].name, "fast-lint.sh")
    assert.equal(distilled.tooling_issues.length, 1, "Relate markdown vault codec note still surfaced in distill tooling_issues")
    assert.equal(distilled.repo_gotchas.length, 3, "repo gotchas kept separate from external tooling issues")

    const archived1 = runFleet(["archive-feature", f1Vault, gc], env)
    assert.equal(archived1.archived, "api-rate-limit")
    assert.equal(archived1.decisions, 1)
    runFleet(["archive-feature", f1Vault, gc], env)
    const fleetPaths = runFleet(["paths", "--gc", gc], env) as { shared: string }
    const historyLines = readFileSync(join(fleetPaths.shared, "history.jsonl"), "utf8")
      .trim()
      .split("\n")
    assert.equal(historyLines.length, 1, "archive-feature upserts idempotently by slug")
    const histEntry = JSON.parse(historyLines[0])
    assert.equal(histEntry.slug, "api-rate-limit")
    assert.equal(histEntry.decisions[0].title, "Token bucket")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("fleet.py record-report stores holistic telemetry & message boards in fleet DB surviving feature deletion, and summary renders fixed template", { skip: !hasTools }, () => {
  const base = mkdtempSync(join(tmpdir(), "rfleet-report-"))
  const gc = join(base, "git-common")
  const env = { ...process.env, RBUILD_DATA_DIR: join(base, "rbuild-data") }
  const fleetVault = join(gc, "rbuild", "_fleet", "batch-3", "vault")
  const featDir1 = join(gc, "rbuild", "auth-state-machine")
  const fVault1 = join(featDir1, "vault")
  const featDir2 = join(gc, "rbuild", "auth-refresh-stack")
  const fVault2 = join(featDir2, "vault")
  mkdirSync(fVault1, { recursive: true })
  mkdirSync(fVault2, { recursive: true })

  try {
    const batchJson = join(base, "batch.json")
    writeFileSync(batchJson, JSON.stringify({ name: "batch-3", source: "linear:CORE", max_parallel: 4 }))
    runFleet(["init", fleetVault, batchJson], env)

    const issuesJson = join(base, "issues.json")
    writeFileSync(
      issuesJson,
      JSON.stringify([
        {
          external_id: "linear:CORE-10",
          tracker: "linear",
          title: "Explicit auth state machine",
          priority: 1,
          predicted_paths: ["src/auth"],
          feature_slug: "auth-state-machine",
        },
        {
          external_id: "linear:CORE-11",
          tracker: "linear",
          title: "Stacked refresh handler",
          priority: 2,
          predicted_paths: ["src/auth/refresh.ts"],
          feature_slug: "auth-refresh-stack",
        },
      ]),
    )
    runFleet(["ingest", fleetVault, gc, issuesJson], env)
    const w1 = runFleet(["claim-slots", fleetVault, "main"], env)
    assert.equal(w1.claimed.length, 1)
    const issue1Name = w1.claimed[0].name as string

    const patch1 = join(base, "p1.json")
    writeFileSync(
      patch1,
      JSON.stringify({
        name: issue1Name,
        status: "running",
        branch: "feat/auth-state-machine",
        session: { id: "ses_core10", backend: "openchamber", status: "running" },
      }),
    )
    runFleet(["update-issue", fleetVault, patch1], env)

    const featSchema = readFileSync(join(cypherDir, "schema.cypher"), "utf8")
    runRelate(fVault1, featSchema, ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS])
    runRelate(
      fVault1,
      `CREATE (f:Feature {name: 'auth-state-machine', branch: 'feat/auth-state-machine', base_branch: 'main', track: 'standard', stage: 'pr', status: 'done', pr_url: 'https://github.com/org/repo/pull/501', pr_number: 501, external_id: 'linear:CORE-10', created_at: '2026-12-18T10:00:00Z'})
       CREATE (t:Task {name: 'impl-fsm', title: 'Implement explicit FSM', type: 'code', status: 'completed', acceptance: ['transitions tested'], test_plan: 'npm test', model_hint: 'medium', review_tier: 'targeted', failure_policy: 'retry', origin: 'planned'})
       CREATE (r:TaskRun {name: 'impl-fsm.run-1', attempt: 1, verdict: 'pass', review_tier_used: 'targeted', failed_criteria: [], model_used: 'claude-sonnet-5-5', harness_used: 'opencode', started_at: '2026-12-18T10:01:00Z', completed_at: '2026-12-18T10:02:30Z', duration_ms: 90000, tokens_in: 42000, tokens_out: 6500, cache_read: 40000, cache_write: 2000, checks_run: ['npm test'], at: '2026-12-18T10:02:30Z'})
       CREATE (t)-[:HAS_RUN]->(r)
       CREATE (au:Audit {name: 'audit-1', round: 1, verdict: 'pass', tests_passed: true, benchmarks_summary: 'none', blocking_findings: [], report: 'Clean FSM & tests', model_used: 'claude-opus-4-6', harness_used: 'opencode', duration_ms: 35000, tokens_in: 18000, tokens_out: 2200, cache_read: 17000, cache_write: 1000, at: '2026-12-18T10:03:05Z'})
       CREATE (f)-[:HAS_AUDIT]->(au)
       CREATE (m1:Message {name: 'm-impl-fsm-1', category: 'gotcha', scope: 'src/auth', author_task: 'impl-fsm', durable: true, resolved: false, text: 'Auth middleware requires explicit token state transitions', at: '2026-12-18T10:01:40Z'})
       CREATE (m2:Message {name: 'm-impl-fsm-2', category: 'workaround', scope: 'global', author_task: 'impl-fsm', durable: false, resolved: true, resolved_by: 'impl-fsm', text: 'Cleared stale fixture cache before running auth suite', at: '2026-12-18T10:02:00Z'})
       CREATE (t)-[:POSTED]->(m1)
       CREATE (t)-[:POSTED]->(m2);`,
    )

    const rep1 = runFleet([
      "record-report",
      fleetVault,
      issue1Name,
      fVault1,
      "--session-id",
      "ses_core10",
      "--status",
      "pr_open",
    ], env)
    assert.equal(rep1.telemetry_recorded, 2)
    assert.equal(rep1.messages_recorded, 2)
    assert.equal(rep1.duration_ms, 125000)
    assert.equal(rep1.tokens_in, 60000)
    assert.equal(rep1.tokens_out, 8700)
    assert.equal(rep1.cache_read, 57000, "record-report sums measured cache_read across runs")
    assert.equal(rep1.cache_write, 3000)
    assert.deepEqual(rep1.models_used, ["claude-opus-4-6", "claude-sonnet-5-5"])

    const w2 = runFleet(["claim-slots", fleetVault, "main"], env)
    assert.equal(w2.claimed.length, 1)
    const issue2Name = w2.claimed[0].name as string
    assert.equal(w2.claimed[0].stacked_on, issue1Name)
    assert.equal(w2.claimed[0].base_branch, "feat/auth-state-machine")

    const rep1Merged = runFleet([
      "record-report",
      fleetVault,
      issue1Name,
      fVault1,
      "--session-id",
      "ses_core10",
      "--status",
      "done",
    ], env)
    assert.equal(rep1Merged.status, "done", "idempotent re-report on merge updates status without duplicating nodes")

    runRelate(fVault2, featSchema, ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS])
    runRelate(
      fVault2,
      `CREATE (f:Feature {name: 'auth-refresh-stack', branch: 'feat/auth-refresh-stack', base_branch: 'feat/auth-state-machine', track: 'fast', stage: 'pr', status: 'done', pr_url: 'https://github.com/org/repo/pull/502', pr_number: 502, external_id: 'linear:CORE-11', created_at: '2026-12-18T10:05:00Z'})
       CREATE (au:Audit {name: 'audit-1', round: 1, verdict: 'pass', tests_passed: true, benchmarks_summary: 'none', blocking_findings: [], report: 'Fast track green', model_used: 'claude-sonnet-5-5', harness_used: 'opencode', duration_ms: 45000, tokens_in: 22000, tokens_out: 3100, cache_read: 21000, cache_write: 1000, at: '2026-12-18T10:06:00Z'})
       CREATE (f)-[:HAS_AUDIT]->(au);`,
    )
    runFleet([
      "record-report",
      fleetVault,
      issue2Name,
      fVault2,
      "--session-id",
      "ses_core11",
      "--status",
      "pr_open",
    ], env)

    const val = runRelate(fleetVault, readFileSync(join(cypherDir, "fleet-validate.cypher"), "utf8"), ["--read-only=live"])
    assert.deepEqual(val, [], `fleet vault with RunTelemetry & BoardMessage must validate clean: ${JSON.stringify(val)}`)

    rmSync(featDir1, { recursive: true, force: true })
    rmSync(featDir2, { recursive: true, force: true })
    assert.ok(!existsSync(fVault1) && !existsSync(fVault2), "per-feature vaults deleted")

    const summaryJson = runFleet(["summary", fleetVault, "--complete", "--json"], env)
    assert.equal(summaryJson.status, "done")
    assert.equal(summaryJson.task_runs_count, 1)
    assert.equal(summaryJson.audits_count, 2)
    assert.equal(summaryJson.total_duration_ms, 170000)
    assert.equal(summaryJson.total_tokens_in, 82000)
    assert.equal(summaryJson.total_tokens_out, 11800)
    assert.equal(summaryJson.cache_read, 78000, "fleet summary sums measured cache_read")
    assert.equal(summaryJson.cache_write, 4000)
    assert.equal(summaryJson.messages_count, 2)
    assert.deepEqual(summaryJson.models_used, ["claude-opus-4-6", "claude-sonnet-5-5"])

    const mdRes = spawnSync("python3", [fleetPy, "summary", fleetVault, "--gc", gc], { encoding: "utf8", env })
    assert.equal(mdRes.status, 0, mdRes.stderr)
    const md = mdRes.stdout
    for (const section of [
      "# Fleet Summary: batch-3",
      "## Overview",
      "## Model Breakdown",
      "## Issues",
      "## Stacked PR Chains",
      "## Message Board Archive",
      "## Skipped & Failed Issues",
      "## Next Steps",
    ]) {
      assert.ok(md.includes(section), `rendered summary includes template section ${section}`)
    }
    assert.ok(md.includes("Auth middleware requires explicit token state transitions"), "archived message board text preserved after feature deletion")
    assert.ok(md.includes("Cleared stale fixture cache before running auth suite"), "resolved message also archived in fleet DB")
    assert.ok(md.includes("claude-sonnet-5-5") && md.includes("claude-opus-4-6"), "models appear in breakdown")
    assert.ok(md.includes("linear:CORE-11") && md.includes("linear:CORE-10"), "stacked chain and issues rendered")
    assert.ok(md.includes("2m 50s"), "formatted total duration rendered")
    assert.ok(md.includes("93,800 (82,000 in / 11,800 out)"), "measured fleet tokens render exactly")
    assert.ok(md.includes("82,000 (78,000 read / 4,000 write)"), "measured fleet cache breakdown renders exactly")
    assert.ok(!md.includes("{{"), "no unresolved template placeholders left")
    const fleetJsonBlock = md.match(/```json rfleet-summary\n([\s\S]*?)\n```/)
    assert.ok(fleetJsonBlock, "rfleet summary includes fenced json rfleet-summary block for log parsers")
    const parsedFleet = JSON.parse(fleetJsonBlock[1]) as { schema: string; batch: string; messages_count: number }
    assert.equal(parsedFleet.schema, "rfleet.summary.v1")
    assert.equal(parsedFleet.batch, "batch-3")
    assert.equal(parsedFleet.messages_count, 2)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("fleet record-report and summary keep unmeasured tokens null instead of 0", { skip: !hasTools }, () => {
  const base = mkdtempSync(join(tmpdir(), "rfleet-null-"))
  const gc = join(base, "git-common")
  const env = { ...process.env, RBUILD_DATA_DIR: join(base, "rbuild-data") }
  const fleetVault = join(gc, "rbuild", "_fleet", "batch-null", "vault")
  const featDir = join(gc, "rbuild", "tokenless-fix")
  const fVault = join(featDir, "vault")
  mkdirSync(featDir, { recursive: true })

  try {
    runRelate(
      fleetVault,
      readFileSync(join(cypherDir, "fleet-schema.cypher"), "utf8"),
      ["--snapshot-format", "markdown", "--markdown-body-properties", readFileSync(join(cypherDir, "fleet-body-properties.txt"), "utf8").trim()],
    )
    runRelate(
      fleetVault,
      `CREATE (b:Batch {name: 'batch-null', source: 'github:oskarhane/oskars.ai', max_parallel: 10, limit: 20, status: 'active', created_at: '2026-12-18T09:00:00Z'})
       CREATE (i:Issue {name: 'iss-null-1', external_id: 'github:oskarhane/oskars.ai#32', tracker: 'github', title: 'Token counts report 0', url: 'https://github.com/oskarhane/oskars.ai/issues/32', priority: 2, predicted_paths: [], status: 'claimed', at: '2026-12-18T09:00:00Z'})
       CREATE (b)-[:CONTAINS]->(i);`,
    )

    runRelate(
      fVault,
      readFileSync(join(cypherDir, "schema.cypher"), "utf8"),
      ["--snapshot-format", "markdown", "--markdown-body-properties", BODY_PROPS],
    )
    runRelate(
      fVault,
      `CREATE (f:Feature {name: 'tokenless-fix', branch: 'oskar/tokenless-fix', base_branch: 'main', track: 'fast', stage: 'pr', status: 'done', external_id: 'github:oskarhane/oskars.ai#32', created_at: '2026-12-18T10:00:00Z'})
       CREATE (au:Audit {name: 'audit-1', round: 1, verdict: 'pass', tests_passed: true, benchmarks_summary: 'none', blocking_findings: [], report: 'Green without token telemetry', model_used: 'glm-5-3', harness_used: 'opencode', duration_ms: 45000, at: '2026-12-18T10:06:00Z'})
       CREATE (f)-[:HAS_AUDIT]->(au);`,
    )

    const rep = runFleet(["record-report", fleetVault, "iss-null-1", fVault, "--session-id", "ses_null", "--status", "pr_open"], env)
    assert.ok(rep.tokens_in == null, "record-report reports null token totals when nothing was measured")
    assert.ok(rep.tokens_out == null)
    assert.ok(rep.cache_read == null)
    assert.ok(rep.cache_write == null)

    const summaryJson = runFleet(["summary", fleetVault, "--json"], env)
    assert.ok(summaryJson.total_tokens_in == null, "fleet summary JSON keeps unmeasured tokens null")
    assert.ok(summaryJson.total_tokens_out == null)
    assert.ok(summaryJson.total_tokens == null)
    assert.ok(summaryJson.cache_read == null, "fleet summary JSON keeps unmeasured cache null")
    assert.ok(summaryJson.cache_write == null)

    const mdRes = spawnSync("python3", [fleetPy, "summary", fleetVault, "--gc", gc], { encoding: "utf8", env })
    assert.equal(mdRes.status, 0, mdRes.stderr)
    assert.ok(mdRes.stdout.includes("n/a (unmeasured)"), "fleet summary renders n/a instead of 0")
    assert.ok(mdRes.stdout.includes("n/a / n/a"), "per-issue token columns render n/a")
    assert.ok(!mdRes.stdout.includes("{{"), "no unresolved template placeholders left")

    const clamped = runFleet([
      "record-report",
      fleetVault,
      "iss-null-1",
      fVault,
      "--session-id",
      "ses_clamped",
      "--status",
      "pr_open",
      "--tokens-in",
      "-42",
      "--tokens-out",
      "-7",
      "--duration-ms",
      "-100",
    ], env)
    assert.equal(clamped.tokens_in, 0, "record-report clamps negative tokens_in to 0")
    assert.equal(clamped.tokens_out, 0, "record-report clamps negative tokens_out to 0")
    assert.equal(clamped.duration_ms, 0, "record-report clamps negative duration_ms to 0")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("fleet.py paths links persistent XDG fleet & feature vaults and resolves record-report auto --gc", { skip: !hasTools }, () => {
  const orchPy = join(root, "scripts", "orch.py")
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rfleet-xdg-")))
  const repo = join(base, "repo")
  const dataDir = join(base, "rbuild-data")
  const env = { ...process.env, RBUILD_DATA_DIR: dataDir }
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
    git(["remote", "add", "origin", "https://github.com/oskarhane/fleet-demo.git"])
    writeFileSync(join(repo, "README.md"), "# demo\n")
    git(["add", "README.md"])
    git(["commit", "-m", "init"])

    const gc = realpathSync(join(repo, git(["rev-parse", "--git-common-dir"])))
    const fp = runFleet(["paths", "batch-xdg", "--gc", gc], env) as {
      repo_key: string
      fleet_vault: string
      fleet_dir: string
      shared: string
    }
    assert.equal(fp.repo_key, "github.com/oskarhane/fleet-demo")
    assert.equal(fp.fleet_vault, join(dataDir, "github.com", "oskarhane", "fleet-demo", "fleets", "batch-xdg", "vault"))
    assert.equal(fp.fleet_dir, join(gc, "rbuild", "_fleet", "batch-xdg"))

    const batchJson = join(base, "batch.json")
    writeFileSync(batchJson, JSON.stringify({ name: "batch-xdg", source: "github:oskarhane/fleet-demo", max_parallel: 4 }))
    runFleet(["init", fp.fleet_vault, batchJson], env)

    const issuesJson = join(base, "issues.json")
    writeFileSync(
      issuesJson,
      JSON.stringify([
        {
          external_id: "github:oskarhane/fleet-demo#7",
          tracker: "github",
          title: "Persistent vault linking",
          feature_slug: "persist-link",
        },
      ]),
    )
    runFleet(["ingest", fp.fleet_vault, gc, issuesJson], env)
    const claimed = runFleet(["claim-slots", fp.fleet_vault, "main"], env)
    assert.equal(claimed.claimed.length, 1)
    const expectedFeatureVault = join(dataDir, "github.com", "oskarhane", "fleet-demo", "features", "persist-link", "vault")
    assert.equal(claimed.claimed[0].feature_vault, expectedFeatureVault)

    // Child rbuild session creates the persistent XDG feature vault via orch.py fast-start
    const fsRes = spawnSync(
      "python3",
      [orchPy, "fast-start", "persist-link", "--external-id", "github:oskarhane/fleet-demo#7"],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(fsRes.status, 0, fsRes.stderr)
    const fsOut = JSON.parse(fsRes.stdout.trim()) as { vault: string; wt: string; ft: string }
    assert.equal(fsOut.vault, expectedFeatureVault)

    const ffRes = spawnSync(
      "python3",
      [orchPy, "fast-finish", fsOut.vault, "pass", "4200", "Green", "--model", "m1", "--harness", "opencode", "--tokens-in", "100", "--tokens-out", "25"],
      { cwd: repo, env, encoding: "utf8" },
    )
    assert.equal(ffRes.status, 0, ffRes.stderr)

    // Even after removing the ephemeral feature worktree, fleet record-report auto --gc resolves Issue.feature_vault cleanly
    spawnSync("git", ["worktree", "remove", "--force", fsOut.ft], { cwd: repo, encoding: "utf8" })
    rmSync(fsOut.wt, { recursive: true, force: true })
    assert.ok(!existsSync(fsOut.wt))
    assert.ok(existsSync(fsOut.vault))

    const rep = runFleet(
      ["record-report", fp.fleet_vault, claimed.claimed[0].name, "auto", "--gc", gc, "--session-id", "ses_7", "--status", "pr_open"],
      env,
    )
    assert.equal(rep.feature_vault, expectedFeatureVault)
    assert.equal(rep.tokens_in, 100)
    assert.equal(rep.tokens_out, 25)

    const summary = runFleet(["summary", fp.fleet_vault, "--gc", gc, "--json"], env) as {
      fleet_vault: string
      issues: Array<{ feature_slug: string; feature_vault: string }>
    }
    assert.equal(summary.fleet_vault, fp.fleet_vault)
    assert.equal(summary.issues[0].feature_vault, expectedFeatureVault)

    // Second fleet batch dedupes against the persistent XDG feature vault even though WT is deleted
    const fp2 = runFleet(["paths", "batch-xdg-2", "--gc", gc], env) as { fleet_vault: string }
    const batch2Json = join(base, "batch2.json")
    writeFileSync(batch2Json, JSON.stringify({ name: "batch-xdg-2", source: "github:oskarhane/fleet-demo", max_parallel: 4 }))
    runFleet(["init", fp2.fleet_vault, batch2Json], env)
    const ingest2 = runFleet(["ingest", fp2.fleet_vault, gc, issuesJson], env)
    assert.equal(ingest2.ingested, 0)
    assert.equal(ingest2.skipped.length, 1, "dedupes against persistent XDG feature vault after worktree deletion")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

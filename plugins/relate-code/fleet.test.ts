import assert from "node:assert"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

const runFleet = (args: string[]) => {
  const res = spawnSync("python3", [fleetPy, ...args], { encoding: "utf8" })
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
  const base = mkdtempSync(join(tmpdir(), "relate-code-fleet-"))
  const gc = join(base, "git-common")
  const fleetVault = join(gc, "relate-code", "_fleet", "batch-1", "vault")
  const existingVault = join(gc, "relate-code", "already-done", "vault")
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
    const initRes = runFleet(["init", fleetVault, batchJson])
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

    const ingestRes = runFleet(["ingest", fleetVault, gc, issuesJson])
    assert.equal(ingestRes.ingested, 3)
    assert.equal(ingestRes.skipped.length, 1)
    assert.equal(ingestRes.skipped[0].external_id, "linear:ENG-99")
    assert.equal(ingestRes.conflicts_added, 1, "ENG-101 and ENG-102 share src/auth prefix")

    const val = runRelate(fleetVault, readFileSync(join(cypherDir, "fleet-validate.cypher"), "utf8"), ["--read-only=live"])
    assert.deepEqual(val, [])

    const wave1 = runFleet(["claim-slots", fleetVault, "main"])
    assert.deepEqual(
      wave1.claimed.map((c: { external_id: string; base_branch: string }) => [c.external_id, c.base_branch]),
      [
        ["linear:ENG-101", "main"],
        ["github:org/repo#42", "main"],
      ],
      "conflicting ENG-102 held back while ENG-101 runs",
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
    runFleet(["update-issue", fleetVault, patch101])

    const wave2 = runFleet(["claim-slots", fleetVault, "main"])
    assert.equal(wave2.claimed.length, 1)
    assert.equal(wave2.claimed[0].external_id, "linear:ENG-102")
    assert.equal(wave2.claimed[0].base_branch, "oskar/auth-token-parser", "ENG-102 stacks onto ENG-101 PR branch")
    assert.equal(wave2.claimed[0].stacked_on, "linear-eng-101")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("fleet.py batches waiting_human questions, applies answers, and promotes/bootstraps _shared", { skip: !hasTools }, () => {
  const base = mkdtempSync(join(tmpdir(), "relate-code-fleet-qa-"))
  const gc = join(base, "git-common")
  const fleetVault = join(gc, "relate-code", "_fleet", "batch-qa", "vault")
  const f1Wt = join(gc, "relate-code", "api-rate-limit")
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
    runFleet(["init", fleetVault, batchJson])

    const issuesJson = join(base, "issues.json")
    writeFileSync(
      issuesJson,
      JSON.stringify([
        { external_id: "linear:ENG-200", tracker: "linear", title: "API rate limit", feature_slug: "api-rate-limit" },
      ]),
    )
    runFleet(["ingest", fleetVault, gc, issuesJson])
    runRelate(
      fleetVault,
      `MATCH (i:Issue {name: 'linear-eng-200'}) SET i.status = 'waiting_human' CREATE (s:Session {name: 'ses_200', backend: 'openchamber', status: 'parked', started_at: '2026-12-06T10:00:00Z'}) CREATE (i)-[:RAN_IN]->(s);`,
    )

    const collected = runFleet(["collect-questions", fleetVault, gc])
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
    const applied = runFleet(["apply-answers", fleetVault, gc, answersJson])
    assert.equal(applied.resumed[0].remaining_open, 0)
    assert.equal(applied.resumed[0].session_id, "ses_200")

    const fState = runRelate(f1Vault, readFileSync(join(cypherDir, "feature.cypher"), "utf8"), ["--read-only=live"])
    assert.equal(fState[0].status, "active", "feature flipped from waiting_human to active")
    assert.equal(fState[0].questions[0].answer, "token bucket")

    writeFileSync(join(f1Scripts, "fast-lint.sh"), "#!/bin/sh\necho ok\n")
    writeFileSync(join(f1Scripts, "repro-ticket-only.sh"), "#!/bin/sh\necho one-off\n")
    const promoted = runFleet(["promote-shared", f1Vault, f1Scripts, gc])
    assert.equal(promoted.scripts_promoted, 1, "only durable script promoted (one-off repro excluded)")
    assert.equal(promoted.notes_promoted, 4, "only durable notes promoted (ephemeral ADR note excluded)")

    const f2Wt = join(gc, "relate-code", "second-feature")
    const boot = runFleet(["bootstrap-shared", f2Wt, gc, "--paths", "src/exec/bar.ts", "--max-notes", "5"])
    assert.deepEqual(boot.scripts_copied, ["fast-lint.sh"])
    assert.equal(boot.shared_notes.length, 2, "only matching src/exec + non-tooling global note seeded; tooling & src/unrelated excluded")
    assert.equal(boot.shared_notes[0].scope, "src/exec", "path-scoped note ranks ahead of global")
    assert.ok(existsSync(join(f2Wt, "scripts", "fast-lint.sh")))
    assert.ok(!existsSync(join(f2Wt, "scripts", "repro-ticket-only.sh")))

    const distilled = runFleet(["distill-candidates", gc])
    assert.equal(distilled.scripts.length, 1)
    assert.equal(distilled.scripts[0].name, "fast-lint.sh")
    assert.equal(distilled.tooling_issues.length, 1, "Relate markdown vault codec note still surfaced in distill tooling_issues")
    assert.equal(distilled.repo_gotchas.length, 3, "repo gotchas kept separate from external tooling issues")

    const archived1 = runFleet(["archive-feature", f1Vault, gc])
    assert.equal(archived1.archived, "api-rate-limit")
    assert.equal(archived1.decisions, 1)
    runFleet(["archive-feature", f1Vault, gc])
    const historyLines = readFileSync(join(gc, "relate-code", "_shared", "history.jsonl"), "utf8")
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

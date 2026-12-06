#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const cypherDir = join(pluginRoot, "cypher")

const sleepMs = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const runGit = (args, cwd) => {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (res.error) throw res.error
  return { status: res.status ?? 1, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() }
}

const runRelate = (vault, { readOnly = false, params = {}, fetchParams = {}, sql }) => {
  const args = ["query", "--database", vault, "--mode", "jsonl"]
  if (readOnly) args.push("--read-only=live")
  for (const [k, v] of Object.entries(params)) {
    args.push("--param", `${k}=${JSON.stringify(v)}`)
  }
  for (const [k, p] of Object.entries(fetchParams)) {
    args.push("--fetch-params", `${k}=${p}`)
  }

  for (let attempt = 1; ; attempt++) {
    const res = spawnSync("relate", args, { input: sql, encoding: "utf8" })
    if (res.error) throw res.error
    const status = res.status ?? 1
    if (status === 5 && !readOnly && attempt < 5) {
      sleepMs(200 + Math.floor(Math.random() * 700))
      continue
    }
    const stdout = (res.stdout ?? "").trim()
    const rows =
      status === 0 && stdout
        ? stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : []
    return { status, stdout, stderr: (res.stderr ?? "").trim(), rows }
  }
}

const listWorktreesByBranch = (cwd) => {
  const res = runGit(["worktree", "list", "--porcelain"], cwd)
  if (res.status !== 0) throw new Error(`git worktree list failed: ${res.stderr}`)
  const map = new Map()
  let currentPath = null
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim()
    } else if (line.startsWith("branch refs/heads/") && currentPath) {
      map.set(line.slice("branch refs/heads/".length).trim(), currentPath)
    } else if (line === "") {
      currentPath = null
    }
  }
  return map
}

const cmdWorktrees = (args) => {
  const [wt, baseBranch, ...slugs] = args
  if (!wt || !baseBranch || slugs.length === 0) {
    throw new Error("usage: orch.mjs worktrees <WT> <BRANCH> <slug1> [slug2 ...]")
  }
  const wtAbs = resolve(wt)
  const feature = basename(wtAbs)
  const existing = listWorktreesByBranch(process.cwd())
  const out = []

  for (const slug of slugs) {
    const branch = `relate-code/${feature}/${slug}`
    const activePath = existing.get(branch)
    if (activePath) {
      out.push({ slug, branch, worktree: activePath, reused: true })
      continue
    }
    const target = join(wtAbs, slug)
    const hasRef = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0
    const addArgs = hasRef
      ? ["worktree", "add", target, branch]
      : ["worktree", "add", target, "-b", branch, baseBranch]
    const added = runGit(addArgs)
    if (added.status !== 0) throw new Error(`git worktree add failed for ${slug}: ${added.stderr}`)
    out.push({ slug, branch, worktree: target, reused: false })
  }
  console.log(JSON.stringify(out))
}

const matchesScope = (filePath, allowed) =>
  allowed.some((prefix) => filePath === prefix || filePath.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`) || filePath.startsWith(prefix))

const cmdAutoGate = (args) => {
  const [vault, inbox, branch, slug, worktree] = args
  if (!vault || !inbox || !branch || !slug) {
    throw new Error("usage: orch.mjs auto-gate <VAULT> <INBOX> <BRANCH> <slug> [worktree]")
  }
  const resultFile = join(inbox, `${slug}.json`)
  const reasons = []
  let changedFiles = []

  if (!existsSync(resultFile) || statSync(resultFile).size === 0) {
    console.log(JSON.stringify({ slug, ok: false, reasons: [`missing result file ${resultFile}`], changed_files: [] }))
    return
  }

  const checkSql = readFileSync(join(cypherDir, "check-result.cypher"), "utf8")
  const check = runRelate(vault, {
    readOnly: true,
    params: { slug },
    fetchParams: { result: resultFile },
    sql: checkSql,
  })
  if (check.status !== 0 || check.rows.length === 0) {
    reasons.push(`check-result failed: ${check.stderr || "no matching task"}`)
  } else {
    const row = check.rows[0]
    for (const k of row.missing_outputs ?? []) reasons.push(`missing output value: ${k}`)
    for (const k of row.invalid_outputs ?? []) reasons.push(`invalid output value: ${k}`)
    for (const k of row.unknown_outputs ?? []) reasons.push(`unknown output: ${k}`)
  }

  if (worktree) {
    const diff = runGit(["-C", worktree, "diff", "--name-only", `${branch}...HEAD`])
    if (diff.status !== 0) {
      reasons.push(`git diff failed: ${diff.stderr}`)
    } else {
      changedFiles = diff.stdout ? diff.stdout.split("\n").filter(Boolean) : []
      const pathQuery = runRelate(vault, {
        readOnly: true,
        params: { slug },
        sql: "MATCH (n:Task {slug: $slug}) RETURN coalesce(n.paths, []) AS paths;",
      })
      const allowed = pathQuery.rows[0]?.paths ?? []
      if (allowed.length > 0) {
        for (const f of changedFiles) {
          if (!matchesScope(f, allowed)) reasons.push(`out-of-scope change: ${f}`)
        }
      }
    }
  }

  console.log(JSON.stringify({ slug, ok: reasons.length === 0, reasons, changed_files: changedFiles }))
}

const cmdLandAndRecord = (args) => {
  const positional = []
  let worktree = null
  let noMerge = false
  let dropWorktree = false

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--worktree") {
      worktree = args[++i]
    } else if (args[i] === "--no-merge") {
      noMerge = true
    } else if (args[i] === "--drop-worktree") {
      dropWorktree = true
    } else {
      positional.push(args[i])
    }
  }

  const [vault, inbox, ft, wt, branch, slug, verdictFile] = positional
  if (!vault || !inbox || !ft || !wt || !branch || !slug || !verdictFile) {
    throw new Error(
      "usage: orch.mjs land-and-record <VAULT> <INBOX> <FT> <WT> <BRANCH> <slug> <verdict-json-file> [--worktree <path>] [--no-merge] [--drop-worktree]",
    )
  }

  const feature = basename(resolve(wt))
  const taskBranch = `relate-code/${feature}/${slug}`
  const verdict = JSON.parse(readFileSync(verdictFile, "utf8"))
  const resultFile = join(inbox, `${slug}.json`)
  const hasResult = existsSync(resultFile) && statSync(resultFile).size > 0

  let preMergeHead = null
  let merged = false
  let rolledBack = false
  let conflictFiles = []

  if (verdict.verdict === "pass" && !noMerge) {
    const head = runGit(["-C", ft, "rev-parse", "HEAD"])
    if (head.status !== 0) throw new Error(`git rev-parse HEAD failed: ${head.stderr}`)
    preMergeHead = head.stdout

    const merge = runGit(["-C", ft, "merge", "--no-ff", taskBranch])
    if (merge.status === 0) {
      merged = true
    } else {
      const conflicts = runGit(["-C", ft, "diff", "--name-only", "--diff-filter=U"])
      conflictFiles = conflicts.stdout ? conflicts.stdout.split("\n").filter(Boolean) : []
      runGit(["-C", ft, "merge", "--abort"])
      verdict.verdict = "fail"
      verdict.failed_criteria = [
        ...(verdict.failed_criteria ?? []),
        `merge conflict with ${branch} in ${conflictFiles.join(", ") || "unknown files"} — rebase ${taskBranch} onto ${branch} and resolve`,
      ]
      if (!verdict.next_status) verdict.next_status = "pending"
    }
  }

  const recordSql = readFileSync(join(cypherDir, "record.cypher"), "utf8")
  const recordOpts = hasResult
    ? { params: { verdict }, fetchParams: { result: resultFile }, sql: recordSql }
    : { params: { verdict, result: {} }, sql: recordSql }

  const rec = runRelate(vault, recordOpts)
  const row = rec.rows[0]

  if (merged && (rec.status !== 0 || !row?.completed)) {
    const reset = runGit(["-C", ft, "reset", "--hard", preMergeHead])
    if (reset.status !== 0) throw new Error(`rollback reset failed: ${reset.stderr}`)
    merged = false
    rolledBack = true
  }

  if (rec.status !== 0 || !row) {
    throw new Error(`record.cypher failed (exit ${rec.status}): ${rec.stderr || "no matching in_progress task"}`)
  }

  for (const f of [resultFile, `${resultFile}.tmp`]) {
    if (existsSync(f)) rmSync(f, { force: true })
  }
  if (resolve(verdictFile).startsWith(resolve(inbox))) {
    rmSync(verdictFile, { force: true })
  }

  const shouldDrop = Boolean(worktree) && (row.completed || row.status === "failed" || row.status === "cancelled" || dropWorktree)
  if (shouldDrop) {
    runGit(["worktree", "remove", "--force", worktree])
    runGit(["branch", row.completed ? "-d" : "-D", taskBranch])
  }

  console.log(
    JSON.stringify({
      slug: row.slug,
      attempt: row.attempt,
      verdict: row.verdict,
      completed: row.completed,
      status: row.status,
      merged,
      rolled_back: rolledBack,
      conflict_files: conflictFiles,
      missing_outputs: row.missing_outputs,
      invalid_outputs: row.invalid_outputs,
    }),
  )
}

const [cmd, ...rest] = process.argv.slice(2)
try {
  if (cmd === "worktrees") cmdWorktrees(rest)
  else if (cmd === "auto-gate") cmdAutoGate(rest)
  else if (cmd === "land-and-record") cmdLandAndRecord(rest)
  else throw new Error("usage: orch.mjs <worktrees|auto-gate|land-and-record> ...")
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}

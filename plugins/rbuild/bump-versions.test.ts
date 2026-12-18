import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const script = join(root, "scripts", "bump-versions.mjs")

assert.ok(existsSync(script), `missing ${script}`)

const packageJsonText = (version: string) => `{
  "name": "@oskars.ai/rbuild-opencode",
  "version": "${version}",
  "type": "module",
  "keywords": ["rbuild", "rfleet"]
}
`

const pluginJsonText = (version: string) => `{
  "name": "rbuild",
  "version": "${version}",
  "description": "fixture standing in for .claude-plugin/plugin.json"
}
`

const withFixtures = (packageVersion: string, pluginVersion: string, fn: (paths: { packageJson: string; pluginJson: string }) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "rbuild-bump-"))
  try {
    const packageJson = join(dir, "package.json")
    const pluginJson = join(dir, "plugin.json")
    writeFileSync(packageJson, packageJsonText(packageVersion))
    writeFileSync(pluginJson, pluginJsonText(pluginVersion))
    fn({ packageJson, pluginJson })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const bump = (level: string, packageJson: string, pluginJson: string) =>
  spawnSync(
    process.execPath,
    ["scripts/bump-versions.mjs", level, "--package-json", packageJson, "--plugin-json", pluginJson],
    { cwd: root, encoding: "utf8" },
  )

test("rbuild bump-versions: patch, minor and major bump both manifests in lockstep", () => {
  for (const [level, expected] of [
    ["patch", "0.1.1"],
    ["minor", "0.2.0"],
    ["major", "1.0.0"],
  ] as const) {
    withFixtures("0.1.0", "0.1.0", ({ packageJson, pluginJson }) => {
      const r = bump(level, packageJson, pluginJson)
      assert.equal(r.status, 0, `${level}: bump failed: ${r.stderr}`)
      assert.equal(r.stdout, `${expected}\n`, `${level}: stdout is exact semver`)
      assert.equal(readFileSync(packageJson, "utf8"), packageJsonText(expected))
      assert.equal(readFileSync(pluginJson, "utf8"), pluginJsonText(expected))
    })
  }
})

test("rbuild bump-versions: disagreeing manifests exit nonzero without rewriting", () => {
  withFixtures("0.1.0", "0.0.9", ({ packageJson, pluginJson }) => {
    const before = [readFileSync(packageJson, "utf8"), readFileSync(pluginJson, "utf8")]
    const r = bump("patch", packageJson, pluginJson)
    assert.notEqual(r.status, 0)
    assert.ok(r.stderr.includes(packageJson))
    assert.ok(r.stderr.includes(pluginJson))
    assert.equal(readFileSync(packageJson, "utf8"), before[0])
    assert.equal(readFileSync(pluginJson, "utf8"), before[1])
  })
})

test("rbuild bump-versions: unknown level rejected with usage", () => {
  withFixtures("0.1.0", "0.1.0", ({ packageJson, pluginJson }) => {
    const before = [readFileSync(packageJson, "utf8"), readFileSync(pluginJson, "utf8")]
    const r = bump("premajor", packageJson, pluginJson)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /usage: node scripts\/bump-versions\.mjs/)
    assert.equal(readFileSync(packageJson, "utf8"), before[0])
    assert.equal(readFileSync(pluginJson, "utf8"), before[1])
  })
})

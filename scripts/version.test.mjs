import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "vitest"
import { checkVersions, isValidVersion, setVersions } from "./version.mjs"

const roots = []

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "wfxm-version-"))
  roots.push(root)
  mkdirSync(join(root, "packages/domain"), { recursive: true })
  writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n')
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "root", version: "0.1.0-rc.1", private: true }, null, 2) + "\n",
  )
  writeFileSync(
    join(root, "packages/domain/package.json"),
    JSON.stringify({ name: "@example/domain", version: "0.1.0-rc.1" }, null, 2) + "\n",
  )
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("接受稳定版和 prerelease，拒绝非法 semver", () => {
  assert.equal(isValidVersion("0.1.0"), true)
  assert.equal(isValidVersion("0.1.0-rc.1"), true)
  assert.equal(isValidVersion("1.2.3-beta.2+build"), false)
  assert.equal(isValidVersion("v0.1.0"), false)
  assert.equal(isValidVersion("0.1"), false)
  assert.equal(isValidVersion("01.0.0"), false)
})

test("检查所有 workspace 与根版本一致", () => {
  const root = fixture()
  assert.equal(checkVersions(root).ok, true)
  const manifestPath = join(root, "packages/domain/package.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  manifest.version = "0.0.1"
  writeFileSync(manifestPath, JSON.stringify(manifest))

  const result = checkVersions(root)
  assert.equal(result.ok, false)
  assert.match(result.errors.join("\n"), /@example\/domain@0\.0\.1/)
  assert.equal(checkVersions(root, "0.1.0-rc.2").ok, false)
})

test("批量设置版本并保留包的其他字段", () => {
  const root = fixture()
  const changed = setVersions(root, "0.1.0-rc.2")
  assert.equal(changed.length, 2)
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const domainManifest = JSON.parse(
    readFileSync(join(root, "packages/domain/package.json"), "utf8"),
  )
  assert.equal(rootManifest.private, true)
  assert.equal(rootManifest.version, "0.1.0-rc.2")
  assert.equal(domainManifest.name, "@example/domain")
  assert.equal(domainManifest.version, "0.1.0-rc.2")
  assert.throws(() => setVersions(root, "latest"), /非法版本号/)
})

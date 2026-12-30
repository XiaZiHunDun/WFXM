import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { verifyReleaseAssets } from "./verify-release-assets.mjs"

function fixture(version = "0.1.0-rc.1") {
  const dir = mkdtempSync(join(tmpdir(), "wfxm-release-assets-"))
  const pkgDir = join(dir, "pkg", "package")
  mkdirSync(join(pkgDir, "migrations"), { recursive: true })
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "wfxm", version, engines: { node: ">=22 <23" } }),
  )
  writeFileSync(join(pkgDir, "index.js"), "// bundled\n")
  writeFileSync(join(pkgDir, "pglite.wasm"), "wasm")
  writeFileSync(join(pkgDir, "pglite.data"), "data")
  writeFileSync(join(pkgDir, "initdb.wasm"), "initdb-wasm")
  writeFileSync(join(pkgDir, "migrations", "0001_initial.sql"), "select 1;")
  execFileSync("tar", ["-czf", join(dir, `wfxm-${version}.tgz`), "-C", join(dir, "pkg"), "package"])
  const tarball = join(dir, `wfxm-${version}.tgz`)
  writeFileSync(join(dir, "wfxm.tgz"), readFileSync(tarball))
  writeFileSync(
    join(dir, "install.sh"),
    `#!/usr/bin/env bash\nDEFAULT_RELEASE_TAG="v${version}"\n# fixture\n`,
  )
  writeFileSync(join(dir, "env.example"), "# fixture\n")
  writeFileSync(
    join(dir, "sbom-cyclonedx.json"),
    JSON.stringify({
      bomFormat: "CycloneDX",
      specVersion: "1.6",
      metadata: { component: { name: "wfxm", version } },
      components: [{ name: "node", version: "22.0.0" }],
    }),
  )
  const digest = createHash("sha256").update(readFileSync(tarball)).digest("hex")
  writeFileSync(dir + "/SHA256SUMS", `${digest}  wfxm-${version}.tgz\n${digest}  wfxm.tgz\n`)
  return dir
}

test("verifies matching release tarballs, checksums and package metadata", () => {
  const dir = fixture()
  const result = verifyReleaseAssets(dir, "v0.1.0-rc.1")
  assert.deepEqual(result.verified, [
    "wfxm-0.1.0-rc.1.tgz",
    "wfxm.tgz",
    "install.sh",
    "sbom-cyclonedx.json",
  ])
  assert.equal(result.packageVersion, "0.1.0-rc.1")
})

test("rejects a tampered checksum", () => {
  const dir = fixture()
  writeFileSync(
    join(dir, "SHA256SUMS"),
    `${"0".repeat(64)}  wfxm-0.1.0-rc.1.tgz\n${"0".repeat(64)}  wfxm.tgz\n`,
  )
  assert.throws(() => verifyReleaseAssets(dir, "v0.1.0-rc.1"), /SHA256 mismatch/)
})

test("accepts a prerelease without the stable alias", () => {
  const dir = fixture()
  unlinkSync(join(dir, "wfxm.tgz"))
  const digest = createHash("sha256")
    .update(readFileSync(join(dir, "wfxm-0.1.0-rc.1.tgz")))
    .digest("hex")
  writeFileSync(join(dir, "SHA256SUMS"), `${digest}  wfxm-0.1.0-rc.1.tgz\n`)
  const result = verifyReleaseAssets(dir, "v0.1.0-rc.1")
  assert.deepEqual(result.verified, ["wfxm-0.1.0-rc.1.tgz", "install.sh", "sbom-cyclonedx.json"])
})

test("rejects a stable release without the stable alias", () => {
  const dir = fixture("0.2.0")
  unlinkSync(join(dir, "wfxm.tgz"))
  const digest = createHash("sha256")
    .update(readFileSync(join(dir, "wfxm-0.2.0.tgz")))
    .digest("hex")
  writeFileSync(join(dir, "SHA256SUMS"), `${digest}  wfxm-0.2.0.tgz\n`)
  assert.throws(() => verifyReleaseAssets(dir, "v0.2.0"), /missing release asset: wfxm.tgz/)
})

test("rejects a manifest with a mismatched asset hash", () => {
  const dir = fixture()
  writeFileSync(
    join(dir, "release-manifest.json"),
    JSON.stringify({
      tag: "v0.1.0-rc.1",
      version: "0.1.0-rc.1",
      assets: { "wfxm-0.1.0-rc.1.tgz": "0".repeat(64) },
    }),
  )
  assert.throws(() => verifyReleaseAssets(dir, "v0.1.0-rc.1"), /manifest hash mismatch/)
})

test("rejects an unrendered install.sh", () => {
  const dir = fixture()
  writeFileSync(join(dir, "install.sh"), 'DEFAULT_RELEASE_TAG="__WFXM_RELEASE_TAG__"\n')
  assert.throws(() => verifyReleaseAssets(dir, "v0.1.0-rc.1"), /release tag/)
})

test("rejects a missing or empty SBOM", () => {
  const dir = fixture()
  unlinkSync(join(dir, "sbom-cyclonedx.json"))
  assert.throws(() => verifyReleaseAssets(dir, "v0.1.0-rc.1"), /missing release asset: sbom/)
  const second = fixture()
  writeFileSync(
    join(second, "sbom-cyclonedx.json"),
    JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.6", components: [] }),
  )
  assert.throws(() => verifyReleaseAssets(second, "v0.1.0-rc.1"), /no components/)
})

test("rejects tag/package version mismatch", () => {
  const dir = fixture("0.1.0-rc.2")
  const source = join(dir, "wfxm-0.1.0-rc.2.tgz")
  writeFileSync(join(dir, "wfxm-0.1.0-rc.1.tgz"), readFileSync(source))
  const digest = createHash("sha256").update(readFileSync(source)).digest("hex")
  writeFileSync(join(dir, "SHA256SUMS"), `${digest}  wfxm-0.1.0-rc.1.tgz\n${digest}  wfxm.tgz\n`)
  writeFileSync(join(dir, "install.sh"), 'DEFAULT_RELEASE_TAG="v0.1.0-rc.1"\n')
  assert.throws(() => verifyReleaseAssets(dir, "v0.1.0-rc.1"), /tarball version/)
})

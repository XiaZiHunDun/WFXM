#!/usr/bin/env node
/**
 * Verify downloaded WFXM GitHub Release assets without publishing anything.
 *
 * Usage:
 *   node scripts/verify-release-assets.mjs <release-dir> v0.1.0-rc.1
 *
 * The check is intentionally offline: pass the directory containing the
 * downloaded tarballs, SHA256SUMS, install.sh, docker-compose.yml and .env.example.
 * It never prints env values or contacts model providers.
 */
import { createHash } from "node:crypto"
import { readFileSync, existsSync, statSync } from "node:fs"
import { resolve, join, basename } from "node:path"
import { execFileSync } from "node:child_process"

function fail(message) {
  throw new Error(message)
}

function parseArgs(argv) {
  const [directoryArg, tag] = argv
  if (!directoryArg || !tag || !/^v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?$/.test(tag)) {
    fail("usage: verify-release-assets.mjs <release-dir> vX.Y.Z[-prerelease]")
  }
  return { directory: resolve(directoryArg), version: tag.slice(1), tag }
}

function parseChecksums(text) {
  const rows = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i)
    if (!match) fail(`invalid SHA256SUMS row: ${line.slice(0, 120)}`)
    rows.set(basename(match[2]), match[1].toLowerCase())
  }
  return rows
}

export function verifyReleaseAssets(directory, tag) {
  const { version } = parseArgs([directory, tag])
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    fail(`release directory not found: ${directory}`)
  }
  const versioned = `wfxm-${version}.tgz`
  const required = [
    versioned,
    "wfxm.tgz",
    "SHA256SUMS",
    "install.sh",
    "docker-compose.yml",
    ".env.example",
    "sbom-cyclonedx.json",
  ]
  for (const name of required) {
    if (!existsSync(join(directory, name))) fail(`missing release asset: ${name}`)
  }
  const expected = parseChecksums(readFileSync(join(directory, "SHA256SUMS"), "utf8"))
  const results = []
  for (const name of [versioned, "wfxm.tgz"]) {
    const actual = createHash("sha256")
      .update(readFileSync(join(directory, name)))
      .digest("hex")
    if (expected.get(name) !== actual) fail(`SHA256 mismatch for ${name}`)
    results.push({ name, sha256: actual })
  }
  if (results[0].sha256 !== results[1].sha256) {
    fail("wfxm.tgz and versioned tarball must be identical release bytes")
  }
  const packageJson = execFileSync(
    "tar",
    ["-xOzf", join(directory, versioned), "package/package.json"],
    {
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    },
  )
  const pkg = JSON.parse(packageJson)
  if (pkg.version !== version) fail(`tarball version ${pkg.version} != expected ${version}`)
  if (pkg.engines?.node !== ">=22 <23")
    fail("tarball Node engine is not the supported Node 22 range")
  const entries = execFileSync("tar", ["-tzf", join(directory, versioned)], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  const entrySet = new Set(
    entries.split(/\r?\n/).map((entry) => entry.replace(/^\.\//, "").replace(/\/$/, "")),
  )
  for (const entry of [
    "package/index.js",
    "package/postgres.wasm",
    "package/postgres.data",
    "package/migrations/0001_initial.sql",
  ]) {
    if (!entrySet.has(entry)) fail(`tarball missing required runtime entry: ${entry}`)
  }
  const sbom = JSON.parse(readFileSync(join(directory, "sbom-cyclonedx.json"), "utf8"))
  if (sbom.bomFormat !== "CycloneDX" || typeof sbom.specVersion !== "string") {
    fail("SBOM is not a CycloneDX document")
  }
  if (!Array.isArray(sbom.components) || sbom.components.length === 0) {
    fail("SBOM contains no components")
  }
  const roots = [sbom.metadata?.component, ...sbom.components].filter(
    (component) =>
      component && ["butler-v5", "wfxm"].includes(String(component.name ?? "").toLowerCase()),
  )
  for (const component of roots) {
    if (component.version && component.version !== version) {
      fail(`SBOM component ${component.name} version ${component.version} != ${version}`)
    }
  }
  return {
    tag,
    version,
    verified: [...results.map((row) => row.name), "sbom-cyclonedx.json"],
    packageVersion: pkg.version,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { directory, tag } = parseArgs(process.argv.slice(2))
    console.log(JSON.stringify(verifyReleaseAssets(directory, tag), null, 2))
  } catch (error) {
    console.error(
      `release asset verification failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }
}

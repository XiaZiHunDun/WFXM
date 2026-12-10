#!/usr/bin/env node
/**
 * Build the complete GitHub Release asset set from the current checkout.
 *
 * Usage:
 *   node scripts/package-release.mjs [--tag vX.Y.Z] [--out release-assets] [--no-build]
 *
 * Output:
 *   wfxm-<version>.tgz       versioned package
 *   wfxm.tgz                 stable-only alias (absent for prereleases)
 *   SHA256SUMS               checksums for the tarballs above
 *   install.sh               installer rendered with the release tag
 *   env.example              safe onboarding template (GitHub renames dotfiles)
 *   release-manifest.json    version/commit/asset hashes
 *
 * Local and CI both use this script, so the uploaded assets are reproducible.
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const TARBALL_PATTERN = /^wfxm-.*\.tgz$/
const FIXED_ASSETS = [
  "wfxm.tgz",
  "SHA256SUMS",
  "install.sh",
  "env.example",
  ".env.example",
  "release-manifest.json",
]

function fail(message) {
  throw new Error(message)
}

function parseArgs(argv) {
  let tag = ""
  let out = join(ROOT, "release-assets")
  let build = true
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--") {
      // pnpm run 会把分隔符原样传给脚本。
      continue
    }
    if (arg === "--tag") {
      tag = argv[++i] ?? ""
    } else if (arg === "--out") {
      const value = argv[++i]
      if (!value) fail("--out requires a directory")
      out = resolve(process.cwd(), value)
    } else if (arg === "--no-build") {
      build = false
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: package-release.mjs [--tag vX.Y.Z] [--out <dir>] [--no-build]")
      process.exit(0)
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  const version = tag === "" ? rootPkg.version : tag.replace(/^v/, "")
  const normalizedTag = tag === "" ? `v${rootPkg.version}` : tag.startsWith("v") ? tag : `v${tag}`
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(normalizedTag)) {
    fail(`tag must match vX.Y.Z[-prerelease]: ${normalizedTag}`)
  }
  if (version !== rootPkg.version) {
    fail(`tag version ${version} != root package version ${rootPkg.version}`)
  }
  return { tag: normalizedTag, version, out, build }
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function cleanOutput(directory) {
  mkdirSync(directory, { recursive: true })
  for (const name of readdirSync(directory)) {
    if (TARBALL_PATTERN.test(name) || FIXED_ASSETS.includes(name)) {
      rmSync(join(directory, name), { recursive: true, force: true })
    }
  }
}

function pack(version, out) {
  const cliDist = join(ROOT, "cli/dist")
  const distPkgPath = join(cliDist, "package.json")
  if (!existsSync(distPkgPath)) fail("cli/dist/package.json is missing; run pnpm build first")
  const distPkg = JSON.parse(readFileSync(distPkgPath, "utf8"))
  if (distPkg.version !== version) {
    fail(`cli/dist package version ${distPkg.version} != release version ${version}`)
  }
  if (distPkg.engines?.node !== ">=22 <23") {
    fail("cli/dist package Node engine is not the supported Node 22 range")
  }

  const packed = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], {
    cwd: cliDist,
    encoding: "utf8",
  })
    .trim()
    .split(/\r?\n/)
    .pop()
  if (!packed) fail("npm pack produced no tarball name")
  const expected = `wfxm-${version}.tgz`
  const packedPath = join(out, packed)
  const versionedPath = join(out, expected)
  if (basename(packed) !== expected) {
    rmSync(versionedPath, { force: true })
    renameSync(packedPath, versionedPath)
  }
  return versionedPath
}

function renderInstall(tag, out) {
  const template = readFileSync(join(ROOT, "scripts/install.sh"), "utf8")
  if (!template.includes("__WFXM_RELEASE_TAG__")) {
    fail("scripts/install.sh is missing the __WFXM_RELEASE_TAG__ placeholder")
  }
  const rendered = template.replaceAll("__WFXM_RELEASE_TAG__", tag)
  const target = join(out, "install.sh")
  writeFileSync(target, rendered, { mode: 0o755 })
  chmodSync(target, 0o755)
  return target
}

function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()
  } catch {
    return null
  }
}

function main() {
  const { tag, version, out, build } = parseArgs(process.argv.slice(2))

  execFileSync("node", [join(ROOT, "scripts/version.mjs"), "--check", version], {
    cwd: ROOT,
    stdio: "inherit",
  })
  if (build) {
    execFileSync("pnpm", ["build"], { cwd: ROOT, stdio: "inherit" })
  }

  cleanOutput(out)
  const versionedPath = pack(version, out)
  const stable = !version.includes("-")
  const aliasPath = join(out, "wfxm.tgz")
  if (stable) {
    copyFileSync(versionedPath, aliasPath)
  } else {
    rmSync(aliasPath, { force: true })
  }

  const checksumRows = [`${sha256(versionedPath)}  ${basename(versionedPath)}`]
  if (stable) checksumRows.push(`${sha256(aliasPath)}  wfxm.tgz`)
  writeFileSync(join(out, "SHA256SUMS"), `${checksumRows.join("\n")}\n`)

  const installPath = renderInstall(tag, out)
  // GitHub Release 会把以点开头的资产改名为 default.env.example，因此发布资产
  // 显式使用 env.example；仓库内的引导模板仍然是 .env.example。
  copyFileSync(join(ROOT, ".env.example"), join(out, "env.example"))

  const assetNames = [
    basename(versionedPath),
    ...(stable ? ["wfxm.tgz"] : []),
    "install.sh",
    "env.example",
  ]
  const assets = Object.fromEntries(assetNames.map((name) => [name, sha256(join(out, name))]))
  const manifest = {
    tag,
    version,
    stable,
    commit: gitCommit(),
    node: ">=22 <23",
    createdAt: new Date().toISOString(),
    assets,
  }
  writeFileSync(join(out, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)

  console.log(
    JSON.stringify(
      {
        tag,
        version,
        stable,
        out,
        assets: Object.keys(assets),
        install: installPath,
      },
      null,
      2,
    ),
  )
}

try {
  main()
} catch (error) {
  console.error(`package-release failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

#!/usr/bin/env node
/**
 * 统一 monorepo 版本源。
 *
 * 用法：
 *   node scripts/version.mjs --check [expected-version]
 *   node scripts/version.mjs --set <version>
 *
 * 只修改 workspace package.json 的 version 字段，保留其余 JSON 内容。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?$/

export function isValidVersion(version) {
  return typeof version === "string" && VERSION_PATTERN.test(version)
}

function workspacePatterns(root) {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8")
  return [...yaml.matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/gm)].map((match) => match[1])
}

function packageJsonPaths(root) {
  const paths = new Set([join(root, "package.json")])
  for (const pattern of workspacePatterns(root)) {
    if (!pattern.endsWith("/*")) {
      paths.add(join(root, pattern, "package.json"))
      continue
    }
    const parent = join(root, pattern.slice(0, -2))
    let entries = []
    try {
      entries = readdirSync(parent)
    } catch {
      continue
    }
    for (const entry of entries) {
      const directory = join(parent, entry)
      try {
        if (statSync(directory).isDirectory()) paths.add(join(directory, "package.json"))
      } catch {
        // 忽略失效的 workspace 条目，由 pnpm install 负责报告。
      }
    }
  }
  return [...paths]
    .filter((path) => {
      try {
        return statSync(path).isFile()
      } catch {
        return false
      }
    })
    .sort()
}

export function readWorkspaceVersions(root = ROOT) {
  return packageJsonPaths(root).map((path) => {
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    return {
      path,
      name: String(manifest.name ?? path),
      version: String(manifest.version ?? ""),
    }
  })
}

export function checkVersions(root = ROOT, expectedVersion) {
  const packages = readWorkspaceVersions(root)
  const errors = []
  if (expectedVersion !== undefined && !isValidVersion(expectedVersion)) {
    return { ok: false, packages, errors: [`非法版本号：${expectedVersion}`] }
  }
  const rootVersion = packages.find((item) => item.path === join(root, "package.json"))?.version
  if (!rootVersion || !isValidVersion(rootVersion)) {
    errors.push(`根 package.json 版本无效：${rootVersion ?? "<missing>"}`)
  }
  const expected = expectedVersion ?? rootVersion
  for (const item of packages) {
    if (item.version !== expected) {
      errors.push(`${item.name}@${item.version} 与期望版本 ${expected} 不一致`)
    }
  }
  return { ok: errors.length === 0, expected, packages, errors }
}

export function setVersions(root, version) {
  if (!isValidVersion(version)) throw new Error(`非法版本号：${version}`)
  const changed = []
  for (const path of packageJsonPaths(root)) {
    const raw = readFileSync(path, "utf8")
    const manifest = JSON.parse(raw)
    if (manifest.version === version) continue
    manifest.version = version
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
    changed.push(path)
  }
  return changed
}

function main(argv) {
  const [command, value] = argv
  if (command === "--check") {
    const result = checkVersions(ROOT, value)
    for (const error of result.errors) console.error(`ERROR: ${error}`)
    if (!result.ok) process.exit(1)
    console.log(`所有 ${result.packages.length} 个 workspace 包均为 ${result.expected}`)
    return
  }
  if (command === "--set" && value) {
    const changed = setVersions(ROOT, value)
    console.log(`版本已设置为 ${value}，更新 ${changed.length} 个 package.json`)
    return
  }
  console.error("用法：node scripts/version.mjs --check [version] | --set <version>")
  process.exit(2)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}

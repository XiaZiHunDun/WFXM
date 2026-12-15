#!/usr/bin/env node
/**
 * 用 git tag 在本地构建「上一个版本」的 Release 资产，供升级/回滚冒烟使用。
 *
 *   node scripts/deploy/build-tag-tarball.mjs v0.1.0-rc.28 .prev-assets
 *
 * 以前 CI 依赖 `gh release download` 拿 N-1：没有 release 时整段静默跳过，
 * 升级验证看起来是绿的。改成从 tag 现场构建后：
 *   - 不依赖 GitHub Release 是否存在、也不需要网络下载资产（仍需要 pnpm 装依赖）；
 *   - 本地一条命令就能复现「N-1 → N」的升级链路；
 *   - tag 不存在时明确失败，而不是跳过。
 *
 * 输出目录结构与 package-release 一致（wfxm-<version>.tgz + SHA256SUMS + ...）。
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

function usage() {
  console.error("usage: build-tag-tarball.mjs <git-tag> <out-dir>")
  process.exit(2)
}

const [tag, outArg] = process.argv.slice(2)
if (!tag || !outArg) usage()
const outDir = resolve(process.cwd(), outArg)

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" })
}

function tagExists(name) {
  try {
    execFileSync("git", ["-C", ROOT, "rev-parse", "--verify", `refs/tags/${name}`], {
      stdio: "ignore",
    })
    return true
  } catch {
    return false
  }
}

if (!tagExists(tag)) {
  console.error(`build-tag-tarball: tag not found: ${tag}（先 fetch tags，不要静默跳过升级验证）`)
  process.exit(1)
}

const worktree = mkdtempSync(join(tmpdir(), "wfxm-tag-build."))
let added = false
try {
  console.log(`build-tag-tarball: checking out ${tag} into ${worktree}`)
  run("git", ["-C", ROOT, "worktree", "add", "--detach", worktree, tag], ROOT)
  added = true
  console.log("build-tag-tarball: installing dependencies")
  // 优先用本机 store（CI 会缓存 ~/.local/share/pnpm/store），缺的再联网拉。
  run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], worktree)
  if (!existsSync(join(worktree, "scripts/package-release.mjs"))) {
    console.error(
      `build-tag-tarball: ${tag} has no scripts/package-release.mjs（版本太旧，无法构建资产）`,
    )
    process.exit(1)
  }
  console.log(`build-tag-tarball: packaging ${tag} -> ${outDir}`)
  run("node", ["scripts/package-release.mjs", "--out", outDir], worktree)
  console.log(`build-tag-tarball: PASS (${tag})`)
} finally {
  if (added) {
    try {
      run("git", ["-C", ROOT, "worktree", "remove", "--force", worktree], ROOT)
    } catch {
      rmSync(worktree, { recursive: true, force: true })
    }
  } else {
    rmSync(worktree, { recursive: true, force: true })
  }
}

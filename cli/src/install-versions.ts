/**
 * 版本目录（`<安装目录>/versions/`）相关：列已安装版本、算回滚目标、拼升级命令。
 *
 * 安装器只保留「当前 + 上一版」，所以回滚目标未必存在；这里的判定要能明确报错。
 */
import { readdirSync, readlinkSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { compareVersions } from "./update-check.js"

/** 去掉 `v` 前缀，统一成目录名形态。 */
export function normalizeVersionTag(value: string): string {
  return value.trim().replace(/^v/i, "")
}

/** 读取 `current` 软链指向的版本目录名。 */
export function readCurrentVersion(linkPath: string): string | undefined {
  try {
    const target = readlinkSync(linkPath)
    const name = basename(target)
    return name === "" ? undefined : normalizeVersionTag(name)
  } catch {
    return undefined
  }
}

/** 列出 versions/ 下的版本目录，按版本号升序。 */
export function listInstalledVersions(
  versionsDir: string,
  readDir: (path: string) => string[] = readdirSync,
  isDir: (path: string) => boolean = (path) => statSync(path).isDirectory(),
): string[] {
  let entries: string[]
  try {
    entries = readDir(versionsDir)
  } catch {
    return []
  }
  return entries
    .filter((name) => /^\d/.test(name))
    .filter((name) => {
      try {
        return isDir(join(versionsDir, name))
      } catch {
        return false
      }
    })
    .map(normalizeVersionTag)
    .sort(compareVersions)
}

export interface RollbackPlan {
  readonly ok: boolean
  readonly target?: string
  readonly reason?: string
}

/**
 * 回滚目标：默认取「比当前小的最大已安装版本」，没有更小的就退回其余最新一个。
 * 明确指定 `requested` 时只校验它存在且不同于当前。
 */
export function planRollback(
  versions: readonly string[],
  current: string | undefined,
  requested?: string,
): RollbackPlan {
  if (versions.length === 0) {
    return { ok: false, reason: "没有已安装版本：versions/ 为空或路径不对" }
  }
  if (requested !== undefined && requested.trim() !== "") {
    const wanted = normalizeVersionTag(requested)
    if (!versions.includes(wanted)) {
      return {
        ok: false,
        reason: `versions/ 里没有 ${wanted}；可选：${versions.join(", ")}`,
      }
    }
    if (wanted === current) return { ok: false, reason: `${wanted} 就是当前版本，无需回滚` }
    return { ok: true, target: wanted }
  }
  const others = versions.filter((version) => version !== current)
  if (others.length === 0) {
    return {
      ok: false,
      reason: `没有可回滚的版本：versions/ 里只有当前版本 ${current ?? "（未知）"}；可重新安装旧版本后再回滚`,
    }
  }
  const older = others.filter(
    (version) => current === undefined || compareVersions(version, current) < 0,
  )
  const pool = older.length > 0 ? older : others
  const target = pool.reduce((best, version) =>
    compareVersions(version, best) > 0 ? version : best,
  )
  return { ok: true, target }
}

/** 升级用安装器地址（下载对应 tag 的 install.sh，其内嵌默认 tag 天然对齐）。 */
export function installerUrl(repo: string, tag: string): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, "")
  return `https://github.com/${cleanRepo}/releases/download/${tag.trim()}/install.sh`
}

/**
 * 拉起「另一份代码」时的子进程环境：剔除 `BUTLER_VERSION`。
 * CLI 启动时会把自己的版本写进 process.env，子进程继承后会让新版本（升级）或
 * 旧版本（回滚）的服务报出 CLI 的版本号；剔除后服务按自己那份代码上报。
 */
export function childEnvWithoutVersion(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  delete copy["BUTLER_VERSION"]
  return copy
}

/** 安装器参数：原地升级、不重复跑向导。 */
export function buildInstallArgs(installDir: string): string[] {
  return ["--dir", installDir, "--no-setup"]
}

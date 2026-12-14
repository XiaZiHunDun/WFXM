/**
 * `wfxm update --check`：查 GitHub Releases 判断是否有新版本。
 *
 * 只做检查与提示，真正的升级仍走 install.sh（原地升级、配置与数据保留）。
 */
export interface ReleaseInfo {
  readonly tag: string
  readonly prerelease: boolean
  readonly htmlUrl?: string
}

/** 从 GitHub releases 列表里挑出「最新」的一条（跳过 draft，允许预发布）。 */
export function pickLatestRelease(payload: unknown): ReleaseInfo | undefined {
  if (!Array.isArray(payload)) return undefined
  for (const item of payload) {
    if (item === null || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    if (record["draft"] === true) continue
    const tag = typeof record["tag_name"] === "string" ? record["tag_name"].trim() : ""
    if (tag === "") continue
    return {
      tag,
      prerelease: record["prerelease"] === true,
      ...(typeof record["html_url"] === "string" ? { htmlUrl: record["html_url"] } : {}),
    }
  }
  return undefined
}

/** 版本号比较：基础段按数字、预发布后缀按段比较；返回 a-b 的符号。 */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): { base: number[]; pre: string[] } => {
    const trimmed = value.trim().replace(/^v/i, "")
    const [base = "", pre] = trimmed.split("-", 2) as [string, string | undefined]
    const nums = base
      .split(".")
      .map((part) => Number(part))
      .map((num) => (Number.isFinite(num) ? num : 0))
    return { base: nums, pre: pre === undefined ? [] : pre.split(".") }
  }
  const left = parse(a)
  const right = parse(b)
  const length = Math.max(left.base.length, right.base.length)
  for (let i = 0; i < length; i += 1) {
    const diff = (left.base[i] ?? 0) - (right.base[i] ?? 0)
    if (diff !== 0) return diff
  }
  // 正式版 > 预发布版
  if (left.pre.length === 0 && right.pre.length > 0) return 1
  if (right.pre.length === 0 && left.pre.length > 0) return -1
  const preLength = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < preLength; i += 1) {
    const a0 = left.pre[i]
    const b0 = right.pre[i]
    if (a0 === undefined) return -1
    if (b0 === undefined) return 1
    const aNum = Number(a0)
    const bNum = Number(b0)
    if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
      if (aNum !== bNum) return aNum - bNum
      continue
    }
    if (a0 !== b0) return a0 < b0 ? -1 : 1
  }
  return 0
}

export interface UpdateCheckResult {
  readonly current: string
  readonly latest?: ReleaseInfo
  readonly hasUpdate: boolean
}

export async function checkForUpdate(options: {
  readonly current: string
  readonly repo?: string
  readonly fetchImpl?: typeof fetch
}): Promise<UpdateCheckResult> {
  const repo = (options.repo ?? "XiaZiHunDun/WFXM").replace(/^\/+|\/+$/g, "")
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "wfxm-update-check" },
  })
  if (!response.ok) throw new Error(`查询 Releases 失败：HTTP ${response.status}`)
  const latest = pickLatestRelease(await response.json())
  if (latest === undefined) return { current: options.current, hasUpdate: false }
  return {
    current: options.current,
    latest,
    hasUpdate: compareVersions(latest.tag, options.current) > 0,
  }
}

/** 从当前 CLI 路径推断安装根目录（`<dir>/current/index.js` → `<dir>`）。 */
export function guessInstallDir(scriptPath: string | undefined): string | undefined {
  if (scriptPath === undefined || scriptPath.trim() === "") return undefined
  const parts = scriptPath.split("/")
  const index = parts.lastIndexOf("current")
  if (index <= 0) return undefined
  return parts.slice(0, index).join("/")
}

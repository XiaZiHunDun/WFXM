/**
 * env 文件的按键更新与原子写入。
 *
 * setup 只改动它负责的键：优先替换已有赋值，其次替换注释里的占位行，
 * 都不存在时追加到文件末尾；其余注释与顺序原样保留。
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

const ACTIVE_LINE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/
const COMMENTED_LINE = /^(\s*#\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/

function normalizeValue(value: string): string {
  // 单行 env 值；换行会破坏 dotenv 结构，直接折叠为空格。
  return value.replace(/[\r\n]+/g, " ").trim()
}

export function updateEnvContent(
  content: string,
  updates: Readonly<Record<string, string>>,
): string {
  const pending = new Map(
    Object.entries(updates).map(([key, value]) => [key, normalizeValue(value)]),
  )
  const lines = content === "" ? [] : content.replace(/\r\n/g, "\n").split("\n")

  const handled = new Set<string>()
  const out = lines.map((line) => {
    const match = ACTIVE_LINE.exec(line)
    if (!match) return line
    const key = match[2] ?? ""
    if (!pending.has(key)) return line
    handled.add(key)
    return `${match[1] ?? ""}${key}=${pending.get(key) ?? ""}`
  })
  for (const key of handled) pending.delete(key)

  for (let index = 0; index < out.length && pending.size > 0; index += 1) {
    const match = COMMENTED_LINE.exec(out[index] ?? "")
    if (!match) continue
    const key = match[2] ?? ""
    if (!pending.has(key)) continue
    out[index] = `${key}=${pending.get(key) ?? ""}`
    pending.delete(key)
  }

  if (pending.size > 0) {
    while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop()
    out.push("", "# 由 butler setup 更新")
    for (const [key, value] of pending) out.push(`${key}=${value}`)
  }

  // 原文件以换行结尾时 split 会产生一个空尾巴；不裁剪就会每次写入多一个空行。
  while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop()
  return `${out.join("\n")}\n`
}

/** 保留最近几份自动备份；手工命名的 env.bak-* 不在清理范围内。 */
const ENV_BACKUP_KEEP = 3
const ENV_BACKUP_NAME = /\.bak-\d{4}-\d{2}-\d{2}T[\d-]+Z$/

function pruneEnvBackups(envPath: string): void {
  const dir = dirname(envPath)
  const prefix = `${basename(envPath)}.bak-`
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  const backups = names
    .filter((name) => name.startsWith(prefix) && ENV_BACKUP_NAME.test(name))
    .sort()
  for (const name of backups.slice(0, Math.max(0, backups.length - ENV_BACKUP_KEEP))) {
    try {
      unlinkSync(join(dir, name))
    } catch {
      // 并发 setup 可能已删除同一份备份。
    }
  }
}

function backupEnvFile(envPath: string): string | undefined {
  if (!existsSync(envPath)) return undefined
  const backupPath = `${envPath}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`
  copyFileSync(envPath, backupPath)
  chmodSync(backupPath, 0o600)
  pruneEnvBackups(envPath)
  return backupPath
}

export interface EnvWriteResult {
  readonly backupPath?: string
}

/** 备份后用临时文件 + rename 原子替换，保持 600 权限。 */
export function writeEnvFileValues(
  envPath: string,
  updates: Readonly<Record<string, string>>,
): EnvWriteResult {
  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 })
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : ""
  const next = updateEnvContent(existing, updates)
  const backupPath = backupEnvFile(envPath)
  const tmpPath = `${envPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmpPath, next, { mode: 0o600 })
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, envPath)
  chmodSync(envPath, 0o600)
  return backupPath === undefined ? {} : { backupPath }
}

/** 把刚写入 env 的值同步到当前进程，供 doctor / 启动复用。 */
export function applyEnvValues(
  target: NodeJS.ProcessEnv,
  values: Readonly<Record<string, string>>,
): void {
  for (const [key, value] of Object.entries(values)) {
    if (value.trim() === "") delete target[key]
    else target[key] = value
  }
}

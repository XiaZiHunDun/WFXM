import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { resolveDataDir } from "./deploy-ops.js"

export type StopReason = "not-running" | "stale" | "not-butler" | "timeout"

export interface StopResult {
  readonly stopped: boolean
  readonly pid?: number
  readonly reason?: StopReason
}

export interface ButlerStatus {
  readonly running: boolean
  readonly pid?: number
  readonly pidFile: string
  readonly reason?: "stale" | "not-butler"
}

export interface StartDaemonResult {
  readonly pid: number
  readonly pidFile: string
  readonly logFile: string
}

export function resolvePidFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env["BUTLER_V5_PID_FILE"] ?? "").trim()
  if (explicit !== "") return explicit
  return join(dirname(resolveDataDir(env)), "butler.pid")
}

export function readPid(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined
  const pid = Number(readFileSync(pidFile, "utf8").trim())
  return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

export function writePidFile(pidFile: string): void {
  mkdirSync(dirname(pidFile), { recursive: true })
  writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })
}

export function removePidFile(pidFile: string): void {
  try {
    unlinkSync(pidFile)
  } catch {
    // A concurrent stop may have removed it already.
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function looksLikeButlerProcess(pid: number): boolean {
  // Linux exposes the full command line; other platforms fall back to trusting
  // the PID file because there is no portable equivalent.
  if (process.platform !== "linux") return true
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")
    return /butler|wfxm|index\.js/i.test(cmdline)
  } catch {
    return false
  }
}

export function getButlerStatus(env: NodeJS.ProcessEnv = process.env): ButlerStatus {
  const pidFile = resolvePidFile(env)
  const pid = readPid(pidFile)
  if (pid === undefined) return { running: false, pidFile }
  if (!isProcessAlive(pid)) {
    removePidFile(pidFile)
    return { running: false, pid, pidFile, reason: "stale" }
  }
  if (!looksLikeButlerProcess(pid)) return { running: false, pid, pidFile, reason: "not-butler" }
  return { running: true, pid, pidFile }
}

export async function stopButler(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
): Promise<StopResult> {
  const pidFile = resolvePidFile(env)
  const pid = readPid(pidFile)
  if (pid === undefined) return { stopped: false, reason: "not-running" }
  if (!isProcessAlive(pid)) {
    removePidFile(pidFile)
    return { stopped: false, pid, reason: "stale" }
  }
  if (!looksLikeButlerProcess(pid)) return { stopped: false, pid, reason: "not-butler" }

  try {
    process.kill(pid, "SIGTERM")
  } catch {
    removePidFile(pidFile)
    return { stopped: false, pid, reason: "not-running" }
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      removePidFile(pidFile)
      return { stopped: true, pid }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return { stopped: false, pid, reason: "timeout" }
}

/** 单份日志超过该大小就在启动前轮转，避免长期运行把磁盘写满。 */
export const LOG_ROTATE_BYTES = 10 * 1024 * 1024
export const LOG_ROTATE_KEEP = 2

/** 把超限日志改名为 .1，旧的 .1 顺延为 .2，超出保留份数的直接删除。 */
export function rotateLogFile(
  logFile: string,
  maxBytes = LOG_ROTATE_BYTES,
  keep = LOG_ROTATE_KEEP,
): string | undefined {
  if (!existsSync(logFile)) return undefined
  let size: number
  try {
    size = statSync(logFile).size
  } catch {
    return undefined
  }
  if (size < maxBytes) return undefined

  for (let index = keep; index >= 1; index -= 1) {
    const from = `${logFile}.${index}`
    if (!existsSync(from)) continue
    if (index === keep) {
      try {
        unlinkSync(from)
      } catch {
        // 删除失败时保留旧文件，最多多占一份空间。
      }
      continue
    }
    try {
      renameSync(from, `${logFile}.${index + 1}`)
    } catch {
      // 下一页已被并发写入方占用时跳过。
    }
  }
  try {
    renameSync(logFile, `${logFile}.1`)
  } catch {
    return undefined
  }
  return `${logFile}.1`
}

export function startButlerDaemon(
  env: NodeJS.ProcessEnv,
  options: { envFile?: string } = {},
): StartDaemonResult {
  const status = getButlerStatus(env)
  if (status.running) throw new Error(`wfxm is already running (pid ${status.pid})`)
  const entry = process.argv[1]
  if (!entry) throw new Error("cannot resolve the wfxm entrypoint")
  if (entry.endsWith(".ts"))
    throw new Error("--daemon requires the built CLI; run pnpm build first")

  const pidFile = resolvePidFile(env)
  const logFile = (env["BUTLER_V5_LOG_FILE"] ?? "").trim() || join(dirname(pidFile), "butler.log")
  mkdirSync(dirname(logFile), { recursive: true })
  rotateLogFile(logFile)
  const logFd = openSync(logFile, "a", 0o600)
  try {
    const args = ["start"]
    if (options.envFile) args.push("--env", options.envFile)
    const child = spawn(process.execPath, [entry, ...args], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env,
    })
    child.unref()
    if (!child.pid) throw new Error("failed to spawn wfxm start")
    return { pid: child.pid, pidFile, logFile }
  } finally {
    closeSync(logFd)
  }
}

export async function waitForHealth(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
): Promise<boolean> {
  const host = (env["HOST"] ?? "127.0.0.1").trim()
  const port = Number(env["PORT"] ?? 3000)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://${host}:${port}/health`, {
        signal: AbortSignal.timeout(1_000),
      })
      if (response.ok) return true
    } catch {
      // The server may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

export async function fetchHealth(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; version?: string } | undefined> {
  const host = (env["HOST"] ?? "127.0.0.1").trim()
  const port = Number(env["PORT"] ?? 3000)
  try {
    const response = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) return { ok: false }
    const body = (await response.json()) as { version?: unknown }
    return typeof body.version === "string" ? { ok: true, version: body.version } : { ok: true }
  } catch {
    return undefined
  }
}

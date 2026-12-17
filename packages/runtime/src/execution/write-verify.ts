/**
 * P14-E：写后验证。
 *
 * 任务层在 write/edit 批次结束后，按项目配置跑 typecheck/lint/测试，
 * 只把失败摘要（前 100 行）回灌给模型；成功不注入，避免占用上下文。
 * 命令来源：`<cwd>/.butler/verify.json` 的 `commands`，或
 * `BUTLER_V5_TASK_VERIFY_COMMANDS`（分号/换行分隔）。
 */
import { exec, spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { PiBashSandbox } from "./pi-native-tools.js"

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_LINES = 100
const MAX_OUTPUT_CHARS = 8_000
const MAX_COMMANDS = 10

export interface VerifyConfig {
  readonly commands: readonly string[]
  readonly timeoutMs: number
  readonly maxLines: number
}

export interface VerifyResult {
  readonly ok: boolean
  /** 仅失败时有内容：首个失败命令的输出摘要。 */
  readonly output: string
}

export interface RunVerifyOptions {
  /** 可选 bash 沙箱；缺省时在宿主 shell 执行。 */
  readonly sandbox?: PiBashSandbox
}

const VERIFY_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NODE_ENV",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
] as const

/** 验证命令只继承最小环境，避免把宿主 API key / 配置泄漏给工作区命令。 */
function safeVerifyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of VERIFY_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

function readVerifyFile(cwd: string): readonly string[] {
  try {
    const raw = readFileSync(join(cwd, ".butler", "verify.json"), "utf8")
    const parsed = JSON.parse(raw) as { commands?: unknown }
    if (!Array.isArray(parsed.commands)) return []
    return parsed.commands
      .filter((command): command is string => typeof command === "string")
      .map((command) => command.trim())
      .filter((command) => command.length > 0)
  } catch {
    return []
  }
}

function envCommands(env: NodeJS.ProcessEnv): readonly string[] {
  return (env["BUTLER_V5_TASK_VERIFY_COMMANDS"] ?? "")
    .split(/[;\n]/)
    .map((command) => command.trim())
    .filter((command) => command.length > 0)
}

/** 解析验证配置；关闭、无命令或非法时返回 null。 */
export function resolveVerifyConfig(cwd: string, env: NodeJS.ProcessEnv = {}): VerifyConfig | null {
  const gate = (env["BUTLER_V5_TASK_VERIFY"] ?? "").trim().toLowerCase()
  if (gate === "0" || gate === "false" || gate === "off" || gate === "no") return null
  const fromEnv = envCommands(env)
  const commands = (fromEnv.length > 0 ? fromEnv : readVerifyFile(cwd)).slice(0, MAX_COMMANDS)
  if (commands.length === 0) return null
  return { commands, timeoutMs: DEFAULT_TIMEOUT_MS, maxLines: DEFAULT_MAX_LINES }
}

function clipOutput(output: string, maxLines: number): string {
  const trimmed = output.trim()
  if (trimmed.length === 0) return ""
  const lines = trimmed.split(/\r?\n/)
  const head = lines.slice(0, maxLines).join("\n")
  const omitted = lines.length > maxLines ? `\n…(省略 ${lines.length - maxLines} 行)` : ""
  const text = `${head}${omitted}`
  return text.length <= MAX_OUTPUT_CHARS ? text : `${text.slice(0, MAX_OUTPUT_CHARS)}…`
}

function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  options: RunVerifyOptions,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const env = safeVerifyEnv()
  const sandboxed = options.sandbox?.({ command, cwd, env, timeoutMs })
  if (sandboxed !== undefined && "error" in sandboxed) {
    return Promise.resolve({ ok: false, output: sandboxed.error })
  }
  if (sandboxed !== undefined) {
    return new Promise((resolve) => {
      const child = spawn(sandboxed.command, [...sandboxed.args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let output = ""
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok, output })
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        finish(false)
      }, timeoutMs)
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString()
      })
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString()
      })
      child.on("error", (error) => {
        output += error.message
        finish(false)
      })
      child.on("close", (code) => finish(code === 0))
    })
  }
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", env },
      (error, stdout, stderr) => {
        const output = `${stdout ?? ""}${stderr ?? ""}`
        resolve({ ok: error === null, output })
      },
    )
  })
}

/** 顺序执行命令，首个失败即停止；成功返回空摘要。 */
export async function runVerify(
  config: VerifyConfig,
  cwd: string,
  options: RunVerifyOptions = {},
): Promise<VerifyResult> {
  for (const command of config.commands) {
    const result = await runCommand(command, cwd, config.timeoutMs, options)
    if (!result.ok) {
      const body = clipOutput(result.output, config.maxLines) || "(no output)"
      return { ok: false, output: `$ ${command}\n${body}` }
    }
  }
  return { ok: true, output: "" }
}

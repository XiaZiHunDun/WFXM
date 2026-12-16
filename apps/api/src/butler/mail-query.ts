/**
 * Node → Python 的邮件查询桥（P20 P1，只读 + 草稿）。
 *
 * 把请求写成 JSON 从 stdin 交给 `mail/mail-query.py`，收 stdout 的 JSON；
 * 失败归类成可读错误。密码只存在于这次 stdin 中，不进 argv、不写日志。
 */
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import type { MailAccount } from "./mail-config.js"

export type MailAction = "search" | "read" | "download" | "draft" | "send"

export type MailErrorCode =
  "config" | "auth" | "network" | "timeout" | "protocol" | "parse" | "unavailable"

export type MailQueryResponse =
  | { readonly ok: true; readonly [key: string]: unknown }
  | { readonly ok: false; readonly code: MailErrorCode; readonly message: string }

export interface MailQueryRunner {
  run(
    action: MailAction,
    account: MailAccount,
    request: Readonly<Record<string, unknown>>,
  ): Promise<MailQueryResponse>
}

const DEFAULT_TIMEOUT_MS = 25_000
const DEFAULT_SCRIPT = fileURLToPath(new URL("./mail/mail-query.py", import.meta.url))

function errorCode(value: unknown): MailErrorCode {
  if (
    value === "config" ||
    value === "auth" ||
    value === "network" ||
    value === "timeout" ||
    value === "protocol" ||
    value === "parse"
  ) {
    return value
  }
  return "protocol"
}

export interface MailQueryRunnerOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  /** 测试注入脚本路径；默认与源码/构建产物同目录的 `mail/mail-query.py`。 */
  readonly scriptPath?: string
}

export function formatMailError(
  response: Extract<MailQueryResponse, { readonly ok: false }>,
): string {
  switch (response.code) {
    case "config":
      return response.message
    case "auth":
      return `邮箱登录失败：${response.message}。请检查邮箱账号与授权码（163 邮箱需使用 IMAP/SMTP 授权码，不是登录密码）。`
    case "network":
      return `无法连接邮箱：${response.message}`
    case "timeout":
      return response.message
    case "unavailable":
      return response.message
    default:
      return `邮件操作失败：${response.message}`
  }
}

export function createMailQueryRunner(options: MailQueryRunnerOptions = {}): MailQueryRunner {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const scriptPath = options.scriptPath ?? DEFAULT_SCRIPT

  return {
    run(action, account, request) {
      const python = (env["BUTLER_V5_MAIL_PYTHON"] ?? "").trim() || "python3"
      return new Promise<MailQueryResponse>((resolve) => {
        const child = spawn(python, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        let settled = false

        const finish = (response: MailQueryResponse): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(response)
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          finish({ ok: false, code: "timeout", message: `邮件操作超时（>${timeoutMs}ms）` })
        }, timeoutMs)

        child.stdout.setEncoding("utf8")
        child.stderr.setEncoding("utf8")
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk
        })
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk
        })
        child.stdin.on("error", () => {
          // 子进程提前退出时 stdin 可能 EPIPE；结果由 error/close 统一收口。
        })
        child.on("error", (error) => {
          const code = (error as NodeJS.ErrnoException).code
          finish({
            ok: false,
            code: code === "ENOENT" ? "unavailable" : "protocol",
            message:
              code === "ENOENT"
                ? `找不到 Python 解释器：${python}。邮件能力需要 python3（Docker 镜像已内置）。`
                : `无法启动邮件查询：${error.message}`,
          })
        })
        child.on("close", (code) => {
          const text = stdout.trim()
          if (text === "") {
            finish({
              ok: false,
              code: "parse",
              message: `邮件查询没有输出（退出码 ${code ?? "null"}）${
                stderr.trim() === "" ? "" : `：${stderr.trim()}`
              }`,
            })
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            finish({
              ok: false,
              code: "parse",
              message: `邮件查询输出不是 JSON：${text.slice(0, 200)}`,
            })
            return
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            finish({ ok: false, code: "parse", message: "邮件查询输出不是对象" })
            return
          }
          const record = parsed as Record<string, unknown>
          if (record["ok"] === false) {
            finish({
              ok: false,
              code: errorCode(record["code"]),
              message: typeof record["message"] === "string" ? record["message"] : "邮件查询失败",
            })
            return
          }
          finish(record as { readonly ok: true; readonly [key: string]: unknown })
        })

        child.stdin.end(JSON.stringify({ action, account, request }))
      })
    },
  }
}

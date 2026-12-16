/**
 * 邮件账号配置（P20 P1，163 邮箱 / IMAP）。
 *
 * 配置优先级：
 *   1. WFXM 原生 env：`BUTLER_V5_MAIL_HOST/USER/PASSWORD`（由 config.yaml 的
 *      mail 段 + credentials.yaml 的 mail.password 投影而来）；
 *   2. 兼容 dsh-wfxm 既有 env：`DSH_WFXM_MAIL_*`；
 *   3. 兼容 dsh-wfxm 既有集成目录：`~/.dsh/integrations/dsh-mail/config.json`
 *      + 同目录 `credentials.yaml` 的 `refs:` 映射（secretRef）。
 *
 * 只读取账号信息，不连接网络；密码只用于通过 stdin 传给 Python 脚本，
 * 不写日志、不进 argv。缺少配置时返回 `ok:false`，不抛异常。
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const DEFAULT_IMAP_PORT = 993
const FALSE_WORDS = new Set(["0", "false", "off", "no"])

export interface MailAccount {
  readonly host: string
  readonly port: number
  readonly secure: boolean
  readonly user: string
  /** 163 等使用 IMAP 授权码；只在内存与子进程 stdin 中流转。 */
  readonly password: string
  readonly draftFolder?: string
  /** 可选 SMTP 覆盖；留空按 IMAP host 自动派生（imap.* → smtp.*）与 465/587 默认端口。 */
  readonly smtpHost?: string
  readonly smtpPort?: number
  readonly smtpSecure?: boolean
}

export type MailAccountSource = "env" | "dsh-env" | "file"

export type MailConfigResult =
  | { readonly ok: true; readonly account: MailAccount; readonly source: MailAccountSource }
  | { readonly ok: false; readonly code: "config"; readonly message: string }

export interface MailConfigOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
}

/** `BUTLER_V5_MAIL_ENABLED`（或兼容 `DSH_WFXM_MAIL_ENABLED`）显式为关闭时停用。 */
export function isMailToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env["BUTLER_V5_MAIL_ENABLED"] ?? env["DSH_WFXM_MAIL_ENABLED"] ?? "")
    .trim()
    .toLowerCase()
  return raw === "" || !FALSE_WORDS.has(raw)
}

function parsePort(raw: string | undefined, fallback = DEFAULT_IMAP_PORT): number {
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : fallback
}

function parseSecure(raw: string | undefined, fallback = true): boolean {
  if (raw === undefined || raw.trim() === "") return fallback
  return !FALSE_WORDS.has(raw.trim().toLowerCase())
}

function smtpOverrides(
  env: NodeJS.ProcessEnv,
  prefix: "BUTLER_V5_MAIL_" | "DSH_WFXM_MAIL_",
): { smtpHost?: string; smtpPort?: number; smtpSecure?: boolean } {
  const smtpHost = (env[`${prefix}SMTP_HOST`] ?? "").trim()
  const rawPort = (env[`${prefix}SMTP_PORT`] ?? "").trim()
  const parsedPort = rawPort === "" ? NaN : Number(rawPort)
  const smtpPort =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : undefined
  const rawSecure = (env[`${prefix}SMTP_SECURE`] ?? "").trim()
  const smtpSecure = rawSecure === "" ? undefined : !FALSE_WORDS.has(rawSecure.toLowerCase())
  return {
    ...(smtpHost === "" ? {} : { smtpHost }),
    ...(smtpPort === undefined ? {} : { smtpPort }),
    ...(smtpSecure === undefined ? {} : { smtpSecure }),
  }
}

function accountFromEnv(
  env: NodeJS.ProcessEnv,
  prefix: "BUTLER_V5_MAIL_" | "DSH_WFXM_MAIL_",
): MailAccount | null {
  const host = (env[`${prefix}HOST`] ?? "").trim()
  const user = (env[`${prefix}USER`] ?? "").trim()
  const password = (env[`${prefix}PASSWORD`] ?? "").trim()
  if (host === "" || user === "" || password === "") return null
  const draftFolder = (env[`${prefix}DRAFT_FOLDER`] ?? "").trim()
  return {
    host,
    port: parsePort(env[`${prefix}PORT`]),
    secure: parseSecure(env[`${prefix}SECURE`]),
    user,
    password,
    ...(draftFolder === "" ? {} : { draftFolder }),
    ...smtpOverrides(env, prefix),
  }
}

/** 从 `credentials.yaml` 的 `refs:` 扁平映射取一个值（dsh 集成格式）。 */
export function resolveSecretRef(
  secretRef: string,
  credentialsPath: string,
):
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  let text: string
  try {
    text = readFileSync(credentialsPath, "utf8")
  } catch (error) {
    return {
      ok: false,
      message: `cannot read credential store ${credentialsPath}: ${messageOf(error)}`,
    }
  }
  let inRefs = false
  let refsIndent = -1
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line) || line.trim() === "") continue
    const indent = line.length - line.trimStart().length
    if (!inRefs) {
      if (/^refs:\s*$/.test(line)) {
        inRefs = true
        refsIndent = indent
      }
      continue
    }
    if (indent <= refsIndent) break
    const match = /^(\S+):\s*(.*)$/.exec(line.trimStart())
    if (match === null) continue
    if (match[1] === secretRef) {
      const value = (match[2] ?? "").trim().replace(/^['"]|['"]$/g, "")
      if (value === "") {
        return { ok: false, message: `secretRef ${secretRef} is empty in ${credentialsPath}` }
      }
      return { ok: true, value }
    }
  }
  return { ok: false, message: `secretRef ${secretRef} not found in ${credentialsPath}` }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function accountFromLegacyFile(env: NodeJS.ProcessEnv, home: string): MailConfigResult {
  const configPath =
    (env["DSH_WFXM_MAIL_CONFIG"] ?? "").trim() ||
    join(home, ".dsh/integrations/dsh-mail/config.json")
  let raw: string
  try {
    raw = readFileSync(configPath, "utf8")
  } catch {
    return {
      ok: false,
      code: "config",
      message:
        "未配置邮箱：请在终端运行 wfxm mail setup 配置邮箱地址与授权码（163 邮箱需使用 IMAP/SMTP 授权码，不是登录密码）；也可手工编辑 config.yaml 的 mail 与 credentials.yaml 的 mail.password。",
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      ok: false,
      code: "config",
      message: `邮箱配置不是合法 JSON（${configPath}）：${messageOf(error)}`,
    }
  }
  const accountRaw = (parsed as { account?: unknown }).account
  if (accountRaw === null || typeof accountRaw !== "object") {
    return { ok: false, code: "config", message: `邮箱配置缺少 account 对象（${configPath}）` }
  }
  const record = accountRaw as Record<string, unknown>
  const host = typeof record["host"] === "string" ? record["host"].trim() : ""
  const user = typeof record["user"] === "string" ? record["user"].trim() : ""
  if (host === "" || user === "") {
    return {
      ok: false,
      code: "config",
      message: `邮箱配置缺少 account.host 或 account.user（${configPath}）`,
    }
  }
  const rawPort = record["port"]
  const port =
    typeof rawPort === "number"
      ? rawPort
      : parsePort(typeof rawPort === "string" ? rawPort : undefined)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, code: "config", message: `account.port 不是有效端口（${configPath}）` }
  }

  let password: string | null = null
  if (typeof record["password"] === "string" && record["password"] !== "") {
    password = record["password"]
  } else if (typeof record["secretRef"] === "string" && record["secretRef"] !== "") {
    const credentialsPath = join(dirname(configPath), "credentials.yaml")
    const secret = resolveSecretRef(record["secretRef"], credentialsPath)
    if (!secret.ok) {
      return { ok: false, code: "config", message: secret.message }
    }
    password = secret.value
  }
  if (password === null) {
    return { ok: false, code: "config", message: `account 缺少 secretRef（${configPath}）` }
  }
  const draftFolder = typeof record["draftFolder"] === "string" ? record["draftFolder"].trim() : ""
  const smtpHost = typeof record["smtpHost"] === "string" ? record["smtpHost"].trim() : ""
  const rawSmtpPort = record["smtpPort"]
  const parsedSmtpPort =
    typeof rawSmtpPort === "number"
      ? rawSmtpPort
      : typeof rawSmtpPort === "string" && rawSmtpPort.trim() !== ""
        ? Number(rawSmtpPort)
        : NaN
  const smtpPort =
    Number.isInteger(parsedSmtpPort) && parsedSmtpPort > 0 && parsedSmtpPort <= 65535
      ? parsedSmtpPort
      : undefined
  const smtpSecure = typeof record["smtpSecure"] === "boolean" ? record["smtpSecure"] : undefined
  return {
    ok: true,
    source: "file",
    account: {
      host,
      port,
      secure: record["secure"] !== false,
      user,
      password,
      ...(draftFolder === "" ? {} : { draftFolder }),
      ...(smtpHost === "" ? {} : { smtpHost }),
      ...(smtpPort === undefined ? {} : { smtpPort }),
      ...(smtpSecure === undefined ? {} : { smtpSecure }),
    },
  }
}

/** 解析邮箱账号；未配置/不完整时返回可读错误。 */
export function readMailAccount(options: MailConfigOptions = {}): MailConfigResult {
  const env = options.env ?? process.env
  const fromEnv = accountFromEnv(env, "BUTLER_V5_MAIL_")
  if (fromEnv !== null) return { ok: true, account: fromEnv, source: "env" }
  const fromDshEnv = accountFromEnv(env, "DSH_WFXM_MAIL_")
  if (fromDshEnv !== null) return { ok: true, account: fromDshEnv, source: "dsh-env" }
  const home = options.homeDir ?? process.env["HOME"] ?? homedir()
  return accountFromLegacyFile(env, home)
}

/**
 * `wfxm config edit` / `config set` / 微信 `/set model` 的命令侧逻辑。
 *
 * 编辑只做「最小文本编辑」：在用户自己的 YAML 文档上按点号路径改一个键，
 * 不把整份配置重排成归一化形态，所以注释、顺序、未改动的项（含 `${VAR}` 引用）
 * 都保持原样。是否重启 / 是否热生效由命令层决定。
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { parseDocument } from "yaml"
import { applyModelRef, type ModelRoleName } from "./model.js"
import { normalizeConfig } from "./schema.js"
import type { ConfigIssue, MailConfig } from "./types.js"

/** `config set` 允许直接改的键；其余项走对应命令或手工编辑。 */
export const EDITABLE_CONFIG_KEYS = [
  "server.host",
  "server.port",
  "server.wsPort",
  "server.dataDir",
  "wechat.enabled",
  "wechat.dmPolicy",
  "model.planVisionInput",
] as const

export type EditableConfigKey = (typeof EDITABLE_CONFIG_KEYS)[number]

export interface ConfigAssignment {
  readonly key: EditableConfigKey
  readonly value: string | number | boolean
}

export type ParseConfigAssignmentResult =
  | { readonly ok: true; readonly assignment: ConfigAssignment }
  | { readonly ok: false; readonly reason: string }

export function isEditableConfigKey(value: string): value is EditableConfigKey {
  return (EDITABLE_CONFIG_KEYS as readonly string[]).includes(value)
}

const TRUE_WORDS = ["1", "true", "yes", "on"]
const FALSE_WORDS = ["0", "false", "no", "off"]

/** 解析 `config set <键> <值>`；只管取值合法，跨字段冲突留给校验阶段。 */
export function parseConfigAssignment(key: string, raw: string): ParseConfigAssignmentResult {
  const name = key.trim()
  const text = raw.trim()
  if (!isEditableConfigKey(name)) {
    return {
      ok: false,
      reason:
        `不支持用 config set 直接改「${name}」。可用键：${EDITABLE_CONFIG_KEYS.join("、")}；` +
        "模型用 bin/butler model set，密钥写 credentials.yaml，其它项用 bin/butler config edit",
    }
  }
  const fail = (expect: string): ParseConfigAssignmentResult => ({
    ok: false,
    reason: `「${name}」需要${expect}，收到「${raw}」`,
  })
  switch (name) {
    case "server.host":
    case "server.dataDir":
      return text === "" ? fail("非空字符串") : { ok: true, assignment: { key: name, value: text } }
    case "server.port":
    case "server.wsPort": {
      const port = Number(text)
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return fail("1-65535 的整数端口")
      }
      return { ok: true, assignment: { key: name, value: port } }
    }
    case "wechat.enabled": {
      const word = text.toLowerCase()
      if (TRUE_WORDS.includes(word)) return { ok: true, assignment: { key: name, value: true } }
      if (FALSE_WORDS.includes(word)) return { ok: true, assignment: { key: name, value: false } }
      return fail("true / false")
    }
    case "wechat.dmPolicy": {
      const word = text.toLowerCase()
      if (!["allowlist", "open", "disabled"].includes(word)) {
        return fail("allowlist / open / disabled")
      }
      return { ok: true, assignment: { key: name, value: word } }
    }
    case "model.planVisionInput": {
      const word = text.toLowerCase()
      if (!["auto", "on", "off"].includes(word)) return fail("auto / on / off")
      return { ok: true, assignment: { key: name, value: word } }
    }
  }
  return fail("有效取值")
}

export type SetConfigValueResult =
  | {
      readonly ok: true
      readonly text: string
      readonly before: string
      readonly after: string
      readonly issues: readonly ConfigIssue[]
    }
  | { readonly ok: false; readonly reason: string }

/** yaml 的 `getIn` 可能返回文档节点，统一转成普通 JS 值。 */
function plainValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  const convertible = value as { toJSON?: () => unknown }
  return typeof convertible.toJSON === "function" ? convertible.toJSON() : value
}

function formatValue(raw: unknown): string {
  const value = plainValue(raw)
  if (value === undefined || value === null || value === "") return "(未设置)"
  if (typeof value === "object") {
    const ref = value as { provider?: unknown; model?: unknown }
    // 模型引用统一显示成 provider/model，别把对象原样丢给用户。
    if (typeof ref.provider === "string" && typeof ref.model === "string") {
      return `${ref.provider}/${ref.model}`
    }
    return JSON.stringify(value)
  }
  return String(value)
}

/** 在一份 config.yaml 文本上改一个键；返回新文本与校验结果，不碰磁盘。 */
export function setConfigValue(
  text: string,
  assignment: ConfigAssignment,
  options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): SetConfigValueResult {
  const document = parseDocument(text)
  if (document.errors.length > 0) {
    return {
      ok: false,
      reason: `现有配置解析失败：${document.errors[0]?.message ?? "未知错误"}`,
    }
  }
  const path = assignment.key.split(".")
  const before = formatValue(document.getIn(path))
  document.setIn(path, assignment.value)
  const issues = normalizeConfig(document.toJS(), { env: options.env ?? {} }).issues
  return {
    ok: true,
    text: document.toString(),
    before,
    after: formatValue(assignment.value),
    issues,
  }
}

export type SetModelRoleResult =
  | {
      readonly ok: true
      readonly text: string
      readonly before: string
      readonly after: string
      readonly warnings: readonly string[]
      readonly issues: readonly ConfigIssue[]
    }
  | { readonly ok: false; readonly reason: string }

/**
 * 切换角色模型（CLI `model set` 与微信 `/set model` 共用）。
 *
 * 目录校验与 provider 预设补全复用 `applyModelRef`，落盘仍是文本编辑：
 * 只动 `model.<role>`，必要时补一条 `providers.<id>` 声明。
 */
export function setModelRoleValue(
  text: string,
  role: ModelRoleName,
  ref: { readonly provider: string; readonly model: string },
  options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): SetModelRoleResult {
  const env = options.env ?? {}
  const document = parseDocument(text)
  if (document.errors.length > 0) {
    return { ok: false, reason: `现有配置解析失败：${document.errors[0]?.message ?? "未知错误"}` }
  }
  let applied
  try {
    applied = applyModelRef(normalizeConfig(document.toJS(), { env }).config, role, ref)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  const beforeRaw = document.getIn(["model", role])
  const before = formatValue(beforeRaw)
  // 跟着用户原来的写法走：对象就写对象，简写就写简写，尽量少改文件形态。
  const beforePlain = plainValue(beforeRaw)
  const keepMapping =
    typeof beforePlain === "object" && beforePlain !== null && !Array.isArray(beforePlain)
  document.setIn(
    ["model", role],
    keepMapping ? { provider: ref.provider, model: ref.model } : `${ref.provider}/${ref.model}`,
  )
  const declared = document.getIn(["providers", ref.provider])
  const preset = applied.config.providers[ref.provider]
  if (declared === undefined && preset !== undefined) {
    document.setIn(["providers", ref.provider], {
      ...(preset.api === undefined ? {} : { api: preset.api }),
      ...(preset.baseUrl === undefined ? {} : { baseUrl: preset.baseUrl }),
      ...(preset.models === undefined
        ? {}
        : { models: preset.models.map((item) => ({ id: item.id })) }),
    })
  }
  return {
    ok: true,
    text: document.toString(),
    before,
    after: `${ref.provider}/${ref.model}`,
    warnings: applied.warnings,
    issues: normalizeConfig(document.toJS(), { env }).issues,
  }
}

export type MailConfigFields = Omit<MailConfig, "password">

export type SetMailConfigResult =
  | { readonly ok: true; readonly text: string; readonly issues: readonly ConfigIssue[] }
  | { readonly ok: false; readonly reason: string }

const MANAGED_MAIL_KEYS = [
  "host",
  "port",
  "secure",
  "user",
  "draftFolder",
  "smtpHost",
  "smtpPort",
  "smtpSecure",
] as const

/** 在 config.yaml 文本上写入 mail 段（不含授权码），保留注释与其它字段。 */
export function setMailConfigFields(
  text: string,
  mail: MailConfigFields,
  options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
): SetMailConfigResult {
  const document = parseDocument(text.trim() === "" ? "{}\n" : text)
  if (document.errors.length > 0) {
    return {
      ok: false,
      reason: `现有配置解析失败：${document.errors[0]?.message ?? "未知错误"}`,
    }
  }
  const existingRaw = plainValue(document.getIn(["mail"]))
  const existing =
    typeof existingRaw === "object" && existingRaw !== null && !Array.isArray(existingRaw)
      ? { ...(existingRaw as Record<string, unknown>) }
      : {}
  const next: Record<string, unknown> = { ...existing }
  for (const key of MANAGED_MAIL_KEYS) {
    const value = mail[key]
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  document.setIn(["mail"], next)
  return {
    ok: true,
    text: document.toString(),
    issues: normalizeConfig(document.toJS(), { env: options.env ?? {} }).issues,
  }
}

export type SetMailPasswordResult =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }

/** 在 credentials.yaml 文本上写入 mail.password，保留其它凭据与 `${VAR}` 引用。 */
export function setMailPasswordValue(text: string, password: string): SetMailPasswordResult {
  if (password === "") return { ok: false, reason: "授权码不能为空" }
  const document = parseDocument(text.trim() === "" ? "{}\n" : text)
  if (document.errors.length > 0) {
    return {
      ok: false,
      reason: `现有凭据解析失败：${document.errors[0]?.message ?? "未知错误"}`,
    }
  }
  const existingRaw = plainValue(document.getIn(["mail"]))
  const existing =
    typeof existingRaw === "object" && existingRaw !== null && !Array.isArray(existingRaw)
      ? { ...(existingRaw as Record<string, unknown>) }
      : {}
  document.setIn(["mail"], { ...existing, password })
  return { ok: true, text: document.toString() }
}

/** 写入 config.yaml：保持 0600（配置里可能有内联密钥）。 */
export function writeConfigText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, text, { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** 阻断启动的问题；`restart` / `config edit` 用它决定是否放行。 */
export function blockingIssues(issues: readonly ConfigIssue[]): readonly ConfigIssue[] {
  return issues.filter((issue) => issue.level === "error")
}

export function formatConfigIssue(issue: ConfigIssue): string {
  const label = issue.level === "error" ? "ERROR" : "WARN "
  return `${label} ${issue.path === "" ? "config" : issue.path}: ${issue.message}`
}

/** 打开配置的编辑器：优先 VISUAL / EDITOR，默认 vi。 */
export function resolveEditor(env: Readonly<Record<string, string | undefined>>): string {
  const configured = (env["VISUAL"] ?? env["EDITOR"] ?? "").trim()
  return configured === "" ? "vi" : configured
}

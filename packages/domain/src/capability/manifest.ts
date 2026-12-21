/**
 * Phase 15：声明式能力清单（manifest）解析与校验。
 *
 * 清单只描述"能力是什么、如何暴露"，不携带可执行代码与明文密钥。
 * P15-A..C 阶段 `plugin.entry` 一律拒绝；代码插件到 P15-D 才放开。
 */
import {
  CAPABILITY_NAME_RE,
  isCapabilityExposure,
  isCapabilityKind,
  type CapabilityExposure,
  type CapabilityKind,
} from "./types.js"

export interface CapabilityManifest {
  readonly schemaVersion: 1
  readonly kind: CapabilityKind
  readonly name: string
  readonly version: string
  readonly description: string
  readonly exposure: CapabilityExposure
  readonly delegatable?: boolean
  readonly permissions?: {
    readonly network?: readonly string[]
    readonly filesystem?: "none" | "workspace-read" | "workspace-write"
  }
  readonly skill?: { readonly entry: string }
  readonly mcp?: {
    readonly serverId: string
    readonly transport: "http" | "sse" | "stdio"
    readonly url?: string
    readonly command?: string
    readonly args?: readonly string[]
    readonly tokenEnv?: string
    /** 仅允许 `${ENV}` 或 `Bearer ${ENV}` 等 env 引用，禁止明文密钥落盘。 */
    readonly headers?: Readonly<Record<string, string>>
    /** stdio 子进程环境；值必须为 `${ENV}` 引用。 */
    readonly env?: Readonly<Record<string, string>>
    /** stdio 子进程工作目录（项目内安全相对路径）。 */
    readonly cwd?: string
    readonly tools?: readonly {
      readonly name: string
      readonly risk?: "low" | "medium" | "high"
    }[]
  }
  readonly tool?: {
    readonly include: readonly string[]
    readonly exclude?: readonly string[]
  }
  readonly plugin?: {
    readonly composes: readonly { readonly kind: CapabilityKind; readonly name: string }[]
    readonly entry?: string
  }
}

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: CapabilityManifest }
  | { readonly ok: false; readonly reason: string }

const SERVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/
const HEADER_NAME_RE = /^[A-Za-z0-9_.-]+$/
const ENV_REF_VALUE_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$/
const HEADER_REF_VALUE_RE = /^(?:[A-Za-z0-9._~+/-]+ )?\$\{[A-Z_][A-Z0-9_]*\}$/
const ENV_PLACEHOLDER_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/g
const FILESYSTEM_MODES = new Set(["none", "workspace-read", "workspace-write"])

/** 连接期解析 `${ENV}` 占位；缺变量时返回可读错误，不泄露具体值。 */
export function interpolateEnvRefs(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  let missing: string | null = null
  const resolved = value.replace(ENV_PLACEHOLDER_RE, (match, name: string) => {
    const found = env[name]
    if (found === undefined) {
      missing = name
      return match
    }
    return found
  })
  if (missing !== null) return { ok: false, reason: `环境变量 ${missing} 未设置` }
  return { ok: true, value: resolved }
}

function parseEnvRefRecord(
  raw: unknown,
  options: {
    readonly label: string
    readonly keyRe: RegExp
    readonly valueRe: RegExp
    readonly valueHint: string
  },
):
  | { readonly ok: true; readonly value: Readonly<Record<string, string>> }
  | {
      readonly ok: false
      readonly reason: string
    } {
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: `mcp.${options.label} must be an object` }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) {
    if (!options.keyRe.test(key)) {
      return { ok: false, reason: `mcp.${options.label} key "${key}" is invalid` }
    }
    const text = nonEmptyString(value)
    if (text === null) {
      return { ok: false, reason: `mcp.${options.label}.${key} must be a non-empty string` }
    }
    if (!options.valueRe.test(text)) {
      return {
        ok: false,
        reason: `mcp.${options.label}.${key} must be an env reference (${options.valueHint})`,
      }
    }
    out[key] = text
  }
  return { ok: true, value: out }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function stringList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const entry of value) {
    const text = nonEmptyString(entry)
    if (text === null) return null
    out.push(text)
  }
  return out
}

/** 相对路径且不含 `..`，避免通过 manifest 逃出托管目录。 */
function safeRelativeEntry(value: unknown): string | null {
  const text = nonEmptyString(value)
  if (text === null) return null
  const normalized = text.replaceAll("\\", "/")
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return null
  if (normalized.split("/").some((part) => part === "..")) return null
  return normalized
}

function parseSkillPayload(
  raw: unknown,
  kind: CapabilityKind,
): { ok: true; value: NonNullable<CapabilityManifest["skill"]> } | { ok: false; reason: string } {
  if (kind !== "skill") return { ok: false, reason: `skill payload requires kind=skill` }
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: "skill payload must be an object" }
  const entry = safeRelativeEntry(record["entry"])
  if (entry === null) return { ok: false, reason: "skill.entry must be a safe relative path" }
  return { ok: true, value: { entry } }
}

function parseMcpPayload(
  raw: unknown,
  kind: CapabilityKind,
): { ok: true; value: NonNullable<CapabilityManifest["mcp"]> } | { ok: false; reason: string } {
  if (kind !== "mcp") return { ok: false, reason: `mcp payload requires kind=mcp` }
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: "mcp payload must be an object" }
  const serverId = nonEmptyString(record["serverId"])
  if (serverId === null || !SERVER_ID_RE.test(serverId)) {
    return { ok: false, reason: "mcp.serverId must match ^[a-z0-9][a-z0-9._-]{0,63}$" }
  }
  const transport = record["transport"]
  if (transport !== "http" && transport !== "sse" && transport !== "stdio") {
    return { ok: false, reason: "mcp.transport must be http|sse|stdio" }
  }
  const url = nonEmptyString(record["url"]) ?? undefined
  const command = nonEmptyString(record["command"]) ?? undefined
  if (transport === "stdio" && command === undefined) {
    return { ok: false, reason: "mcp.command is required for stdio" }
  }
  if (transport !== "stdio" && url === undefined) {
    return { ok: false, reason: "mcp.url is required for http/sse" }
  }
  const argsRaw = record["args"]
  const args = argsRaw === undefined ? undefined : stringList(argsRaw)
  if (argsRaw !== undefined && args === null) {
    return { ok: false, reason: "mcp.args must be a string array" }
  }
  const tokenEnv = nonEmptyString(record["tokenEnv"]) ?? undefined
  if (tokenEnv !== undefined && !ENV_NAME_RE.test(tokenEnv)) {
    return { ok: false, reason: "mcp.tokenEnv must be an environment variable name" }
  }
  let headers: Readonly<Record<string, string>> | undefined
  if (record["headers"] !== undefined) {
    const parsed = parseEnvRefRecord(record["headers"], {
      label: "headers",
      keyRe: HEADER_NAME_RE,
      valueRe: HEADER_REF_VALUE_RE,
      valueHint: '如 "${API_TOKEN}" 或 "Bearer ${API_TOKEN}"',
    })
    if (!parsed.ok) return parsed
    headers = parsed.value
  }
  let childEnv: Readonly<Record<string, string>> | undefined
  if (record["env"] !== undefined) {
    const parsed = parseEnvRefRecord(record["env"], {
      label: "env",
      keyRe: ENV_NAME_RE,
      valueRe: ENV_REF_VALUE_RE,
      valueHint: '如 "${API_KEY}"',
    })
    if (!parsed.ok) return parsed
    childEnv = parsed.value
  }
  let cwd: string | undefined
  if (record["cwd"] !== undefined) {
    const safe = safeRelativeEntry(record["cwd"])
    if (safe === null) return { ok: false, reason: "mcp.cwd must be a safe relative path" }
    cwd = safe
  }
  const toolsRaw = record["tools"]
  let tools: NonNullable<CapabilityManifest["mcp"]>["tools"]
  if (toolsRaw !== undefined) {
    if (!Array.isArray(toolsRaw)) return { ok: false, reason: "mcp.tools must be an array" }
    const parsed: { name: string; risk?: "low" | "medium" | "high" }[] = []
    for (const entry of toolsRaw) {
      const item = asRecord(entry)
      const name = item ? nonEmptyString(item["name"]) : null
      if (!item || name === null) return { ok: false, reason: "mcp.tools[].name is required" }
      const risk = item["risk"]
      if (risk !== undefined && risk !== "low" && risk !== "medium" && risk !== "high") {
        return { ok: false, reason: "mcp.tools[].risk must be low|medium|high" }
      }
      parsed.push({ name, ...(risk === undefined ? {} : { risk }) })
    }
    tools = parsed
  }
  return {
    ok: true,
    value: {
      serverId,
      transport,
      ...(url === undefined ? {} : { url }),
      ...(command === undefined ? {} : { command }),
      ...(args === undefined || args === null ? {} : { args }),
      ...(tokenEnv === undefined ? {} : { tokenEnv }),
      ...(headers === undefined ? {} : { headers }),
      ...(childEnv === undefined ? {} : { env: childEnv }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(tools === undefined ? {} : { tools }),
    },
  }
}

function parseToolPayload(
  raw: unknown,
  kind: CapabilityKind,
): { ok: true; value: NonNullable<CapabilityManifest["tool"]> } | { ok: false; reason: string } {
  if (kind !== "tool") return { ok: false, reason: `tool payload requires kind=tool` }
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: "tool payload must be an object" }
  const include = stringList(record["include"])
  if (include === null || include.length === 0) {
    return { ok: false, reason: "tool.include must be a non-empty string array" }
  }
  const excludeRaw = record["exclude"]
  let exclude: readonly string[] | undefined
  if (excludeRaw !== undefined) {
    const parsed = stringList(excludeRaw)
    if (parsed === null) return { ok: false, reason: "tool.exclude must be a string array" }
    exclude = parsed
  }
  if (exclude !== undefined) {
    const includeSet = new Set(include)
    for (const name of exclude) {
      if (!includeSet.has(name)) {
        return { ok: false, reason: `tool.exclude "${name}" is not in tool.include` }
      }
    }
  }
  return { ok: true, value: { include, ...(exclude === undefined ? {} : { exclude }) } }
}

function parsePluginPayload(
  raw: unknown,
  kind: CapabilityKind,
  options: { readonly allowCodeExecution: boolean },
): { ok: true; value: NonNullable<CapabilityManifest["plugin"]> } | { ok: false; reason: string } {
  if (kind !== "plugin") return { ok: false, reason: `plugin payload requires kind=plugin` }
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: "plugin payload must be an object" }
  const entry = nonEmptyString(record["entry"]) ?? undefined
  if (entry !== undefined && !options.allowCodeExecution) {
    return { ok: false, reason: "plugin.entry requires BUTLER_V5_PLUGIN_EXECUTION=on" }
  }
  const composesRaw = record["composes"]
  const composes: { kind: CapabilityKind; name: string }[] = []
  if (composesRaw !== undefined) {
    if (!Array.isArray(composesRaw))
      return { ok: false, reason: "plugin.composes must be an array" }
    for (const entryRaw of composesRaw) {
      const item = asRecord(entryRaw)
      if (!item) return { ok: false, reason: "plugin.composes[] must be an object" }
      const itemKind = item["kind"]
      const name = nonEmptyString(item["name"])
      if (!isCapabilityKind(itemKind) || name === null) {
        return { ok: false, reason: "plugin.composes[] requires kind and name" }
      }
      if (!CAPABILITY_NAME_RE.test(name)) {
        return { ok: false, reason: `invalid capability name "${name}"` }
      }
      composes.push({ kind: itemKind, name })
    }
  }
  if (entry === undefined && composes.length === 0) {
    return { ok: false, reason: "plugin requires entry or composes" }
  }
  return { ok: true, value: { composes, ...(entry === undefined ? {} : { entry }) } }
}

export function parseCapabilityManifest(
  raw: unknown,
  options: { readonly allowCodeExecution?: boolean } = {},
): ManifestParseResult {
  const record = asRecord(raw)
  if (!record) return { ok: false, reason: "manifest must be an object" }
  if (record["schemaVersion"] !== 1) {
    return { ok: false, reason: "manifest.schemaVersion must be 1" }
  }
  const kind = record["kind"]
  if (!isCapabilityKind(kind)) {
    return { ok: false, reason: "manifest.kind must be tool|skill|mcp|plugin" }
  }
  const name = nonEmptyString(record["name"])
  if (name === null || !CAPABILITY_NAME_RE.test(name)) {
    return { ok: false, reason: "manifest.name must match ^[a-z0-9][a-z0-9._-]{1,63}$" }
  }
  const version = nonEmptyString(record["version"])
  if (version === null) return { ok: false, reason: "manifest.version is required" }
  const description = nonEmptyString(record["description"])
  if (description === null) return { ok: false, reason: "manifest.description is required" }
  const exposure = record["exposure"] ?? "both"
  if (!isCapabilityExposure(exposure)) {
    return { ok: false, reason: "manifest.exposure must be butler|task|both" }
  }
  const delegatable = record["delegatable"]
  if (delegatable !== undefined && typeof delegatable !== "boolean") {
    return { ok: false, reason: "manifest.delegatable must be boolean" }
  }

  let permissions: CapabilityManifest["permissions"]
  if (record["permissions"] !== undefined) {
    const permissionsRaw = asRecord(record["permissions"])
    if (!permissionsRaw) return { ok: false, reason: "manifest.permissions must be an object" }
    const networkRaw = permissionsRaw["network"]
    const network = networkRaw === undefined ? undefined : stringList(networkRaw)
    if (networkRaw !== undefined && network === null) {
      return { ok: false, reason: "permissions.network must be a string array" }
    }
    const filesystem = permissionsRaw["filesystem"]
    if (filesystem !== undefined && !FILESYSTEM_MODES.has(String(filesystem))) {
      return {
        ok: false,
        reason: "permissions.filesystem must be none|workspace-read|workspace-write",
      }
    }
    permissions = {
      ...(network === undefined || network === null ? {} : { network }),
      ...(filesystem === undefined
        ? {}
        : { filesystem: filesystem as "none" | "workspace-read" | "workspace-write" }),
    }
  }

  const payloadKeys: CapabilityKind[] = ["skill", "mcp", "tool", "plugin"]
  const present = payloadKeys.filter((key) => record[key] !== undefined)
  if (present.length !== 1) {
    return { ok: false, reason: "manifest must contain exactly one of skill|mcp|tool|plugin" }
  }
  if (present[0] !== kind) {
    return { ok: false, reason: `manifest.kind=${kind} requires the ${kind} payload` }
  }

  const allowCodeExecution = options.allowCodeExecution === true
  let skill: CapabilityManifest["skill"]
  let mcp: CapabilityManifest["mcp"]
  let tool: CapabilityManifest["tool"]
  let plugin: CapabilityManifest["plugin"]
  if (kind === "skill") {
    const parsed = parseSkillPayload(record["skill"], kind)
    if (!parsed.ok) return parsed
    skill = parsed.value
  } else if (kind === "mcp") {
    const parsed = parseMcpPayload(record["mcp"], kind)
    if (!parsed.ok) return parsed
    mcp = parsed.value
  } else if (kind === "tool") {
    const parsed = parseToolPayload(record["tool"], kind)
    if (!parsed.ok) return parsed
    tool = parsed.value
  } else {
    const parsed = parsePluginPayload(record["plugin"], kind, { allowCodeExecution })
    if (!parsed.ok) return parsed
    plugin = parsed.value
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      kind,
      name,
      version,
      description,
      exposure,
      ...(delegatable === undefined ? {} : { delegatable }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(skill === undefined ? {} : { skill }),
      ...(mcp === undefined ? {} : { mcp }),
      ...(tool === undefined ? {} : { tool }),
      ...(plugin === undefined ? {} : { plugin }),
    },
  }
}

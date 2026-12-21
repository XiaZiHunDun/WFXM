/**
 * 通用 MCP 配置格式（与 Claude Desktop / Cursor / Pi 兼容的 `mcpServers`）。
 *
 * 仅做纯函数转换与校验：把外部配置变成能力中心的 `CapabilityManifest`，
 * 不读取环境变量、不落盘、不建立连接；明文密钥在清单校验阶段被拒绝。
 */
import {
  parseCapabilityManifest,
  type CapabilityManifest,
  type ManifestParseResult,
} from "./manifest.js"
import { isCapabilityExposure, type CapabilityExposure } from "./types.js"

export interface McpServerSpecInput {
  readonly serverId: string
  readonly transport?: string
  readonly url?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly tokenEnv?: string
  readonly tools?: readonly { readonly name: string; readonly risk?: "low" | "medium" | "high" }[]
  readonly exposure?: CapabilityExposure
  readonly version?: string
  readonly description?: string
}

export function normalizeMcpTransport(raw: unknown): "http" | "sse" | "stdio" | null {
  if (typeof raw !== "string") return null
  const value = raw.trim().toLowerCase()
  if (value === "http" || value === "streamable-http" || value === "streamablehttp") return "http"
  if (value === "sse") return "sse"
  if (value === "stdio") return "stdio"
  return null
}

/** 由结构化输入构造并校验 MCP 能力清单。 */
export function buildMcpCapabilityManifest(input: McpServerSpecInput): ManifestParseResult {
  const serverId = input.serverId.trim()
  const explicit = normalizeMcpTransport(input.transport)
  const transport =
    explicit ??
    (input.url !== undefined && input.url.trim().length > 0
      ? "http"
      : input.command !== undefined && input.command.trim().length > 0
        ? "stdio"
        : null)
  const mcp: Record<string, unknown> = {
    serverId,
    ...(transport === null ? {} : { transport }),
    ...(input.url === undefined ? {} : { url: input.url }),
    ...(input.command === undefined ? {} : { command: input.command }),
    ...(input.args === undefined ? {} : { args: [...input.args] }),
    ...(input.tokenEnv === undefined ? {} : { tokenEnv: input.tokenEnv }),
    ...(input.headers === undefined ? {} : { headers: { ...input.headers } }),
    ...(input.env === undefined ? {} : { env: { ...input.env } }),
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.tools === undefined
      ? {}
      : {
          tools: input.tools.map((tool) => ({
            name: tool.name,
            ...(tool.risk === undefined ? {} : { risk: tool.risk }),
          })),
        }),
  }
  return parseCapabilityManifest({
    schemaVersion: 1,
    kind: "mcp",
    name: serverId,
    version: input.version?.trim() || "1.0.0",
    description: input.description?.trim() || `MCP server ${serverId}`,
    exposure: input.exposure ?? "both",
    mcp,
  })
}

export interface ParsedMcpServer {
  readonly id: string
  readonly manifest: CapabilityManifest
}

export type McpServersConfigResult =
  | {
      readonly ok: true
      readonly servers: readonly ParsedMcpServer[]
      readonly skipped: readonly string[]
      readonly errors: readonly string[]
    }
  | { readonly ok: false; readonly reason: string }

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function stringRecord(value: unknown): Readonly<Record<string, string>> | null {
  const record = asRecord(value)
  if (!record) return null
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(record)) {
    if (typeof item !== "string") return null
    out[key] = item
  }
  return out
}

function parseTools(
  raw: unknown,
):
  | readonly { readonly name: string; readonly risk?: "low" | "medium" | "high" }[]
  | undefined
  | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return null
  const out: { name: string; risk?: "low" | "medium" | "high" }[] = []
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      out.push({ name: entry.trim() })
      continue
    }
    const record = asRecord(entry)
    if (!record) return null
    const name = typeof record["name"] === "string" ? record["name"].trim() : ""
    if (name.length === 0) return null
    const risk = record["risk"]
    if (risk !== undefined && risk !== "low" && risk !== "medium" && risk !== "high") return null
    out.push({ name, ...(risk === undefined ? {} : { risk }) })
  }
  return out
}

/**
 * 解析标准 `{"mcpServers": {...}}` 配置。逐条校验并收集错误，单条失败不影响其它条目。
 */
export function parseMcpServersConfig(
  raw: unknown,
  options: { readonly defaultExposure?: CapabilityExposure } = {},
): McpServersConfigResult {
  const root = asRecord(raw)
  if (!root) return { ok: false, reason: "配置必须是 JSON 对象" }
  const serversRaw = root["mcpServers"]
  if (serversRaw === undefined) {
    return { ok: false, reason: '配置需包含 "mcpServers" 对象' }
  }
  const serversRecord = asRecord(serversRaw)
  if (!serversRecord) return { ok: false, reason: "mcpServers 必须是对象" }

  const servers: ParsedMcpServer[] = []
  const skipped: string[] = []
  const errors: string[] = []

  for (const [rawId, rawEntry] of Object.entries(serversRecord)) {
    const id = rawId.trim()
    if (id.length === 0) {
      errors.push("(未命名): server id 不能为空")
      continue
    }
    const entry = asRecord(rawEntry)
    if (!entry) {
      errors.push(`${id}: server 配置必须是对象`)
      continue
    }
    if (entry["disabled"] === true) {
      skipped.push(id)
      continue
    }

    const transportRaw = entry["type"] ?? entry["transport"]
    let transport: "http" | "sse" | "stdio" | undefined
    if (transportRaw !== undefined) {
      const normalized = normalizeMcpTransport(transportRaw)
      if (normalized === null) {
        errors.push(`${id}: 不支持的 transport "${String(transportRaw)}"`)
        continue
      }
      transport = normalized
    }
    if (entry["args"] !== undefined) {
      const args = entry["args"]
      if (!Array.isArray(args) || args.some((part) => typeof part !== "string")) {
        errors.push(`${id}: args 必须是字符串数组`)
        continue
      }
    }
    const envRaw = entry["env"]
    const childEnv = envRaw === undefined ? undefined : stringRecord(envRaw)
    if (envRaw !== undefined && childEnv === null) {
      errors.push(`${id}: env 必须是字符串键值对象`)
      continue
    }
    const headersRaw = entry["headers"]
    const headers = headersRaw === undefined ? undefined : stringRecord(headersRaw)
    if (headersRaw !== undefined && headers === null) {
      errors.push(`${id}: headers 必须是字符串键值对象`)
      continue
    }
    const cwd = entry["cwd"]
    if (cwd !== undefined && typeof cwd !== "string") {
      errors.push(`${id}: cwd 必须是字符串`)
      continue
    }
    const tokenEnv = entry["tokenEnv"]
    if (tokenEnv !== undefined && typeof tokenEnv !== "string") {
      errors.push(`${id}: tokenEnv 必须是字符串`)
      continue
    }
    const exposureRaw = entry["exposure"]
    if (exposureRaw !== undefined && !isCapabilityExposure(exposureRaw)) {
      errors.push(`${id}: exposure 必须是 butler|task|both`)
      continue
    }
    const toolsRaw = entry["tools"] ?? entry["includeTools"]
    const tools = parseTools(toolsRaw)
    if (tools === null) {
      errors.push(`${id}: tools 必须是工具名数组或 {name, risk} 数组`)
      continue
    }

    const exposure = exposureRaw === undefined ? options.defaultExposure : exposureRaw
    const built = buildMcpCapabilityManifest({
      serverId: id,
      ...(transport === undefined ? {} : { transport }),
      ...(typeof entry["url"] === "string" ? { url: entry["url"] } : {}),
      ...(typeof entry["command"] === "string" ? { command: entry["command"] } : {}),
      ...(Array.isArray(entry["args"]) ? { args: entry["args"] as string[] } : {}),
      ...(childEnv === null || childEnv === undefined ? {} : { env: childEnv }),
      ...(headers === null || headers === undefined ? {} : { headers }),
      ...(typeof cwd === "string" ? { cwd } : {}),
      ...(typeof tokenEnv === "string" ? { tokenEnv } : {}),
      ...(tools === undefined ? {} : { tools }),
      ...(exposure === undefined ? {} : { exposure }),
      ...(typeof entry["version"] === "string" ? { version: entry["version"] } : {}),
      ...(typeof entry["description"] === "string" ? { description: entry["description"] } : {}),
    })
    if (!built.ok) {
      errors.push(`${id}: ${built.reason}`)
      continue
    }
    servers.push({ id, manifest: built.manifest })
  }

  return { ok: true, servers, skipped, errors }
}

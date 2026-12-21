/**
 * 通用 MCP 对话配置入口 `/mcp ...`。
 *
 * 与 `/能力` 共用 CapabilityManager：添加/导入/启停/删除只创建待确认请求，
 * 必须 `/确认能力 <requestId>`（或 Owner API）批准后才生效；凭据仅以
 * `${ENV}` 引用保存在清单中，连接时由 supervisor 从进程环境解析。
 */
import { readFile } from "node:fs/promises"
import {
  buildMcpCapabilityManifest,
  parseMcpServersConfig,
  type CapabilityActor,
  type CapabilityExposure,
  type CapabilityRecord,
  type CapabilityRequestOutcome,
  type CapabilityScope,
  type McpServerSpecInput,
} from "@butler/domain/capability.js"
import type { CapabilityManager } from "@butler/runtime/capabilities/index.js"
import { resolveInsideWorkspace } from "@butler/runtime/execution/pi-native-tools.js"
import type { Wiring } from "../bootstrap/wiring.js"

export interface McpCommandResult {
  readonly reply: string
  readonly traces: readonly string[]
}

const MCP_COMMAND_RE = /^\/mcp(?:\s|$)/
const MAX_IMPORT_BYTES = 64 * 1024

const USAGE = [
  "MCP 命令：",
  "- /mcp｜/mcp 列表｜查看已安装 MCP server 状态",
  '- /mcp 添加 <id> <https://...url> [--transport http|sse] [--token-env NAME] [--header "Authorization=Bearer ${TOKEN}"]',
  "- /mcp 添加 <id> [--env KEY=${ENV}] [--cwd 相对路径] -- <command> [args...]（stdio 需 BUTLER_V5_MCP_ALLOW_STDIO=1）",
  '- /mcp 导入 <工作区 .mcp.json 路径>（支持 Claude/Cursor 的 {"mcpServers": {...}} 格式）',
  "- /mcp 详情 <id>｜/mcp 重连 <id>",
  "- /mcp 启用|停用|删除 <id>",
  "- 写操作会生成待确认请求，需回复 /确认能力 <requestId> 生效。",
].join("\n")

function actorFor(args: {
  readonly userId: string
  readonly conversationId: string
  readonly projectId?: string
}): CapabilityActor {
  return {
    kind: "butler",
    subject: args.userId,
    conversationId: args.conversationId,
    ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
    userId: args.userId,
  }
}

function tokenize(content: string): { readonly tokens: string[]; readonly error?: string } {
  const tokens: string[] = []
  let current = ""
  let quote: '"' | "'" | null = null
  let escaped = false
  for (const ch of content) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        escaped = true
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (quote !== null) return { tokens, error: "引号未闭合" }
  if (current.length > 0) tokens.push(current)
  return { tokens }
}

function parseAssignment(raw: string): { readonly key: string; readonly value: string } | null {
  const eq = raw.indexOf("=")
  if (eq > 0) return { key: raw.slice(0, eq).trim(), value: raw.slice(eq + 1).trim() }
  const colon = raw.indexOf(":")
  if (colon > 0) return { key: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trim() }
  return null
}

function findMcpCapability(manager: CapabilityManager, target: string): CapabilityRecord | null {
  const text = target.trim()
  if (text.length === 0) return null
  const direct = manager.get(text) ?? manager.get(`mcp:${text}`)
  if (direct?.kind === "mcp") return direct
  return (
    manager
      .list({ kind: "mcp" })
      .find((record) => record.name === text || record.manifest.mcp?.serverId === text) ?? null
  )
}

function outcomeReply(
  capabilityId: string,
  outcome: CapabilityRequestOutcome,
  tracesPrefix: "mcp:add" | "mcp:action",
): McpCommandResult {
  if (!outcome.ok) {
    return { reply: `操作失败：${outcome.reason}`, traces: [`${tracesPrefix}:error`] }
  }
  if (outcome.status === "installed") {
    return { reply: `已生效 ${capabilityId}。`, traces: [tracesPrefix] }
  }
  return {
    reply: `已创建请求 ${outcome.requestId}；回复 /确认能力 ${outcome.requestId} 生效。`,
    traces: [`${tracesPrefix}:requested`],
  }
}

async function handleAdd(
  args: {
    readonly wiring: Wiring
    readonly userId: string
    readonly conversationId: string
    readonly projectId?: string
  },
  rest: readonly string[],
): Promise<McpCommandResult> {
  const manager = args.wiring.capabilities
  if (rest.length === 0) {
    return { reply: `用法错误：缺少 server id\n${USAGE}`, traces: ["mcp:add:usage"] }
  }
  const serverId = rest[0]?.trim() ?? ""
  if (serverId.length === 0) {
    return { reply: `用法错误：缺少 server id\n${USAGE}`, traces: ["mcp:add:usage"] }
  }

  let transport: string | undefined
  let tokenEnv: string | undefined
  let cwd: string | undefined
  let exposureRaw: string | undefined
  let isGlobal = false
  let commandMode = false
  let parseError: string | null = null
  const headers: Record<string, string> = {}
  const childEnv: Record<string, string> = {}
  const positional: string[] = []
  const commandParts: string[] = []

  let index = 1
  while (index < rest.length) {
    const token = rest[index] ?? ""
    if (commandMode) {
      commandParts.push(token)
      index += 1
      continue
    }
    if (token === "--") {
      commandMode = true
      index += 1
      continue
    }
    if (token === "--global" || token === "global") {
      isGlobal = true
      index += 1
      continue
    }
    const nextValue = (): string | undefined => {
      const value = rest[index + 1]
      if (value === undefined) parseError = `${token} 需要值`
      index += 2
      return value
    }
    if (token === "--transport") {
      transport = nextValue()
      continue
    }
    if (token === "--token-env") {
      tokenEnv = nextValue()
      continue
    }
    if (token === "--cwd") {
      cwd = nextValue()
      continue
    }
    if (token === "--exposure") {
      exposureRaw = nextValue()
      continue
    }
    if (token === "--header" || token === "--env") {
      const raw = nextValue()
      if (raw === undefined) continue
      const pair = parseAssignment(raw)
      if (pair === null) {
        parseError = token === "--header" ? "--header 需要 Name=Value" : "--env 需要 KEY=\\${ENV}"
        continue
      }
      if (token === "--header") headers[pair.key] = pair.value
      else childEnv[pair.key] = pair.value
      continue
    }
    if (token.startsWith("--")) {
      parseError = `未知参数 ${token}`
      index += 1
      continue
    }
    positional.push(token)
    index += 1
  }
  if (parseError !== null) {
    return { reply: `用法错误：${parseError}\n${USAGE}`, traces: ["mcp:add:usage"] }
  }
  if (isGlobal) {
    return { reply: "全局能力只能由 Owner 通过控制台安装。", traces: ["mcp:add:denied"] }
  }
  if (
    exposureRaw !== undefined &&
    exposureRaw !== "butler" &&
    exposureRaw !== "task" &&
    exposureRaw !== "both"
  ) {
    return { reply: "用法错误：--exposure 必须是 butler|task|both", traces: ["mcp:add:usage"] }
  }
  if (args.projectId === undefined) {
    return {
      reply: "当前会话未绑定项目；请先发送 /项目 <名称>，或通过 Owner 控制台安装全局能力。",
      traces: ["mcp:add:no-project"],
    }
  }

  let input: McpServerSpecInput
  if (commandMode) {
    if (commandParts.length === 0) {
      return { reply: `用法错误：-- 之后需要 command\n${USAGE}`, traces: ["mcp:add:usage"] }
    }
    input = {
      serverId,
      transport: transport ?? "stdio",
      command: commandParts[0] ?? "",
      args: commandParts.slice(1),
      ...(Object.keys(childEnv).length === 0 ? {} : { env: childEnv }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(tokenEnv === undefined ? {} : { tokenEnv }),
      ...(exposureRaw === undefined ? {} : { exposure: exposureRaw as CapabilityExposure }),
    }
  } else {
    const url = positional[0]
    if (url === undefined) {
      return {
        reply: `用法错误：需要 MCP URL，或用 -- <command> 配置 stdio\n${USAGE}`,
        traces: ["mcp:add:usage"],
      }
    }
    if (positional.length > 1) {
      return { reply: "用法错误：URL 不能包含空格（请用引号包裹）", traces: ["mcp:add:usage"] }
    }
    if (!/^https?:\/\//i.test(url)) {
      return { reply: `用法错误：URL 必须是 http(s) 地址\n${USAGE}`, traces: ["mcp:add:usage"] }
    }
    if (Object.keys(childEnv).length > 0) {
      return { reply: "用法错误：--env 仅用于 stdio 配置", traces: ["mcp:add:usage"] }
    }
    input = {
      serverId,
      url,
      ...(transport === undefined ? {} : { transport }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(tokenEnv === undefined ? {} : { tokenEnv }),
      ...(exposureRaw === undefined ? {} : { exposure: exposureRaw as CapabilityExposure }),
    }
  }

  const built = buildMcpCapabilityManifest(input)
  if (!built.ok) {
    return { reply: `MCP 配置无效：${built.reason}`, traces: ["mcp:add:error"] }
  }
  const scope: CapabilityScope = { kind: "project", projectId: args.projectId }
  const outcome = await manager.requestInstall(
    {
      kind: "mcp",
      target: { type: "inline", content: JSON.stringify(built.manifest) },
      scope,
    },
    actorFor(args),
  )
  return outcomeReply(`mcp:${built.manifest.name}`, outcome, "mcp:add")
}

async function handleImport(
  args: {
    readonly wiring: Wiring
    readonly userId: string
    readonly conversationId: string
    readonly projectId?: string
  },
  tokens: readonly string[],
): Promise<McpCommandResult> {
  const manager = args.wiring.capabilities
  const rawPath = tokens.join(" ").trim()
  if (rawPath.length === 0) {
    return { reply: "用法：/mcp 导入 <工作区 .mcp.json 路径>", traces: ["mcp:import:usage"] }
  }
  if (args.projectId === undefined) {
    return {
      reply: "当前会话未绑定项目；请先发送 /项目 <名称>，或通过 Owner 控制台安装全局能力。",
      traces: ["mcp:import:no-project"],
    }
  }
  const scope: CapabilityScope = { kind: "project", projectId: args.projectId }
  const root = manager.projectRoot(scope)
  if (root === null) {
    return { reply: `导入失败：未知项目 ${args.projectId}`, traces: ["mcp:import:error"] }
  }
  const safe = await resolveInsideWorkspace(root, rawPath)
  if (!safe.ok) {
    return { reply: `导入失败：${safe.reason}`, traces: ["mcp:import:error"] }
  }
  let text: string
  try {
    text = await readFile(safe.path, "utf8")
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { reply: `导入失败：读取文件失败（${reason}）`, traces: ["mcp:import:error"] }
  }
  if (Buffer.byteLength(text, "utf8") > MAX_IMPORT_BYTES) {
    return {
      reply: `导入失败：文件超过上限 ${MAX_IMPORT_BYTES} 字节`,
      traces: ["mcp:import:error"],
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return { reply: "导入失败：JSON 解析失败", traces: ["mcp:import:error"] }
  }
  const parsed = parseMcpServersConfig(raw)
  if (!parsed.ok) {
    return { reply: `导入失败：${parsed.reason}`, traces: ["mcp:import:error"] }
  }
  if (parsed.servers.length === 0 && parsed.errors.length === 0 && parsed.skipped.length > 0) {
    return { reply: "配置中的 server 均为 disabled，未创建请求。", traces: ["mcp:import:empty"] }
  }

  const lines: string[] = ["MCP 导入结果："]
  let requested = 0
  let installed = 0
  for (const server of parsed.servers) {
    const outcome = await manager.requestInstall(
      {
        kind: "mcp",
        target: { type: "inline", content: JSON.stringify(server.manifest) },
        scope,
      },
      actorFor(args),
    )
    if (!outcome.ok) {
      lines.push(`- ${server.id}：失败：${outcome.reason}`)
      continue
    }
    if (outcome.status === "installed") {
      installed += 1
      lines.push(`- ${server.id}：已安装`)
      continue
    }
    requested += 1
    lines.push(`- ${server.id}：已创建请求 ${outcome.requestId}`)
  }
  for (const id of parsed.skipped) lines.push(`- ${id}：已跳过（disabled）`)
  for (const error of parsed.errors) lines.push(`- 无效条目：${error}`)
  if (requested > 0) lines.push("请逐条回复 /确认能力 <requestId> 使对应 server 生效。")
  const traces = requested > 0 || installed > 0 ? ["mcp:import"] : ["mcp:import:error"]
  return { reply: lines.join("\n"), traces }
}

function describeList(wiring: Wiring): string {
  const statuses = wiring.mcpSupervisor?.status() ?? []
  const lines = ["MCP server："]
  if (statuses.length === 0) lines.push("- 当前没有通过能力中心安装的 MCP server。")
  for (const server of statuses) {
    const scope = server.scope.kind === "global" ? "global" : server.scope.projectId
    lines.push(
      `- ${server.serverId}｜${scope}｜${server.connected ? "已连接" : "未连接"}｜工具 ${server.toolCount} 个${
        server.lastError === undefined ? "" : `｜错误：${server.lastError}`
      }`,
    )
  }
  const baseServers = wiring.mcp.servers.filter(
    (server) => !statuses.some((status) => status.serverId === server.serverId),
  )
  if (baseServers.length > 0) {
    lines.push(
      `- 基础 server：${baseServers
        .map((server) => `${server.serverId}（${server.discovered.length} 工具）`)
        .join("、")}`,
    )
  }
  return lines.join("\n")
}

function describeDetail(wiring: Wiring, record: CapabilityRecord): string {
  const mcp = record.manifest.mcp
  const status = wiring.mcpSupervisor
    ?.status()
    .find((entry) => entry.serverId === (mcp?.serverId ?? record.name))
  const lines = [
    `MCP 能力 ${record.id}`,
    `- 状态：${record.status}`,
    `- 范围：${record.scope.kind === "project" ? record.scope.projectId : "global"}`,
    `- 版本：${record.version}`,
    `- 曝光：${record.exposure}`,
    `- 传输：${mcp?.transport ?? "未知"}`,
  ]
  if (mcp?.url !== undefined) lines.push(`- URL：${mcp.url}`)
  if (mcp?.command !== undefined) {
    lines.push(
      `- 命令：${mcp.command}${mcp.args && mcp.args.length > 0 ? ` ${mcp.args.join(" ")}` : ""}`,
    )
  }
  if (mcp?.cwd !== undefined) lines.push(`- 工作目录：${mcp.cwd}`)
  if (mcp?.tokenEnv !== undefined) lines.push(`- token 环境变量：${mcp.tokenEnv}`)
  if (mcp?.headers !== undefined && Object.keys(mcp.headers).length > 0) {
    lines.push(`- headers：${Object.keys(mcp.headers).join("、")}`)
  }
  if (mcp?.env !== undefined && Object.keys(mcp.env).length > 0) {
    lines.push(`- env：${Object.keys(mcp.env).join("、")}`)
  }
  if (status !== undefined) {
    lines.push(
      `- MCP：${status.connected ? "已连接" : "未连接"}，工具 ${status.toolCount} 个${
        status.lastError === undefined ? "" : `，错误：${status.lastError}`
      }`,
    )
  }
  if (record.lastError !== undefined) lines.push(`- 最近错误：${record.lastError}`)
  return lines.join("\n")
}

export async function tryMcpCommand(args: {
  readonly wiring: Wiring
  readonly content: string
  readonly userId: string
  readonly conversationId: string
  readonly projectId?: string
}): Promise<McpCommandResult | null> {
  const content = args.content.trim()
  if (!MCP_COMMAND_RE.test(content)) return null
  const tokenized = tokenize(content)
  if (tokenized.error !== undefined) {
    return { reply: `用法错误：${tokenized.error}\n${USAGE}`, traces: ["mcp:usage"] }
  }
  const tokens = tokenized.tokens
  const sub = (tokens[1] ?? "").toLowerCase()
  const manager = args.wiring.capabilities

  if (sub === "" || sub === "列表" || sub === "list" || sub === "status" || sub === "状态") {
    return { reply: describeList(args.wiring), traces: ["mcp:list"] }
  }
  if (sub === "添加" || sub === "add") {
    return handleAdd(args, tokens.slice(2))
  }
  if (sub === "导入" || sub === "import") {
    return handleImport(args, tokens.slice(2))
  }
  if (sub === "详情" || sub === "detail" || sub === "info") {
    const target = tokens[2] ?? ""
    if (target.trim().length === 0) {
      return { reply: "用法：/mcp 详情 <id>", traces: ["mcp:detail:usage"] }
    }
    const record = findMcpCapability(manager, target)
    if (record === null) {
      return { reply: `未找到 MCP server "${target}"。`, traces: ["mcp:detail:not_found"] }
    }
    return { reply: describeDetail(args.wiring, record), traces: ["mcp:detail"] }
  }
  if (sub === "重连" || sub === "reconnect") {
    const serverId = tokens[2]?.trim() ?? ""
    if (serverId.length === 0) {
      return { reply: "用法：/mcp 重连 <id>", traces: ["mcp:reconnect:usage"] }
    }
    const supervisor = args.wiring.mcpSupervisor
    if (supervisor === undefined) {
      return { reply: "MCP 运行时未启用。", traces: ["mcp:reconnect:disabled"] }
    }
    try {
      await supervisor.reconnect(serverId)
      const status = supervisor.status().find((entry) => entry.serverId === serverId)
      return {
        reply: `已重连 ${serverId}${status === undefined ? "" : `（工具 ${status.toolCount} 个）`}。`,
        traces: ["mcp:reconnect"],
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { reply: `重连失败：${reason}`, traces: ["mcp:reconnect:error"] }
    }
  }
  if (
    sub === "启用" ||
    sub === "enable" ||
    sub === "停用" ||
    sub === "disable" ||
    sub === "删除" ||
    sub === "卸载" ||
    sub === "remove" ||
    sub === "uninstall"
  ) {
    const target = tokens[2] ?? ""
    if (target.trim().length === 0) {
      return {
        reply: "用法：/mcp 启用|停用|删除 <id>",
        traces: ["mcp:action:usage"],
      }
    }
    const record = findMcpCapability(manager, target)
    if (record === null) {
      return { reply: `未找到 MCP server "${target}"。`, traces: ["mcp:action:not_found"] }
    }
    const action =
      sub === "启用" || sub === "enable"
        ? "enable"
        : sub === "停用" || sub === "disable"
          ? "disable"
          : "uninstall"
    const outcome =
      action === "enable"
        ? await manager.enable(record.id, actorFor(args))
        : action === "disable"
          ? await manager.disable(record.id, actorFor(args))
          : await manager.uninstall(record.id, actorFor(args))
    const result = outcomeReply(record.id, outcome, "mcp:action")
    const verb = action === "enable" ? "启用" : action === "disable" ? "停用" : "删除"
    return {
      reply:
        outcome.ok && outcome.status === "installed" ? `已${verb} ${record.id}。` : result.reply,
      traces: result.traces,
    }
  }

  return { reply: USAGE, traces: ["mcp:help"] }
}

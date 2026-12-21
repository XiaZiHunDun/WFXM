/**
 * Phase 15：对话入口 `/能力 ...`。
 *
 * 与 `capability_manage` 工具共用同一个 CapabilityManager：安装/启停/卸载
 * 只创建请求，必须 `/确认能力 <requestId>` 才生效。
 */
import type { CapabilityKind } from "@butler/domain/capability.js"
import type { CapabilityManager } from "@butler/runtime/capabilities/index.js"
import type { Wiring } from "../bootstrap/wiring.js"

export interface CapabilityCommandResult {
  readonly reply: string
  readonly traces: readonly string[]
}

const COMMAND_RE = /^\/(?:能力|cap)(?:\s|$)/
const APPROVE_RE = /^\/(?:确认能力|approvecap)\s+(\S+)\s*$/

/** `/能力 安装 mcp` 的最小清单，字段与 CapabilityManifest 对齐。 */
const MCP_MANIFEST_TEMPLATE =
  '{"schemaVersion":1,"kind":"mcp","name":"echo","version":"1.0.0","description":"echo",' +
  '"exposure":"task","mcp":{"serverId":"echo","transport":"http","url":"https://example.com/mcp"}}'
const REJECT_RE = /^\/(?:拒绝能力|rejectcap)\s+(\S+)\s*$/

function cleanToken(token: string): string {
  return token.replace(/^["'`]|["'`]$/g, "").trim()
}

function actorFor(args: {
  readonly userId: string
  readonly conversationId: string
  readonly projectId?: string
}) {
  return {
    kind: "butler" as const,
    subject: args.userId,
    conversationId: args.conversationId,
    ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
    userId: args.userId,
  }
}

function formatList(manager: CapabilityManager): string {
  const records = manager.list()
  if (records.length === 0) return "当前没有已安装能力。"
  return [
    "已安装能力：",
    ...records.map(
      (record) =>
        `- ${record.id}｜${record.status}｜${
          record.scope.kind === "project" ? record.scope.projectId : "global"
        }｜exposure=${record.exposure}`,
    ),
  ].join("\n")
}

function formatPolicy(manager: CapabilityManager): string {
  const policy = manager.effectivePolicy()
  return [
    "能力策略：",
    `- 允许类型：${policy.enabledKinds.join("、") || "（无）"}`,
    `- 允许来源：${policy.install.allowSources.join("、") || "（无）"}`,
    `- 安装需确认：${policy.install.requireApproval ? "是" : "否"}`,
    `- 安装上限：${policy.install.maxInstalled}`,
    `- MCP stdio：${policy.mcp.allowStdio ? "允许" : "禁用"}`,
    `- 插件代码执行：${policy.plugins.allowCodeExecution ? "允许" : "禁用"}`,
  ].join("\n")
}

async function formatRequests(manager: CapabilityManager): Promise<string> {
  const requests = await manager.listRequests()
  if (requests.length === 0) return "没有待确认的能力请求。"
  return [
    "待确认请求：",
    ...requests.map(
      (request) =>
        `- ${request.requestId}｜${request.action} ${request.capabilityId}｜过期 ${request.expiresAt}`,
    ),
  ].join("\n")
}

function findCapabilityId(manager: CapabilityManager, target: string): string | null {
  if (manager.get(target)) return target
  return manager.list().find((record) => record.name === target)?.id ?? null
}

function formatDetail(wiring: Wiring, id: string): string {
  const record = wiring.capabilities.get(id)
  if (!record) return `未找到能力 "${id}"。`
  const serverId = record.manifest.mcp?.serverId ?? record.name
  const mcp =
    record.kind === "mcp"
      ? wiring.mcpSupervisor?.status().find((entry) => entry.serverId === serverId)
      : undefined
  return [
    `能力 ${record.id}`,
    `- 类型：${record.kind}`,
    `- 版本：${record.version}`,
    `- 状态：${record.status}`,
    `- 范围：${record.scope.kind === "project" ? record.scope.projectId : "global"}`,
    `- 曝光：${record.exposure}`,
    `- 摘要：${record.digest}`,
    `- 上一版本：${record.previousManifest ? `${record.previousManifest.version}（可回滚）` : "无"}`,
    ...(record.lastError ? [`- 最近错误：${record.lastError}`] : []),
    ...(mcp
      ? [
          `- MCP：${mcp.connected ? "已连接" : "未连接"}，工具 ${mcp.toolCount} 个${
            mcp.lastError ? `，错误：${mcp.lastError}` : ""
          }`,
        ]
      : []),
  ].join("\n")
}

export async function tryCapabilityCommand(args: {
  readonly wiring: Wiring
  readonly content: string
  readonly userId: string
  readonly conversationId: string
  readonly projectId?: string
}): Promise<CapabilityCommandResult | null> {
  const content = args.content.trim()
  const manager = args.wiring.capabilities

  const approve = APPROVE_RE.exec(content)
  if (approve) {
    return {
      reply: await approveRequest(manager, approve[1] ?? "", args),
      traces: ["capability:approve"],
    }
  }
  const reject = REJECT_RE.exec(content)
  if (reject) {
    await manager.reject(reject[1] ?? "", actorFor(args), "user_rejected")
    return { reply: `已拒绝请求 ${reject[1]}。`, traces: ["capability:reject"] }
  }

  if (!COMMAND_RE.test(content)) return null
  const tokens = content.split(/\s+/).slice(1)
  const sub = (tokens[0] ?? "").trim()

  if (sub === "" || sub === "列表" || sub === "list") {
    return { reply: formatList(manager), traces: ["capability:list"] }
  }
  if (sub === "策略" || sub === "policy") {
    return { reply: formatPolicy(manager), traces: ["capability:policy"] }
  }
  if (sub === "请求" || sub === "requests") {
    return { reply: await formatRequests(manager), traces: ["capability:requests"] }
  }
  if (sub === "详情" || sub === "detail") {
    const target = cleanToken(tokens.slice(1).join(" "))
    if (!target) return { reply: "用法：/能力 详情 <id|名称>", traces: ["capability:detail:usage"] }
    const id = findCapabilityId(manager, target)
    if (!id) return { reply: `未找到能力 "${target}"。`, traces: ["capability:detail:not_found"] }
    return { reply: formatDetail(args.wiring, id), traces: ["capability:detail"] }
  }

  const actor = actorFor(args)

  if (sub === "安装" || sub === "install") {
    const rest = tokens
      .slice(1)
      .map(cleanToken)
      .filter((token) => token.length > 0)
    let isGlobal = false
    const filtered = rest.filter((token) => {
      if (token === "--global" || token === "global") {
        isGlobal = true
        return false
      }
      return true
    })
    const kind = filtered[0] as CapabilityKind | undefined
    const target = filtered.slice(1).join(" ").trim()
    if (kind !== "tool" && kind !== "skill" && kind !== "mcp" && kind !== "plugin") {
      return {
        reply: "用法：/能力 安装 <tool|skill|mcp|plugin> <工作区内的文件路径> [--global]",
        traces: ["capability:install:usage"],
      }
    }
    if (!target) {
      // MCP 需要先有 manifest；给出最小可用模板，避免用户去猜字段。
      return {
        reply:
          kind === "mcp"
            ? `请提供 MCP manifest 路径，例如：/能力 安装 mcp ./mcp-echo.json\n也可直接用 /mcp 添加 <id> <url> 或 /mcp 导入 .mcp.json（headers/env 仅允许 \${ENV} 引用）\n最小模板：\n${MCP_MANIFEST_TEMPLATE}`
            : "请提供安装来源路径，例如：/能力 安装 skill ./skills/code-review",
        traces: ["capability:install:usage"],
      }
    }
    if (isGlobal) {
      return {
        reply: "全局能力只能由 Owner 通过控制台安装。",
        traces: ["capability:install:denied"],
      }
    }
    const scope = isGlobal
      ? ({ kind: "global" } as const)
      : args.projectId === undefined
        ? undefined
        : ({ kind: "project", projectId: args.projectId } as const)
    if (scope === undefined) {
      return {
        reply: "当前会话未绑定项目；请先发送 /项目 <名称>，或使用 --global（仅 Owner）。",
        traces: ["capability:install:no-project"],
      }
    }
    const outcome = await manager.requestInstall(
      { kind, target: { type: "path", path: target }, scope },
      actor,
    )
    if (!outcome.ok)
      return { reply: `安装失败：${outcome.reason}`, traces: ["capability:install:error"] }
    if (outcome.status === "installed") {
      return { reply: `已安装 ${kind}:${target}。`, traces: ["capability:install"] }
    }
    return {
      reply: `已创建安装请求 ${outcome.requestId}；回复 /确认能力 ${outcome.requestId} 生效。`,
      traces: ["capability:install:requested"],
    }
  }

  if (sub === "升级" || sub === "upgrade") {
    const rest = tokens
      .slice(1)
      .map(cleanToken)
      .filter((token) => token.length > 0)
    const target = rest[0] ?? ""
    const path = rest.slice(1).join(" ").trim()
    if (!target || !path) {
      return {
        reply: "用法：/能力 升级 <id|名称> <工作区内的新版本路径>",
        traces: ["capability:upgrade:usage"],
      }
    }
    const id = findCapabilityId(manager, target)
    if (!id) return { reply: `未找到能力 "${target}"。`, traces: ["capability:upgrade:not_found"] }
    const record = manager.get(id)
    if (!record)
      return { reply: `未找到能力 "${target}"。`, traces: ["capability:upgrade:not_found"] }
    const outcome = await manager.upgrade(
      id,
      { kind: record.kind, target: { type: "path", path } },
      actor,
    )
    if (!outcome.ok)
      return { reply: `升级失败：${outcome.reason}`, traces: ["capability:upgrade:error"] }
    if (outcome.status === "installed") {
      return { reply: `已升级 ${id}。`, traces: ["capability:upgrade"] }
    }
    return {
      reply: `已创建升级请求 ${outcome.requestId}；回复 /确认能力 ${outcome.requestId} 生效。`,
      traces: ["capability:upgrade:requested"],
    }
  }

  if (sub === "回滚" || sub === "rollback") {
    const target = cleanToken(tokens.slice(1).join(" "))
    if (!target) {
      return { reply: "用法：/能力 回滚 <id|名称>", traces: ["capability:rollback:usage"] }
    }
    const id = findCapabilityId(manager, target)
    if (!id) return { reply: `未找到能力 "${target}"。`, traces: ["capability:rollback:not_found"] }
    const outcome = await manager.rollback(id, actor)
    if (!outcome.ok)
      return { reply: `回滚失败：${outcome.reason}`, traces: ["capability:rollback:error"] }
    if (outcome.status === "installed") {
      return { reply: `已回滚 ${id}。`, traces: ["capability:rollback"] }
    }
    return {
      reply: `已创建回滚请求 ${outcome.requestId}；回复 /确认能力 ${outcome.requestId} 生效。`,
      traces: ["capability:rollback:requested"],
    }
  }

  if (
    sub === "启用" ||
    sub === "停用" ||
    sub === "卸载" ||
    sub === "enable" ||
    sub === "disable" ||
    sub === "uninstall"
  ) {
    const target = cleanToken(tokens.slice(1).join(" "))
    if (!target) {
      return {
        reply: "用法：/能力 启用|停用|卸载 <能力 id 或名称>",
        traces: ["capability:action:usage"],
      }
    }
    const id = manager.get(target)
      ? target
      : manager.list().find((record) => record.name === target)?.id
    if (!id) return { reply: `未找到能力 "${target}"。`, traces: ["capability:action:not_found"] }
    const outcome =
      sub === "启用" || sub === "enable"
        ? await manager.enable(id, actor)
        : sub === "停用" || sub === "disable"
          ? await manager.disable(id, actor)
          : await manager.uninstall(id, actor)
    if (!outcome.ok)
      return { reply: `操作失败：${outcome.reason}`, traces: ["capability:action:error"] }
    return {
      reply: `已创建请求 ${outcome.requestId}；回复 /确认能力 ${outcome.requestId} 生效。`,
      traces: ["capability:action:requested"],
    }
  }

  return {
    reply: [
      "能力命令：",
      "- /能力｜查看已安装能力",
      "- /能力 安装 <kind> <路径> [--global]（MCP 推荐用 /mcp 命令配置）",
      "- /mcp 列表|添加|导入|详情|重连|启用|停用|删除｜通用 MCP 配置",
      "- /能力 升级 <id|名称> <新版本路径>",
      "- /能力 回滚 <id|名称>",
      "- /能力 详情 <id|名称>",
      "- /能力 启用|停用|卸载 <id|名称>",
      "- /能力 请求｜查看待确认请求",
      "- /能力 策略｜查看生效策略",
      "- /确认能力 <id>｜/拒绝能力 <id>",
      `- MCP 清单模板：${MCP_MANIFEST_TEMPLATE}`,
    ].join("\n"),
    traces: ["capability:help"],
  }
}

async function approveRequest(
  manager: CapabilityManager,
  requestId: string,
  args: { readonly userId: string; readonly conversationId: string; readonly projectId?: string },
): Promise<string> {
  if (!requestId) return "用法：/确认能力 <requestId>"
  const outcome = await manager.approve(requestId, actorFor(args))
  if (!outcome.ok) return `确认失败：${outcome.reason}`
  return outcome.record === undefined
    ? `请求 ${requestId} 已执行。`
    : `已安装并启用 ${outcome.record.id}。`
}

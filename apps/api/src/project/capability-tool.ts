/**
 * Phase 15：管家侧 `capability_manage` 工具。
 *
 * 只做两件事：查询列表；创建安装/启停/卸载请求。真正的落盘必须由
 * `/确认能力 <id>`（或 owner API）批准，避免模型绕开二次确认。
 */
import { buildMcpCapabilityManifest, type CapabilityExposure } from "@butler/domain/capability.js"
import type { CapabilityManager } from "@butler/runtime/capabilities/index.js"
import type { ButlerExtraTool } from "@butler/runtime/butler/butler-runtime.js"

const ACTIONS = ["list", "install", "enable", "disable", "uninstall"] as const
const MCP_TRANSPORTS = ["http", "sse", "stdio"] as const
const EXPOSURES = ["butler", "task", "both"] as const

function readStringRecord(
  raw: Record<string, unknown>,
  key: string,
):
  | { readonly ok: true; readonly value?: Readonly<Record<string, string>> }
  | {
      readonly ok: false
      readonly reason: string
    } {
  const value = raw[key]
  if (value === undefined) return { ok: true }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: `${key} 必须是字符串键值对象` }
  }
  const out: Record<string, string> = {}
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (typeof entryValue !== "string") {
      return { ok: false, reason: `${key}.${entryKey} 必须是字符串` }
    }
    out[entryKey] = entryValue
  }
  return { ok: true, value: out }
}

function actorOf(input: {
  readonly userId: string
  readonly conversationId: string
  readonly projectId?: string
}) {
  return {
    kind: "butler" as const,
    subject: input.userId,
    conversationId: input.conversationId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    userId: input.userId,
  }
}

function resolveId(manager: CapabilityManager, raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (manager.get(text)) return text
  const byName = manager.list().find((record) => record.name === text)
  return byName?.id ?? null
}

export function createCapabilityManageTool(manager: CapabilityManager): ButlerExtraTool {
  return {
    spec: {
      name: "capability_manage",
      description:
        "管理项目能力（tool/skill/mcp/plugin）。action=list 只读；install/enable/disable/uninstall " +
        "只会创建待确认请求，必须由用户回复 /确认能力 <id> 才会生效。不要声称已安装。" +
        "安装 MCP 可直接传 url（http/sse）或 command（stdio）等参数；headers/env 仅允许 ${ENV} 引用。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTIONS] },
          kind: { type: "string", enum: ["tool", "skill", "mcp", "plugin"] },
          name: { type: "string", description: "能力名称或 id（启停/卸载时使用）" },
          path: { type: "string", description: "安装来源：项目工作区内的文件路径" },
          global: { type: "boolean", description: "是否安装为全局能力（仅 Owner）" },
          serverId: { type: "string", description: "MCP server id（mcp 内联配置时使用）" },
          transport: { type: "string", enum: [...MCP_TRANSPORTS], description: "MCP 传输方式" },
          url: { type: "string", description: "MCP HTTP/SSE 端点 URL" },
          command: { type: "string", description: "MCP stdio 命令" },
          args: {
            type: "array",
            items: { type: "string" },
            description: "MCP stdio 命令参数",
          },
          tokenEnv: { type: "string", description: "MCP Bearer token 所在的环境变量名" },
          headers: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
              'MCP HTTP 请求头，值只能是 ${ENV} 引用，如 {"Authorization":"Bearer ${TOKEN}"}',
          },
          env: {
            type: "object",
            additionalProperties: { type: "string" },
            description: 'MCP stdio 子进程环境，值只能是 ${ENV} 引用，如 {"API_KEY":"${API_KEY}"}',
          },
          cwd: { type: "string", description: "MCP stdio 子进程工作目录（项目内相对路径）" },
          exposure: {
            type: "string",
            enum: [...EXPOSURES],
            description: "能力暴露层：butler|task|both",
          },
        },
        required: ["action"],
      },
    },
    async execute(raw, input) {
      const action = typeof raw["action"] === "string" ? raw["action"] : ""
      if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) {
        return "[error] action 必须是 list|install|enable|disable|uninstall"
      }
      if (action === "list") {
        const records = manager.list()
        const pending = await manager.listRequests()
        if (records.length === 0) {
          return pending.length === 0
            ? "当前没有已安装能力。"
            : ["当前没有已安装能力。", `待确认请求：${pending.length}`].join("\n")
        }
        const lines = records.map(
          (record) =>
            `- ${record.id}（${record.status}，${record.scope.kind === "project" ? record.scope.projectId : "global"}，exposure=${record.exposure}）`,
        )
        return [`已安装能力：`, ...lines, `待确认请求：${pending.length}`].join("\n")
      }

      const kind = typeof raw["kind"] === "string" ? raw["kind"] : ""
      const name = typeof raw["name"] === "string" ? raw["name"].trim() : ""
      const actor = actorOf(input)

      if (action === "install") {
        if (kind !== "tool" && kind !== "skill" && kind !== "mcp" && kind !== "plugin") {
          return "[error] install 需要 kind=tool|skill|mcp|plugin"
        }
        const path = typeof raw["path"] === "string" ? raw["path"].trim() : ""
        const isGlobal = raw["global"] === true
        if (isGlobal) {
          return "[error] 全局能力只能由 Owner 通过控制台安装"
        }
        const scope = isGlobal
          ? ({ kind: "global" } as const)
          : input.projectId === undefined
            ? undefined
            : ({ kind: "project", projectId: input.projectId } as const)
        if (scope === undefined) return "[error] 当前会话未绑定项目；请先选择项目"

        if (kind === "mcp" && path.length === 0) {
          const url = typeof raw["url"] === "string" ? raw["url"].trim() : ""
          const command = typeof raw["command"] === "string" ? raw["command"].trim() : ""
          if (url.length === 0 && command.length === 0) {
            return "[error] install mcp 需要 path，或提供 url/command 等 MCP 连接参数"
          }
          const serverIdRaw = typeof raw["serverId"] === "string" ? raw["serverId"].trim() : ""
          const serverId = serverIdRaw.length > 0 ? serverIdRaw : name
          if (serverId.length === 0) return "[error] install mcp 需要 serverId"
          const headers = readStringRecord(raw, "headers")
          if (!headers.ok) return `[error] ${headers.reason}`
          const env = readStringRecord(raw, "env")
          if (!env.ok) return `[error] ${env.reason}`
          const argsRaw = raw["args"]
          let args: readonly string[] | undefined
          if (argsRaw !== undefined) {
            if (!Array.isArray(argsRaw) || argsRaw.some((part) => typeof part !== "string")) {
              return "[error] args 必须是字符串数组"
            }
            args = argsRaw as string[]
          }
          const transportRaw = typeof raw["transport"] === "string" ? raw["transport"] : undefined
          if (
            transportRaw !== undefined &&
            !MCP_TRANSPORTS.includes(transportRaw as (typeof MCP_TRANSPORTS)[number])
          ) {
            return "[error] transport 必须是 http|sse|stdio"
          }
          const exposureRaw = typeof raw["exposure"] === "string" ? raw["exposure"] : undefined
          if (
            exposureRaw !== undefined &&
            !EXPOSURES.includes(exposureRaw as (typeof EXPOSURES)[number])
          ) {
            return "[error] exposure 必须是 butler|task|both"
          }
          const built = buildMcpCapabilityManifest({
            serverId,
            ...(transportRaw === undefined ? {} : { transport: transportRaw }),
            ...(url.length === 0 ? {} : { url }),
            ...(command.length === 0 ? {} : { command }),
            ...(args === undefined ? {} : { args }),
            ...(headers.value === undefined ? {} : { headers: headers.value }),
            ...(env.value === undefined ? {} : { env: env.value }),
            ...(typeof raw["cwd"] === "string" && raw["cwd"].trim().length > 0
              ? { cwd: raw["cwd"].trim() }
              : {}),
            ...(typeof raw["tokenEnv"] === "string" && raw["tokenEnv"].trim().length > 0
              ? { tokenEnv: raw["tokenEnv"].trim() }
              : {}),
            ...(exposureRaw === undefined ? {} : { exposure: exposureRaw as CapabilityExposure }),
          })
          if (!built.ok) return `[error] MCP 配置无效：${built.reason}`
          const outcome = await manager.requestInstall(
            {
              kind,
              target: { type: "inline", content: JSON.stringify(built.manifest) },
              scope,
            },
            actor,
          )
          if (!outcome.ok) return `[error] ${outcome.reason}`
          if (outcome.status === "installed") return `已安装 mcp:${built.manifest.name}。`
          return `已创建安装请求 ${outcome.requestId}，请回复 /确认能力 ${outcome.requestId} 才会生效。`
        }

        if (!path) {
          return kind === "mcp"
            ? "[error] install mcp 需要 path，或提供 url/command 等 MCP 连接参数"
            : "[error] install 需要 path（项目工作区内的文件路径）"
        }
        const outcome = await manager.requestInstall(
          {
            kind,
            target: { type: "path", path },
            scope,
            ...(name.length === 0 ? {} : { name }),
          },
          actor,
        )
        if (!outcome.ok) return `[error] ${outcome.reason}`
        if (outcome.status === "installed") {
          return `已安装 ${kind}:${name || "（按文件内名称）"}。`
        }
        return `已创建安装请求 ${outcome.requestId}，请回复 /确认能力 ${outcome.requestId} 才会生效。`
      }

      if (!name) return "[error] 需要 name（能力名称或 id）"
      const id = resolveId(manager, name)
      if (!id) return `[error] 未找到能力 "${name}"`
      const outcome =
        action === "enable"
          ? await manager.enable(id, actor)
          : action === "disable"
            ? await manager.disable(id, actor)
            : await manager.uninstall(id, actor)
      if (!outcome.ok) return `[error] ${outcome.reason}`
      return `已创建 ${action} 请求 ${outcome.requestId}，请回复 /确认能力 ${outcome.requestId} 才会生效。`
    },
  }
}

/**
 * Phase 15：管家侧 `capability_manage` 工具。
 *
 * 只做两件事：查询列表；创建安装/启停/卸载请求。真正的落盘必须由
 * `/确认能力 <id>`（或 owner API）批准，避免模型绕开二次确认。
 */
import type { CapabilityManager } from "@butler/runtime/capabilities/index.js"
import type { ButlerExtraTool } from "@butler/runtime/butler/butler-runtime.js"

const ACTIONS = ["list", "install", "enable", "disable", "uninstall"] as const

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
        "只会创建待确认请求，必须由用户回复 /确认能力 <id> 才会生效。不要声称已安装。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...ACTIONS] },
          kind: { type: "string", enum: ["tool", "skill", "mcp", "plugin"] },
          name: { type: "string", description: "能力名称或 id（启停/卸载时使用）" },
          path: { type: "string", description: "安装来源：项目工作区内的文件路径" },
          global: { type: "boolean", description: "是否安装为全局能力（仅 Owner）" },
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
        if (!path) return "[error] install 需要 path（项目工作区内的文件路径）"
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

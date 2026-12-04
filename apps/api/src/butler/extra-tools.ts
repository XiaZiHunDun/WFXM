/**
 * M5 — channel-owned tools exposed to the butler agent.
 *
 * The butler layer owns conversation/rule routing, but WeChat still expects
 * the MCP surface and `send_wechat_file` that path A used to provide. Both are
 * injected per turn so the executor sees the owner id without global state.
 */
import type { ButlerExtraTool, ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import { formatSkillCatalog } from "@butler/runtime/skills/index.js"
import { createCapabilityManageTool } from "../project/capability-tool.js"
import { isRemindersEnabled } from "./reminder-config.js"
import { makeReminderTools, REMINDER_LLM_TOOLS } from "./reminder-tools.js"
import { makeSendWechatFileTool } from "../wechat/send-wechat-file.js"
import { resolveWechatAllowedToolNames } from "../wechat/tool-allowlist.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { Wiring } from "../bootstrap/wiring.js"

function stringifyOutput(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output)
}

const SEND_FILE_SPEC: ButlerToolSpec = {
  name: "send_wechat_file",
  description:
    "把工作区里的文件、图片，或统一产物库里的文件发回给当前微信用户。path 与 artifactId 二选一；caption 可选。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对项目工作区的文件路径" },
      artifactId: { type: "string", description: "统一产物库的 artifactId（与 path 二选一）" },
      caption: { type: "string", description: "可选说明文字" },
      confirm: { type: "boolean", description: "开启发送前确认时，必须显式传 true" },
    },
  },
}

/**
 * MCP tools are side effects unless explicitly declared read-only. Phase 10
 * keeps only the allowlisted read-only subset at the butler layer; execution
 * tools belong to the task layer.
 */
function readOnlyMcpTools(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const raw = (env["BUTLER_V5_MCP_READONLY_TOOLS"] ?? "").trim()
  if (raw.length === 0) return new Set()
  return new Set(
    raw
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  )
}

/**
 * Builds the per-turn extra tool factory. Returns no MCP tools unless an
 * explicit read-only allowlist is configured; `send_wechat_file` stays as an
 * outbound presentation action.
 */
export function createButlerExtraTools(args: {
  readonly wiring: Wiring
  readonly env: NodeJS.ProcessEnv
  readonly projects: Readonly<Record<string, string>>
  /** 媒体能力工具（图片理解/生成），由组合根按配置注入。 */
  readonly imageTools?: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
  /** 语音能力工具（合成/识别），由组合根按配置注入。 */
  readonly speechTools?: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
}): (input: ButlerTurnInput) => readonly ButlerExtraTool[] {
  // Phase 15：Skill 注册表由能力中心统一管理（含托管 Skill 目录）。
  const skillsFor = (root: string) => args.wiring.capabilities.skillRegistryFor(root)

  return (input) => {
    const projectId = input.projectId
    if (projectId === undefined) return []
    const bundle = args.wiring.mcpFor?.(projectId) ?? args.wiring.mcp
    const tools: ButlerExtraTool[] = []
    const readOnly = readOnlyMcpTools(args.env)

    if (bundle !== undefined && bundle.runtimeTools.length > 0 && readOnly.size > 0) {
      const allowed = resolveWechatAllowedToolNames({
        projectId,
        env: args.env,
        mcpBundle: bundle,
      })
      for (const tool of bundle.runtimeTools) {
        const name = tool.name as string
        if (!readOnly.has(name)) continue
        if (allowed !== undefined && !allowed.includes(name)) continue
        const descriptor = bundle.llmTools.find((entry) => entry.name === name)
        tools.push({
          spec: {
            name,
            description: descriptor?.description ?? `MCP 工具 ${name}`,
            parameters: (descriptor?.parameters as ButlerToolSpec["parameters"]) ?? {
              type: "object",
              properties: {},
            },
          },
          async execute(raw) {
            try {
              const result = await tool.run({ ...raw })
              return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
            } catch (error) {
              return `[error] ${error instanceof Error ? error.message : String(error)}`
            }
          },
        })
      }
    }

    const workspaceRoot = args.projects[projectId]
    if (workspaceRoot !== undefined) {
      const registry = skillsFor(workspaceRoot)
      tools.push({
        spec: {
          name: "skill",
          description: `加载一个 Skill 的完整说明。任务匹配某个 Skill，或用户点名某个 Skill 时先加载。可用 Skill：\n${formatSkillCatalog(registry.list())}`,
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Skill 名称，取自可用列表" },
              reload: { type: "boolean", description: "新增/修改 Skill 文件后先重载目录" },
            },
          },
        },
        async execute(raw) {
          const reload = raw["reload"] === true
          if (reload) registry.reload()
          const name = typeof raw["name"] === "string" ? raw["name"].trim() : ""
          if (name.length === 0) {
            return reload
              ? `已重载。可用 Skill：\n${formatSkillCatalog(registry.list())}`
              : "[error] name is required"
          }
          const skill = registry.get(name)
          if (!skill) {
            const names = registry
              .list()
              .map((entry) => entry.name)
              .join("、")
            return `[error] 未知 Skill "${name}"。可用：${names || "（无）"}`
          }
          return `${skill.name}（来源：${skill.source}）\n\n${skill.content}`
        },
      })
      tools.push(createCapabilityManageTool(args.wiring.capabilities))
      const sendFile = makeSendWechatFileTool({
        workspaceRoot,
        wechatUserId: input.userId,
        userText: input.content,
        env: args.env,
        artifactService: args.wiring.artifactService,
        // Phase 1：媒体失败时生成问题编号，随可读原因返回。
        recordIncident: async (payload) => {
          const recorded = await args.wiring.incidentService?.record({
            stage: "media",
            errorCode: "E-TOOL-01",
            messageId: input.messageId ?? null,
            conversationId: input.conversationId,
            subject: resolveOwnerSubject(args.env, input.userId),
            projectId: input.projectId ?? null,
            toolName: payload.toolName ?? "send_wechat_file",
            summary: payload.summary,
            detail: payload.detail,
          })
          return recorded?.incidentId ?? null
        },
      })
      tools.push({
        spec: SEND_FILE_SPEC,
        async execute(raw) {
          const result = await sendFile.run({ ...raw })
          return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
        },
      })
      tools.push(...(args.imageTools?.(input) ?? []))
      tools.push(...(args.speechTools?.(input) ?? []))
    }

    // 提醒工具不依赖工作区；默认开启时让「明早提醒我」可直接落到提醒表。
    if (isRemindersEnabled(args.env) && args.wiring.reminderStore) {
      const reminderCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        env: args.env,
        reminderStore: args.wiring.reminderStore,
      }
      const descriptors = new Map(REMINDER_LLM_TOOLS.map((tool) => [tool.name, tool]))
      for (const tool of makeReminderTools(reminderCtx)) {
        const spec = descriptors.get(tool.name)
        if (!spec) continue
        tools.push({
          spec,
          async execute(raw) {
            const result = await tool.run({ ...raw })
            return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
          },
        })
      }
    }

    return tools
  }
}

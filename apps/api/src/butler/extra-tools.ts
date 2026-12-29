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
import { makeAttachmentTools, ATTACHMENT_LLM_TOOLS } from "./attachment-tools.js"
import { makeCalendarTools, CALENDAR_LLM_TOOLS } from "./calendar-tools.js"
import { makeLedgerTools, LEDGER_LLM_TOOLS } from "./ledger-tools.js"
import { makeHealthTools, HEALTH_LLM_TOOLS } from "./health-tools.js"
import { makeBirthdayTools, BIRTHDAY_LLM_TOOLS } from "./birthday-tools.js"
import { makeInventoryTools, INVENTORY_LLM_TOOLS } from "./inventory-tools.js"
import { isMailToolsEnabled, readMailAccount } from "./mail-config.js"
import { makeMailTools, MAIL_LLM_TOOLS } from "./mail-tools.js"
import type { MailQueryRunner } from "./mail-query.js"
import { createMailSendCoordinator, type MailSendCoordinator } from "./mail-send.js"
import { makeMcpCapabilityTools } from "./mcp-capability-tools.js"
import { WEB_SEARCH_LLM_TOOLS, makeWebSearchTool } from "./web-search-tools.js"
import { createKeylessWebSearcher, resolveWebToolsConfig } from "@butler/runtime/web/index.js"
import type { KeylessWebSearcher } from "@butler/runtime/web/index.js"
import { isRemindersEnabled } from "./reminder-config.js"
import {
  makeMemoryReviewTool,
  makeRememberTool,
  MEMORY_REVIEW_LLM_TOOLS,
  REMEMBER_LLM_TOOLS,
  type MemoryReviewToolContext,
  type StageMemoryResult,
} from "./memory-tools.js"
import { makeReminderTools, REMINDER_LLM_TOOLS } from "./reminder-tools.js"
import { makeTodoTools, TODO_LLM_TOOLS } from "./todo-tools.js"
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
  /** P20 P0：显式记忆写候选；未注入时不提供 `remember` 工具。 */
  readonly stageMemory?: (input: {
    readonly userId: string
    readonly text: string
    readonly projectId?: string
    readonly corrects?: boolean
    readonly supersedesId?: string
  }) => Promise<StageMemoryResult>
  /** 候选记忆确认/丢弃工具；未注入时不提供 `confirm_memory` / `reject_memory`。 */
  readonly reviewMemory?: MemoryReviewToolContext["reviewMemory"]
  /** 测试注入：替换默认的无 key 浏览器检索。 */
  readonly keylessWebSearch?: KeylessWebSearcher
  /** 测试注入：替换默认的邮件 Python 查询桥。 */
  readonly mailRunner?: MailQueryRunner
  /** 邮件发送确认通道；由 runtime-provider 与确认 hook 共享同一实例。 */
  readonly mailSendCoordinator?: MailSendCoordinator
}): (input: ButlerTurnInput) => readonly ButlerExtraTool[] {
  // Phase 15：Skill 注册表由能力中心统一管理（含托管 Skill 目录）。
  const skillsFor = (root: string) => args.wiring.capabilities.skillRegistryFor(root)
  const webSearchEnabled = resolveWebToolsConfig(args.env).enabled
  const webSearchSearcher = webSearchEnabled
    ? (args.keylessWebSearch ?? createKeylessWebSearcher({ env: args.env }))
    : null
  // P20 P1/P2：邮件只读 + 草稿 + 附件下载 + 确认发送；未配置邮箱时不注册工具，由能力缺口信封兜底。
  const mailConfig = isMailToolsEnabled(args.env) ? readMailAccount({ env: args.env }) : null
  const mailSendCoordinator =
    args.mailSendCoordinator ?? createMailSendCoordinator({ env: args.env })

  return (input) => {
    const projectId = input.projectId
    const mailTools =
      mailConfig !== null && mailConfig.ok
        ? makeMailTools({
            account: mailConfig.account,
            env: args.env,
            ...(args.mailRunner === undefined ? {} : { runner: args.mailRunner }),
            send: {
              coordinator: mailSendCoordinator,
              conversationId: input.conversationId,
              userId: input.userId,
            },
          })
        : []
    const tools: ButlerExtraTool[] = []
    if (webSearchSearcher !== null) {
      const webSearch = makeWebSearchTool({ searcher: webSearchSearcher })
      const spec = WEB_SEARCH_LLM_TOOLS[0]
      if (spec !== undefined) {
        tools.push({
          spec,
          async execute(raw) {
            const result = await webSearch.run(raw)
            return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
          },
        })
      }
    }
    // P20 P0：记忆写入不依赖工作区；与 `记住：…` 规则共用候选记忆队列。
    const stageMemory = args.stageMemory
    const rememberSpec = REMEMBER_LLM_TOOLS[0]
    if (stageMemory !== undefined && rememberSpec !== undefined) {
      const remember = makeRememberTool({
        userId: input.userId,
        ...(projectId === undefined ? {} : { projectId }),
        stageMemory,
      })
      tools.push({
        spec: rememberSpec,
        async execute(raw) {
          const result = await remember.run({ ...raw })
          return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
        },
      })
    }
    const reviewMemory = args.reviewMemory
    if (reviewMemory !== undefined) {
      const specs = new Map(MEMORY_REVIEW_LLM_TOOLS.map((spec) => [spec.name, spec]))
      for (const action of ["confirm", "reject"] as const) {
        const spec = specs.get(action === "confirm" ? "confirm_memory" : "reject_memory")
        if (spec === undefined) continue
        const reviewTool = makeMemoryReviewTool(
          {
            userId: input.userId,
            ...(projectId === undefined ? {} : { projectId }),
            reviewMemory,
          },
          action,
        )
        tools.push({
          spec,
          async execute(raw) {
            const result = await reviewTool.run({ ...raw })
            return result.ok ? stringifyOutput(result.output) : `[error] ${result.reason}`
          },
        })
      }
    }
    // P20 P0：个人待办，纯本地状态，不依赖工作区。
    const todoStore = args.wiring.todoStore
    if (todoStore !== null && todoStore !== undefined) {
      const descriptors = new Map(TODO_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const todoCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        todoStore,
      }
      for (const tool of makeTodoTools(todoCtx)) {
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

    // P20 P0：附件读取（file_parse），入站解析产物已在附件表里。
    const attachmentService = args.wiring.attachmentService
    if (attachmentService !== null && attachmentService !== undefined) {
      const descriptors = new Map(ATTACHMENT_LLM_TOOLS.map((tool) => [tool.name, tool]))
      for (const tool of makeAttachmentTools({
        attachmentService,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
      })) {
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

    // P20 P0：本地日程（读、冲突检测、增删改、顺延），不依赖工作区。
    const calendarStore = args.wiring.calendarStore
    if (calendarStore !== null && calendarStore !== undefined) {
      const descriptors = new Map(CALENDAR_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const calendarCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        calendarStore,
      }
      for (const tool of makeCalendarTools(calendarCtx)) {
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

    // P20 P1：本地记账 / 预算 / 订阅，纯本地状态。
    const ledgerStore = args.wiring.ledgerStore
    if (ledgerStore !== null && ledgerStore !== undefined) {
      const descriptors = new Map(LEDGER_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const ledgerCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        ledgerStore,
        reminderStore: args.wiring.reminderStore,
        env: args.env,
      }
      for (const tool of makeLedgerTools(ledgerCtx)) {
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

    // P20 P1：本地健康档案（手工记录与汇总），纯本地状态。
    const healthStore = args.wiring.healthStore
    if (healthStore !== null && healthStore !== undefined) {
      const descriptors = new Map(HEALTH_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const healthCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        healthStore,
      }
      for (const tool of makeHealthTools(healthCtx)) {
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

    // P20 P1：本地生日档案与年度提醒，纯本地状态。
    const birthdayStore = args.wiring.birthdayStore
    if (birthdayStore !== null && birthdayStore !== undefined) {
      const descriptors = new Map(BIRTHDAY_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const birthdayCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        birthdayStore,
        reminderStore: args.wiring.reminderStore,
        env: args.env,
      }
      for (const tool of makeBirthdayTools(birthdayCtx)) {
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

    // P20 P1：本地库存 / 冰箱过期记录，纯本地状态。
    const inventoryStore = args.wiring.inventoryStore
    if (inventoryStore !== null && inventoryStore !== undefined) {
      const descriptors = new Map(INVENTORY_LLM_TOOLS.map((tool) => [tool.name, tool]))
      const inventoryCtx = {
        conversationId: input.conversationId,
        ...(input.userId ? { wechatUserId: input.userId } : {}),
        inventoryStore,
      }
      for (const tool of makeInventoryTools(inventoryCtx)) {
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

    // P20 P1/P2：邮件只读 + 草稿 + 附件下载 + 确认发送，不依赖工作区；未配置邮箱时 mailTools 为空。
    if (mailTools.length > 0) {
      const descriptors = new Map(MAIL_LLM_TOOLS.map((tool) => [tool.name, tool]))
      for (const tool of mailTools) {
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

    if (projectId === undefined) return tools
    const bundle = args.wiring.mcpFor?.(projectId) ?? args.wiring.mcp
    const readOnly = readOnlyMcpTools(args.env)
    const allowed =
      bundle === undefined
        ? undefined
        : resolveWechatAllowedToolNames({
            projectId,
            env: args.env,
            mcpBundle: bundle,
          })

    if (bundle !== undefined && bundle.runtimeTools.length > 0 && readOnly.size > 0) {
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

    if (bundle !== undefined) {
      tools.push(
        ...makeMcpCapabilityTools({
          bundle,
          readOnly,
          ...(allowed === undefined ? {} : { allowed }),
        }),
      )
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

    return tools
  }
}

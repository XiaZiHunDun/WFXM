/**
 * Butler rule router.
 *
 * Deterministic intents (help / status / task list / new task / approval) are
 * answered without a model call. Anything that misses falls through to the
 * butler Agent. Rules only match explicit commands, never free-form prose.
 *
 * Phase 19-A：判定顺序改为显式注册表（priority 升序），不再依赖 if 的书写顺序。
 */
import {
  createCommandRegistry,
  renderCommandHelp,
  type CommandHelp,
  type CommandSpec,
} from "./command-registry.js"

/**
 * 每条 rule 的帮助元数据，key 为注册表 id。
 * `/help` 文案由这里渲染，避免文案与命令表各自漂移；新增命令必须同时补这里（有测试约束）。
 */
export const RULE_HELP: Readonly<Record<string, CommandHelp>> = {
  help: { usage: "帮助", description: "查看这份说明", group: "chat" },
  "project-slash": {
    usage: "/project [项目名]",
    description: "查看或切换项目",
    group: "slash",
    advertised: false,
  },
  "project-switch": { usage: "切到 <项目名>", description: "切换当前项目", group: "chat" },
  "project-status": { usage: "项目", description: "查看当前项目", group: "chat" },
  "remember-slash": {
    usage: "记住：<内容>",
    description: "记一条候选记忆，确认后生效",
    group: "chat",
  },
  "remember-usage": { usage: "记住：<内容>", group: "chat", advertised: false },
  "status-slash": { usage: "/status [任务ID]", description: "查看任务状态", group: "slash" },
  "status-word": { usage: "状态", description: "查看当前任务进度", group: "chat" },
  tasks: { usage: "任务列表", description: "列出当前项目任务", group: "chat" },
  "new-slash": { usage: "/new <目标>", description: "创建并运行一个新任务", group: "slash" },
  "new-usage": { usage: "/new <目标>", group: "slash", advertised: false },
  continue: { usage: "/continue [要求]", description: "在最近任务上继续", group: "slash" },
  "retry-slash": { usage: "/retry [任务ID]", description: "重试失败任务", group: "slash" },
  "retry-word": { usage: "重试", description: "重试失败任务", group: "chat" },
  diagnose: { usage: "诊断", description: "查看会话与任务状态", group: "chat" },
  undo: { usage: "撤销", description: "查看撤销边界说明", group: "chat" },
  "quality-slash": { usage: "/验 [关键字]", description: "运行项目质量门禁", group: "slash" },
  "quality-word": { usage: "质量门禁", description: "运行项目质量门禁", group: "chat" },
  "approve-word": { usage: "确认 / 拒绝", description: "审批等待中的任务", group: "chat" },
}

export const BUTLER_HELP_TEXT = renderCommandHelp(Object.values(RULE_HELP), {
  chatIntro: "直接用中文吩咐即可，例如：",
  slashIntro: "少数精确操作保留斜杠：",
})

export type ButlerRuleAction =
  | { readonly kind: "reply"; readonly name: string; readonly reply: string }
  | { readonly kind: "list_tasks"; readonly name: string }
  | { readonly kind: "task_status"; readonly name: string; readonly taskId: string }
  | { readonly kind: "start_task"; readonly name: string; readonly goal: string }
  | { readonly kind: "remember"; readonly name: string; readonly text: string }
  | { readonly kind: "project"; readonly name: string; readonly projectId?: string }
  | { readonly kind: "retry"; readonly name: string; readonly taskId?: string }
  | { readonly kind: "continue"; readonly name: string; readonly goal?: string }
  | { readonly kind: "diagnose"; readonly name: string }
  | { readonly kind: "undo"; readonly name: string }
  | { readonly kind: "quality"; readonly name: string; readonly nameFilter?: string }
  | {
      readonly kind: "approve"
      readonly name: string
      readonly taskId: string
      readonly approved: boolean
      /** 1-based selection when several tasks await approval ("确认 2"). */
      readonly index?: number
    }
export interface ButlerRuleInput {
  readonly content: string
  readonly activeTaskId?: string
}

const APPROVE_WORDS = new Set(["确认", "同意", "通过", "approve"])
const REJECT_WORDS = new Set(["拒绝", "不同意", "reject"])
const RETRY_WORDS = new Set(["重试", "重试刚才", "重试上次", "重试上一个任务", "重试任务"])
const DIAGNOSE_WORDS = new Set(["诊断", "诊断一下"])
const UNDO_WORDS = new Set(["撤销", "撤销刚才", "撤销上一步"])

/** Bare approval words; the runtime resolves the task from the conversation. */
export interface ButlerApprovalWord {
  readonly approved: boolean
  /** 1-based selection in a numbered approval list ("确认 2" → 2). */
  readonly index?: number
}

export function matchApprovalWord(content: string): ButlerApprovalWord | null {
  const text = content.trim()
  const lower = text.toLowerCase()
  if (APPROVE_WORDS.has(lower) || APPROVE_WORDS.has(text)) return { approved: true }
  if (REJECT_WORDS.has(lower) || REJECT_WORDS.has(text)) return { approved: false }
  const numbered = /^(确认|同意|通过|approve|拒绝|不同意|reject)\s*(\d{1,2})$/i.exec(text)
  if (numbered) {
    const index = Number.parseInt(numbered[2] ?? "", 10)
    if (!Number.isFinite(index) || index < 1) return null
    const word = (numbered[1] ?? "").toLowerCase()
    return { approved: APPROVE_WORDS.has(word) || APPROVE_WORDS.has(text), index }
  }
  return null
}

/** 优先级 10–190，保持与迁移前 if 顺序一致；同值按声明顺序。 */
const RULE_COMMANDS: readonly CommandSpec<ButlerRuleInput, ButlerRuleAction>[] = [
  {
    id: "help",
    priority: 10,
    match: ({ content }) => {
      const text = content.trim()
      const lower = text.toLowerCase()
      if (
        lower === "/help" ||
        lower === "help" ||
        text === "帮助" ||
        text === "?" ||
        text === "？"
      ) {
        return { kind: "reply", name: "help", reply: BUTLER_HELP_TEXT }
      }
      return null
    },
  },
  {
    id: "project-slash",
    priority: 20,
    match: ({ content }) => {
      const projectMatch = /^\/project(?:\s+(\S+))?$/i.exec(content.trim())
      if (!projectMatch) return null
      const target = projectMatch[1]?.trim()
      return target === undefined
        ? { kind: "project", name: "project" }
        : { kind: "project", name: "project", projectId: target }
    },
  },
  {
    id: "project-switch",
    priority: 30,
    match: ({ content }) => {
      const switchMatch = /^(?:切换项目|项目)[:：]?\s+(.+)$/.exec(content.trim())
      const switchTarget = switchMatch?.[1]?.trim()
      return switchTarget ? { kind: "project", name: "project", projectId: switchTarget } : null
    },
  },
  {
    id: "project-status",
    priority: 40,
    match: ({ content }) =>
      content.trim() === "项目" ? { kind: "project", name: "project" } : null,
  },
  {
    id: "remember-slash",
    priority: 50,
    match: ({ content }) => {
      const rememberMatch =
        /^\/(?:remember|记住)\s+(.+)$/i.exec(content.trim()) ??
        /^记住[:：]\s*(.+)$/.exec(content.trim())
      const remembered = rememberMatch?.[1]?.trim()
      return remembered ? { kind: "remember", name: "remember", text: remembered } : null
    },
  },
  {
    id: "remember-usage",
    priority: 60,
    match: ({ content }) => {
      const lower = content.trim().toLowerCase()
      if (lower !== "/remember" && lower !== "/记住") return null
      return {
        kind: "reply",
        name: "remember-usage",
        reply: "用法：直接说「记住：<要记住的内容>」，例如「记住：我偏好先结论后细节」。",
      }
    },
  },
  {
    id: "status-slash",
    priority: 70,
    match: ({ content, activeTaskId }) => {
      const statusMatch = /^\/status(?:\s+(\S+))?$/i.exec(content.trim())
      if (!statusMatch) return null
      const taskId = statusMatch[1]?.trim() ?? activeTaskId
      return taskId
        ? { kind: "task_status", name: "status", taskId }
        : { kind: "list_tasks", name: "status" }
    },
  },
  {
    id: "status-word",
    priority: 80,
    match: ({ content, activeTaskId }) => {
      const text = content.trim()
      if (text !== "状态" && text !== "进度") return null
      return activeTaskId
        ? { kind: "task_status", name: "status", taskId: activeTaskId }
        : { kind: "list_tasks", name: "status" }
    },
  },
  {
    id: "tasks",
    priority: 90,
    match: ({ content }) => {
      const text = content.trim()
      return content.trim().toLowerCase() === "/tasks" || text === "任务列表" || text === "任务"
        ? { kind: "list_tasks", name: "tasks" }
        : null
    },
  },
  {
    id: "new-slash",
    priority: 100,
    match: ({ content }) => {
      const text = content.trim()
      const newMatch =
        /^\/(?:new|task)\s+(.+)$/i.exec(text) ?? /^(?:新任务|新建任务)[:：\s]*(.+)$/.exec(text)
      const goal = newMatch?.[1]?.trim()
      return goal ? { kind: "start_task", name: "new", goal } : null
    },
  },
  {
    id: "new-usage",
    priority: 110,
    match: ({ content }) => {
      const text = content.trim()
      if (text.toLowerCase() !== "/new" && text !== "新任务" && text !== "新建任务") return null
      return {
        kind: "reply",
        name: "new-usage",
        reply: "直接说「新建任务：<目标>」，例如「新建任务：修复登录超时」。",
      }
    },
  },
  {
    id: "continue",
    priority: 120,
    match: ({ content }) => {
      const continueMatch = /^\/(?:continue|继续)(?:\s+([\s\S]+))?$/i.exec(content.trim())
      if (!continueMatch) return null
      const goal = continueMatch[1]?.trim()
      return goal === undefined || goal.length === 0
        ? { kind: "continue", name: "continue" }
        : { kind: "continue", name: "continue", goal }
    },
  },
  {
    id: "retry-slash",
    priority: 130,
    match: ({ content }) => {
      const retryMatch = /^\/retry(?:\s+(\S+))?$/i.exec(content.trim())
      if (!retryMatch) return null
      const target = retryMatch[1]?.trim()
      return target === undefined
        ? { kind: "retry", name: "retry" }
        : { kind: "retry", name: "retry", taskId: target }
    },
  },
  {
    id: "retry-word",
    priority: 140,
    match: ({ content }) =>
      RETRY_WORDS.has(content.trim()) ? { kind: "retry", name: "retry" } : null,
  },
  {
    id: "diagnose",
    priority: 150,
    match: ({ content }) => {
      const text = content.trim()
      return text.toLowerCase() === "/diagnose" || DIAGNOSE_WORDS.has(text)
        ? { kind: "diagnose", name: "diagnose" }
        : null
    },
  },
  {
    id: "undo",
    priority: 160,
    match: ({ content }) => {
      const text = content.trim()
      return text.toLowerCase() === "/undo" || UNDO_WORDS.has(text)
        ? { kind: "undo", name: "undo" }
        : null
    },
  },
  {
    id: "quality-slash",
    priority: 170,
    match: ({ content }) => {
      const qualityMatch = /^\/(?:验|门禁|quality|gate)(?:\s+(\S+))?$/i.exec(content.trim())
      if (!qualityMatch) return null
      const target = qualityMatch[1]?.trim()
      return target === undefined || target.length === 0
        ? { kind: "quality", name: "quality" }
        : { kind: "quality", name: "quality", nameFilter: target }
    },
  },
  {
    id: "quality-word",
    priority: 180,
    match: ({ content }) =>
      content.trim() === "质量门禁" ? { kind: "quality", name: "quality" } : null,
  },
  {
    id: "approve-word",
    priority: 190,
    match: ({ content, activeTaskId }) => {
      if (activeTaskId === undefined) return null
      const intent = matchApprovalWord(content.trim())
      // 带序号的「确认 2」交给运行时按待审批清单解析，不能锁定到 activeTaskId。
      if (!intent || intent.index !== undefined) return null
      return {
        kind: "approve",
        name: intent.approved ? "approve" : "reject",
        taskId: activeTaskId,
        approved: intent.approved,
      }
    },
  },
]

const RULE_REGISTRY = createCommandRegistry(RULE_COMMANDS)

/** 注册表快照：`/help` 文案与迁移指标的唯一来源。 */
export const BUTLER_RULE_COMMANDS = RULE_REGISTRY.list()

export function matchButlerRule(input: ButlerRuleInput): ButlerRuleAction | null {
  return RULE_REGISTRY.resolve(input)?.outcome ?? null
}

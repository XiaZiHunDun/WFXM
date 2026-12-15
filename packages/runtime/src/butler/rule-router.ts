/**
 * Butler rule router.
 *
 * Deterministic intents (help / status / task list / new task / approval) are
 * answered without a model call. Anything that misses falls through to the
 * butler Agent. Rules only match explicit commands, never free-form prose.
 */

export const BUTLER_HELP_TEXT = [
  "直接用中文吩咐即可，例如：",
  "· 状态 / 任务列表 / 新建任务：… / 继续 / 重试",
  "· 记住：… / 记忆 / 记忆候选 / 切到 <项目名> / 质量门禁",
  "· 撤销 <路径> / 确认 / 拒绝",
  "",
  "少数精确操作保留斜杠：",
  "/new <目标> 创建并运行一个新任务",
  "/详情 <任务ID|run ID> 查看完整回复",
  "/config 查看当前模型与端口",
  "/set model <provider>/<model> 切换模型（立刻生效，不用重启）",
  "/诊断 查看会话诊断，/日志 [n] 查看最近日志",
  "/复盘 [n] 查看最近失败，/转用例 <turnId> 转成验收用例",
  "/周报 生成周报",
  "/确认记忆 <编号> 精确确认候选记忆",
].join("\n")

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

export function matchButlerRule(input: ButlerRuleInput): ButlerRuleAction | null {
  const text = input.content.trim()
  if (!text) return null
  const lower = text.toLowerCase()

  if (lower === "/help" || lower === "help" || text === "帮助" || text === "?" || text === "？") {
    return { kind: "reply", name: "help", reply: BUTLER_HELP_TEXT }
  }

  const projectMatch = /^\/project(?:\s+(\S+))?$/i.exec(text)
  if (projectMatch) {
    const target = projectMatch[1]?.trim()
    return target === undefined
      ? { kind: "project", name: "project" }
      : { kind: "project", name: "project", projectId: target }
  }

  const switchMatch = /^(?:切换项目|项目)[:：]?\s+(.+)$/.exec(text)
  const switchTarget = switchMatch?.[1]?.trim()
  if (switchTarget) return { kind: "project", name: "project", projectId: switchTarget }

  if (text === "项目") return { kind: "project", name: "project" }

  const rememberMatch =
    /^\/(?:remember|记住)\s+(.+)$/i.exec(text) ?? /^记住[:：]\s*(.+)$/.exec(text)
  const remembered = rememberMatch?.[1]?.trim()
  if (remembered) return { kind: "remember", name: "remember", text: remembered }

  if (lower === "/remember" || lower === "/记住") {
    return {
      kind: "reply",
      name: "remember-usage",
      reply: "用法：直接说「记住：<要记住的内容>」，例如「记住：我偏好先结论后细节」。",
    }
  }

  const statusMatch = /^\/status(?:\s+(\S+))?$/i.exec(text)
  if (statusMatch) {
    const taskId = statusMatch[1]?.trim() ?? input.activeTaskId
    return taskId
      ? { kind: "task_status", name: "status", taskId }
      : { kind: "list_tasks", name: "status" }
  }

  if (text === "状态" || text === "进度") {
    const taskId = input.activeTaskId
    return taskId
      ? { kind: "task_status", name: "status", taskId }
      : { kind: "list_tasks", name: "status" }
  }

  if (lower === "/tasks" || text === "任务列表" || text === "任务") {
    return { kind: "list_tasks", name: "tasks" }
  }

  const newMatch =
    /^\/(?:new|task)\s+(.+)$/i.exec(text) ?? /^(?:新任务|新建任务)[:：\s]*(.+)$/.exec(text)
  const goal = newMatch?.[1]?.trim()
  if (goal) return { kind: "start_task", name: "new", goal }

  if (lower === "/new" || text === "新任务" || text === "新建任务") {
    return {
      kind: "reply",
      name: "new-usage",
      reply: "直接说「新建任务：<目标>」，例如「新建任务：修复登录超时」。",
    }
  }

  const continueMatch = /^\/(?:continue|继续)(?:\s+([\s\S]+))?$/i.exec(text)
  if (continueMatch) {
    const goal = continueMatch[1]?.trim()
    return goal === undefined || goal.length === 0
      ? { kind: "continue", name: "continue" }
      : { kind: "continue", name: "continue", goal }
  }

  const retryMatch = /^\/retry(?:\s+(\S+))?$/i.exec(text)
  if (retryMatch) {
    const target = retryMatch[1]?.trim()
    return target === undefined
      ? { kind: "retry", name: "retry" }
      : { kind: "retry", name: "retry", taskId: target }
  }

  if (RETRY_WORDS.has(text)) return { kind: "retry", name: "retry" }

  if (lower === "/diagnose" || DIAGNOSE_WORDS.has(text)) {
    return { kind: "diagnose", name: "diagnose" }
  }

  if (lower === "/undo" || UNDO_WORDS.has(text)) {
    return { kind: "undo", name: "undo" }
  }

  const qualityMatch = /^\/(?:验|门禁|quality|gate)(?:\s+(\S+))?$/i.exec(text)
  if (qualityMatch) {
    const target = qualityMatch[1]?.trim()
    return target === undefined || target.length === 0
      ? { kind: "quality", name: "quality" }
      : { kind: "quality", name: "quality", nameFilter: target }
  }

  if (text === "质量门禁") return { kind: "quality", name: "quality" }

  const taskId = input.activeTaskId
  const intent = matchApprovalWord(text)
  if (taskId && intent) {
    return {
      kind: "approve",
      name: intent.approved ? "approve" : "reject",
      taskId,
      approved: intent.approved,
    }
  }

  return null
}

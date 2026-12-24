/**
 * P14-A1：任务层上下文压缩。
 *
 * 只压缩“发给模型的上下文”，不改写 `agent.state.messages`，因此原始转录
 * 仍然完整落盘。策略是确定性的：保留 system 前缀和最近消息，把更早的消息
 * 折叠成一段摘要，并保证 toolCall / toolResult 不被拆散。
 */
import type { AgentMessage } from "@butler/pi-agent"

// 默认 96_000（2026-12-24 owner 决策，由 48_000 提升）：全中文最坏约 96k tokens
// + 输出预留仍在模型 128_000 窗口内；48_000 时长只读任务过线后几乎每轮重压缩。
export const DEFAULT_TASK_CONTEXT_MAX_CHARS = 96_000
export const DEFAULT_KEEP_RECENT_MESSAGES = 12

const SUMMARY_PREFIX = "[历史摘要]"
const MAX_SUMMARY_CHARS = 4_000
const MAX_GOAL_CHARS = 1_500
const MAX_USER_LINE_CHARS = 400
const MIN_KEEP_MESSAGES = 4
const APPROVAL_CONTINUE_PROMPT = "审批已通过，请继续完成任务。"

export interface TaskContextOptions {
  /** 发给模型的消息总字符预算；`<= 0` 关闭压缩。 */
  readonly maxChars?: number
  /** 至少保留的最近消息条数。 */
  readonly keepRecentMessages?: number
}

export interface TaskContextResult {
  readonly messages: AgentMessage[]
  readonly compacted: boolean
  readonly dropped: number
  readonly summaryChars: number
}

function contentText(content: string | readonly unknown[] | undefined): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part !== "object" || part === null) return ""
      const value = part as { type?: unknown; text?: unknown }
      if (value.type === "text" && typeof value.text === "string") return value.text
      if (value.type === "toolCall" && typeof (part as { name?: unknown }).name === "string") {
        return `[tool:${String((part as { name: string }).name)}]`
      }
      return ""
    })
    .join("")
}

function messageText(message: AgentMessage): string {
  if (message.role === "system" || message.role === "user") {
    return contentText(message.content)
  }
  if (message.role === "assistant") {
    return contentText(message.content)
  }
  return contentText(message.content)
}

function estimateChars(message: AgentMessage): number {
  return messageText(message).length + 64
}

function charsOf(messages: readonly AgentMessage[]): number {
  return messages.reduce((total, message) => total + estimateChars(message), 0)
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

function isSummaryMessage(message: AgentMessage): boolean {
  return message.role === "system" && messageText(message).startsWith(SUMMARY_PREFIX)
}

type FileAction = "已读" | "已改"

/** 从 assistant 的 toolCall 参数里提取 read/write/edit 涉及的文件，供历史摘要保留进度。 */
function fileActionsOf(message: AgentMessage): { path: string; action: FileAction }[] {
  if (message.role !== "assistant" || typeof message.content === "string") return []
  const actions: { path: string; action: FileAction }[] = []
  for (const part of message.content) {
    if (typeof part !== "object" || part === null) continue
    const record = part as { type?: unknown; name?: unknown; arguments?: unknown }
    if (record.type !== "toolCall" || typeof record.name !== "string") continue
    if (record.name !== "read" && record.name !== "write" && record.name !== "edit") continue
    const args = record.arguments
    if (typeof args !== "object" || args === null) continue
    const rawPath = (args as Record<string, unknown>)["path"]
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) continue
    actions.push({ path: rawPath.trim(), action: record.name === "read" ? "已读" : "已改" })
  }
  return actions
}

/** 取原始任务目标：转录中的第一条真实用户消息，压缩后必须始终保留。 */
function originalGoalOf(messages: readonly AgentMessage[]): string {
  let fallback = ""
  for (const message of messages) {
    if (message.role !== "user") continue
    const text = messageText(message).replace(/\s+/g, " ").trim()
    if (!text) continue
    if (!fallback) fallback = text
    if (text !== APPROVAL_CONTINUE_PROMPT) return text
  }
  return fallback
}

function summarizeDropped(dropped: readonly AgentMessage[], originalGoal: string): string {
  const lines = [`已省略 ${dropped.length} 条较早消息。`]
  if (originalGoal) {
    lines.push(`- 任务目标：${clip(originalGoal, MAX_GOAL_CHARS)}`)
  }
  const fileActions = new Map<string, FileAction>()
  for (const message of dropped) {
    for (const entry of fileActionsOf(message)) {
      const previous = fileActions.get(entry.path)
      if (entry.action === "已改" || previous === undefined) {
        fileActions.set(entry.path, entry.action)
      }
    }
  }
  if (fileActions.size > 0) {
    const entries = [...fileActions.entries()]
    const listed = entries
      .slice(0, 12)
      .map(([path, action]) => `${clip(path, 80)}（${action}）`)
      .join("、")
    lines.push(`- 已涉及文件：${listed}${entries.length > 12 ? ` 等 ${entries.length} 个` : ""}`)
  }
  // 每次压缩都基于完整转录重算，旧摘要会被丢弃；这里把其中的进度信息带上，避免逐轮丢失。
  const previousSummaries: string[] = []
  for (const message of dropped) {
    if (!isSummaryMessage(message)) continue
    const text = messageText(message).replace(SUMMARY_PREFIX, "").trim()
    if (text) previousSummaries.push(text)
  }
  if (previousSummaries.length > 0) {
    lines.push(`- 先前摘要：${clip(previousSummaries.join(" "), 900)}`)
  }
  // 所有被丢弃的用户补充要求都要保留（不限于最近 24 条），但合并 runner 注入的重复审批续跑句并对同文案去重。
  let goalSeen = false
  let approvalContinueCount = 0
  const seenUserLines = new Set<string>()
  for (const message of dropped) {
    if (message.role !== "user") continue
    const text = messageText(message).replace(/\s+/g, " ").trim()
    if (!text) continue
    if (text === APPROVAL_CONTINUE_PROMPT) {
      approvalContinueCount += 1
      continue
    }
    if (!goalSeen && originalGoal && text === originalGoal) {
      goalSeen = true
      continue
    }
    if (seenUserLines.has(text)) continue
    seenUserLines.add(text)
    lines.push(`- 用户：${clip(text, MAX_USER_LINE_CHARS)}`)
  }
  if (approvalContinueCount > 0) {
    lines.push(`- 已通过审批继续 ${approvalContinueCount} 次`)
  }
  const sample = dropped.filter((message) => message.role !== "user").slice(-24)
  for (const message of sample) {
    if (message.role === "system") continue
    const text = clip(messageText(message).replace(/\s+/g, " ").trim(), 180)
    if (!text) continue
    if (message.role === "assistant") {
      lines.push(`- 助手：${text}`)
    } else {
      lines.push(`- 工具 ${message.toolName}${message.isError ? "（失败）" : ""}：${text}`)
    }
  }
  return clip(lines.join("\n"), MAX_SUMMARY_CHARS)
}

/**
 * 压缩任务消息。返回的新数组只用于下一次模型请求；调用方不应把它写回
 * 任务的持久化转录。
 */
export function compactTaskMessages(
  messages: readonly AgentMessage[],
  options: TaskContextOptions = {},
): TaskContextResult {
  const maxChars = options.maxChars ?? DEFAULT_TASK_CONTEXT_MAX_CHARS
  if (maxChars <= 0 || messages.length === 0) {
    return { messages: [...messages], compacted: false, dropped: 0, summaryChars: 0 }
  }
  if (charsOf(messages) <= maxChars) {
    return { messages: [...messages], compacted: false, dropped: 0, summaryChars: 0 }
  }

  // 保留原始 system 前缀；之前生成的摘要不进入前缀，避免逐轮累积。
  let prefixEnd = 0
  while (prefixEnd < messages.length) {
    const message = messages[prefixEnd]
    if (!message || message.role !== "system" || isSummaryMessage(message)) break
    prefixEnd += 1
  }
  const prefix = messages.slice(0, prefixEnd)
  const body = messages.slice(prefixEnd)
  if (body.length <= MIN_KEEP_MESSAGES) {
    return { messages: [...messages], compacted: false, dropped: 0, summaryChars: 0 }
  }

  const keepRecent = Math.max(
    MIN_KEEP_MESSAGES,
    options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES,
  )
  let keepStart = Math.max(0, body.length - keepRecent)

  // 预算充足时向后多保留一些，避免刚过线就把上下文压得太狠。
  let keepChars = charsOf(body.slice(keepStart))
  while (keepStart > 0 && keepChars < maxChars * 0.5) {
    keepStart -= 1
    const message = body[keepStart]
    if (message) keepChars += estimateChars(message)
  }

  // 不把 toolResult 和它的 assistant 调用拆开。
  while (keepStart > 0 && body[keepStart]?.role === "toolResult") {
    keepStart -= 1
  }

  if (keepStart <= 0) {
    return { messages: [...messages], compacted: false, dropped: 0, summaryChars: 0 }
  }

  const dropped = body.slice(0, keepStart)
  const originalGoal = originalGoalOf(messages)
  const summary = summarizeDropped(dropped, originalGoal)
  const summaryMessage: AgentMessage = {
    role: "system",
    content: `${SUMMARY_PREFIX}\n${summary}`,
    timestamp: Date.now(),
  }
  const compactedMessages = [...prefix, summaryMessage, ...body.slice(keepStart)]
  return {
    messages: compactedMessages,
    compacted: true,
    dropped: dropped.length,
    summaryChars: summary.length,
  }
}

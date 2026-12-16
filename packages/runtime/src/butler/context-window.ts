/**
 * Phase 19-E：会话上下文窗口与预算降级。
 *
 * 管家轨原来只有一套压缩（窗口 + 滚动摘要 + 硬顶预算），legacy 另有一套
 * `compactConversationHistoryWithLlm`。收敛后统一到这里，降级顺序固定：
 *
 *   1. S3 记忆条数（recallLimit 控制，prompt-builder 再按预算裁剪）；
 *   2. S4 摘要截尾（`maxSummaryChars`，保留最新）；
 *   3. 折叠最旧轮次进摘要（`maxPromptChars` 硬顶）；
 *   4. 截断工具输出（tool-gateway 输出预算）。
 *
 * 这里的 2/3 两档由本文件实现，1/4 分别由 prompt-builder 与 tool-gateway 负责。
 */
import type { ButlerMessage, ButlerSessionRecord } from "@butler/ports/core/butler-session.js"

export interface ContextWindowOptions {
  /** 原始保留轮次；更旧的折叠进摘要。 */
  readonly windowTurns?: number
  readonly maxSummaryChars?: number
  /** 单轮提示词硬顶（字符）。 */
  readonly maxPromptChars?: number
}

const DEFAULT_WINDOW_TURNS = 12
const DEFAULT_MAX_SUMMARY_CHARS = 2_000
const DEFAULT_MAX_PROMPT_CHARS = 24_000

/** 把运行时的可选配置整理成窗口参数，缺省字段不写入（保持 undefined 语义）。 */
export function toWindowOptions(source: {
  readonly windowTurns?: number
  readonly maxSummaryChars?: number
  readonly maxPromptChars?: number
}): ContextWindowOptions {
  return {
    ...(source.windowTurns === undefined ? {} : { windowTurns: source.windowTurns }),
    ...(source.maxSummaryChars === undefined ? {} : { maxSummaryChars: source.maxSummaryChars }),
    ...(source.maxPromptChars === undefined ? {} : { maxPromptChars: source.maxPromptChars }),
  }
}

/** One turn = a user message plus the assistant/tool messages it produced. */
export function splitTurns(messages: readonly ButlerMessage[]): ButlerMessage[][] {
  const turns: ButlerMessage[][] = []
  for (const message of messages) {
    const current = turns[turns.length - 1]
    if (message.role === "user" || current === undefined) {
      turns.push([message])
    } else {
      current.push(message)
    }
  }
  return turns
}

export function turnChars(turn: readonly ButlerMessage[]): number {
  return turn.reduce((total, message) => total + message.content.length, 0)
}

export function turnDigest(turn: readonly ButlerMessage[]): string {
  const user = turn.find((message) => message.role === "user")?.content ?? ""
  const assistant = turn
    .filter((message) => message.role === "assistant")
    .map((message) => message.content.trim())
    .filter((text) => text.length > 0)
    .join(" ")
  const parts: string[] = []
  if (user.trim().length > 0) parts.push(`用户：${clip(user, 120)}`)
  if (assistant.length > 0) parts.push(`助手：${clip(assistant, 180)}`)
  return parts.join("｜")
}

/** Keeps the newest part of a rolling summary; the ellipsis counts toward max. */
export function truncateTail(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return "…"
  return `…${text.slice(text.length - (max - 1))}`
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/** 折叠一轮进摘要：摘要保留最新内容，超出 `maxSummaryChars` 时截尾。 */
export function mergeSummary(
  summary: string | undefined,
  turn: readonly ButlerMessage[],
  maxSummaryChars?: number,
): string | undefined {
  const digest = turnDigest(turn)
  if (digest.length === 0) return summary
  const merged = summary === undefined || summary.length === 0 ? digest : `${summary}\n${digest}`
  return truncateTail(merged, maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS)
}

/**
 * 窗口压缩：只保留最近 `windowTurns - 1` 轮，其余折叠进摘要。
 *
 * 减 1 是为了让本轮结束时落库后仍恰好保留 windowTurns 轮。
 */
export function compactSession(
  session: ButlerSessionRecord,
  options: ContextWindowOptions,
  now: string,
): ButlerSessionRecord {
  const keepPrev = Math.max(1, options.windowTurns ?? DEFAULT_WINDOW_TURNS) - 1
  const turns = splitTurns(session.messages)
  if (turns.length <= keepPrev) return session
  let summary = session.summary
  for (const turn of turns.slice(0, turns.length - keepPrev)) {
    summary = mergeSummary(summary, turn, options.maxSummaryChars)
  }
  const kept = keepPrev === 0 ? [] : turns.slice(-keepPrev).flat()
  return {
    ...session,
    messages: kept,
    ...(summary === undefined ? {} : { summary }),
    updatedAt: now,
  }
}

/**
 * 提示词预算：折叠最旧轮次直到总字符数落进 `maxPromptChars`。
 *
 * `systemChars` 是本轮系统提示词长度；摘要长度另外计入（摘要在系统提示词里）。
 */
export function foldTurnsForBudget(
  session: ButlerSessionRecord,
  options: ContextWindowOptions,
  systemChars: number,
  currentChars: number,
  now: string,
): ButlerSessionRecord {
  const max = options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS
  let turns = splitTurns(session.messages)
  let summary = session.summary
  let size = turns.reduce((total, turn) => total + turnChars(turn), 0)
  let changed = false
  while (systemChars + size + currentChars + (summary?.length ?? 0) > max && turns.length > 1) {
    const oldest = turns[0]
    if (!oldest) break
    summary = mergeSummary(summary, oldest, options.maxSummaryChars)
    size -= turnChars(oldest)
    turns = turns.slice(1)
    changed = true
  }
  if (!changed) return session
  return {
    ...session,
    messages: turns.flat(),
    ...(summary === undefined ? {} : { summary }),
    updatedAt: now,
  }
}

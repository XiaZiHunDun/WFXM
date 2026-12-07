/**
 * Phase 9 P2 — deterministic condensation for owner notifications.
 *
 * Long task/subagent replies used to be cut at a fixed 400 chars, which often
 * dropped the conclusion. This module keeps the readable skeleton instead:
 * first paragraph + up to five points + the trailing paragraph, plus a
 * `/详情 <id>` hint. It is pure and synchronous — no LLM, no I/O.
 */
import type { MessageKind, OutboundFacts } from "./presentation-pipeline.js"

/** Soft budget per kind (WeChat). `chat` stays uncapped by design (P2). */
export const KIND_BUDGET_CHARS: Partial<Record<MessageKind, number>> = {
  progress: 120,
  result: 600,
  failure: 500,
  confirm: 400,
  reminder: 300,
}

const MAX_POINTS = 5
const ELLIPSIS = "…"
const POINT_PATTERN = /^(?:[-*•·]|\d+[.、)]|[（(]\d+[)）])\s*/

export interface CondenseInput {
  readonly text: string
  readonly maxChars: number
  readonly detailRef?: string
}

export interface CondenseOutcome {
  readonly text: string
  readonly condensed: boolean
}

/** Cuts to `maxChars`, keeping a trailing ellipsis and never splitting emoji. */
export function clipToChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  let end = maxChars - 1
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    // 不在 emoji 代理对中间切断。
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return `${text.slice(0, Math.max(0, end))}${ELLIPSIS}`
}

function normalizePoint(line: string): string {
  return `· ${line.replace(POINT_PATTERN, "").trim()}`
}

export function detailHint(detailRef?: string): string {
  const ref = detailRef?.trim() ?? ""
  return ref.length > 0 ? `回复 /详情 ${ref} 查看全文` : "（内容较长，已精简）"
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return "不到 1 秒"
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds} 秒`
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
}

/** 结构化事实优先：有 facts 时不再把整段正文交给模型/截断逻辑。 */
export function renderFactLines(facts: OutboundFacts): string[] {
  const lines: string[] = []
  const files = (facts.changedFiles ?? []).filter((file) => file.trim().length > 0)
  if (files.length > 0) {
    const names = files.map((file) => file.split(/[\\/]/).filter(Boolean).pop() ?? file)
    const shown = names.slice(0, 3).join("、")
    lines.push(
      names.length > 3
        ? `改了 ${names.length} 个文件（${shown} 等）`
        : `改了 ${names.length} 个文件（${shown}）`,
    )
  }
  if (facts.tests) lines.push(`测试 ${facts.tests.passed} 通过 / ${facts.tests.failed} 失败`)
  if (facts.durationMs !== undefined && facts.durationMs >= 0) {
    lines.push(`用时 ${formatDuration(facts.durationMs)}`)
  }
  if (facts.errorCode) lines.push(`错误码：${facts.errorCode}`)
  if (facts.nextAction) lines.push(`建议：${facts.nextAction}`)
  return lines
}

/** 有 facts 时 body 只留一句引言。 */
export function introLine(body: string, maxChars = 80): string {
  const first = body
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  return first === undefined ? "" : clipToChars(first, maxChars)
}

/**
 * 首段 + 至多 5 条要点 + 末段 + 详情入口，超预算仍在 `maxChars` 内。
 * 顺序固定，结果可直接发送，不抛错。
 */
export function condenseNotification(input: CondenseInput): CondenseOutcome {
  const maxChars = Math.max(1, input.maxChars)
  if (input.text.length <= maxChars) return { text: input.text, condensed: false }

  const lines = input.text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  const heading = lines[0] ?? ""
  const rest = lines.slice(1)
  const tail = rest.length > 1 ? (rest[rest.length - 1] ?? "") : ""
  const middle = rest.slice(0, rest.length > 1 ? rest.length - 1 : rest.length)
  const introCandidate = middle[0] ?? ""
  const intro =
    introCandidate.length > 0 && !POINT_PATTERN.test(introCandidate) ? introCandidate : ""
  const pointPool = intro.length > 0 ? middle.slice(1) : middle
  const preferred = pointPool.filter((line) => POINT_PATTERN.test(line))
  const points = (preferred.length > 0 ? preferred : pointPool).slice(0, MAX_POINTS)
  const hint = detailHint(input.detailRef)

  const build = (
    headingText: string,
    introText: string,
    selected: readonly string[],
    tailText: string,
  ): string =>
    [headingText, introText, ...selected.map(normalizePoint), tailText, hint]
      .filter((part) => part.length > 0)
      .join("\n")

  const headingText = heading
  let introText = intro
  let selected = [...points]
  let tailText = tail
  let candidate = build(headingText, introText, selected, tailText)

  while (candidate.length > maxChars && selected.length > 0) {
    selected = selected.slice(0, -1)
    candidate = build(headingText, introText, selected, tailText)
  }

  // 预算不够时按「先引言、再末段尾巴、最后标题」的顺序退让，
  // 保证失败消息的末尾错误段优先于装饰性内容。
  if (candidate.length > maxChars && introText.length > 0) {
    const reserved =
      headingText.length + (tailText.length > 0 ? tailText.length + 1 : 0) + hint.length + 2
    introText = clipToChars(introText, maxChars - reserved)
    candidate = build(headingText, introText, selected, tailText)
  }

  if (candidate.length > maxChars && tailText.length > 0) {
    const reserved =
      headingText.length + (introText.length > 0 ? introText.length + 1 : 0) + hint.length + 2
    tailText = clipToChars(tailText, maxChars - reserved)
    candidate = build(headingText, introText, selected, tailText)
  }

  if (candidate.length > maxChars) {
    introText = ""
    candidate = build(headingText, introText, selected, tailText)
  }

  if (candidate.length > maxChars) {
    tailText = ""
    candidate = build(headingText, introText, selected, tailText)
  }

  if (candidate.length > maxChars) candidate = clipToChars(candidate, maxChars)
  return { text: candidate, condensed: true }
}

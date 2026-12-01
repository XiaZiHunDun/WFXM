/**
 * Phase 9 — the one exit every owner-visible message goes through.
 *
 * `present()` turns a typed `RawOutbound` into a `PresentedMessage`: it picks
 * the layout for the message kind, applies the WeChat text rules from
 * `presentation.ts` (sanitize / cap / split) and, since P2, condenses
 * notification kinds to their per-kind budget. It performs no I/O — the caller
 * still sends `parts` through its ChannelPort.
 *
 * P1 kept output equivalent to the legacy paths (`chat` = butler reply,
 * `result` / `failure` = heading + detail lines). P1 决定：P2 只压缩通知类
 * 消息；`chat`（对话与确定性命令共用出口）维持原有截断/分条行为。
 */
import {
  FALLBACK_REPLY,
  MAX_REPLY_CHARS,
  MAX_WECHAT_MESSAGE_CHARS,
  TRUNCATION_NOTICE,
  sanitizeForWechat,
  splitForWechat,
} from "./presentation.js"
import {
  KIND_BUDGET_CHARS,
  condenseNotification,
  introLine,
  renderFactLines,
} from "./presentation-condense.js"

export type MessageKind =
  | "chat" // 用户对话回复
  | "progress" // 任务开始/阶段推进（P3 模板）
  | "result" // 任务或子代理完成
  | "failure" // 失败/需人工
  | "confirm" // 审批/澄清（P3 模板）
  | "reminder" // 定时提醒/巡检（P3 模板）

/** 结构化事实：存在时优先于自由文本渲染，避免整段正文被截断。 */
export interface OutboundFacts {
  readonly taskTitle?: string
  readonly changedFiles?: readonly string[]
  readonly tests?: { readonly passed: number; readonly failed: number }
  readonly durationMs?: number
  readonly errorCode?: string
  readonly nextAction?: string
}

export interface RawOutbound {
  readonly kind: MessageKind
  /** 原始正文（管家回复 / 子代理产物 / 通知明细行）。 */
  readonly body: string
  /** 通知类标题；chat 不使用。 */
  readonly title?: string
  /** 压缩后追加的 `/详情` 引用（任务短 id / run id）。 */
  readonly detailRef?: string
  readonly facts?: OutboundFacts
  /** runId / taskId / conversationId，用于后续 /详情 与去重。 */
  readonly correlationId: string
  /** 同一 correlationId 下的重发版本；默认 0。 */
  readonly revision?: number
  readonly severity?: "info" | "warn" | "error"
}

export interface PresentedMessage {
  readonly kind: MessageKind
  readonly title?: string
  /** 已按渠道上限切分，可直接逐条发送。 */
  readonly parts: readonly string[]
  /** `${correlationId}:${kind}:${revision}`（幂等去重交给发送方）。 */
  readonly deliveryKey: string
  readonly degraded: "none" | "truncated" | "fallback"
  readonly meta: { readonly inputChars: number; readonly outputChars: number }
}

export interface ChannelProfile {
  /** wechat：纯文本、1800 字；demo：允许 Markdown、更长（P3 起用）。 */
  readonly id: "wechat" | "demo"
  readonly maxChars: number
  readonly markdown: boolean
}

export const WECHAT_PROFILE: ChannelProfile = {
  id: "wechat",
  maxChars: MAX_WECHAT_MESSAGE_CHARS,
  markdown: false,
}

export const DEMO_PROFILE: ChannelProfile = {
  id: "demo",
  maxChars: MAX_REPLY_CHARS,
  markdown: true,
}

/** 一次呈现的结构化事件；不包含正文。 */
export interface PresentationEvent {
  readonly kind: MessageKind
  readonly channel: ChannelProfile["id"]
  readonly correlationId: string
  readonly inputChars: number
  readonly outputChars: number
  readonly summarized: boolean
  readonly degraded: PresentedMessage["degraded"]
  readonly latencyMs: number
}

export interface PresentationObserver {
  readonly observe: (event: PresentationEvent) => void
}

export interface PresentOptions {
  readonly profile?: ChannelProfile
  /** 指标出口；抛错会被吞掉，绝不影响发送。 */
  readonly observer?: PresentationObserver
}

function renderChat(raw: RawOutbound): string {
  return raw.body
}

/** 通知类版式：标题 + 引言 + 事实要点；无 facts 时与 P1 逐字一致。 */
function renderNotice(raw: RawOutbound): string {
  const heading = raw.title ?? raw.facts?.taskTitle ?? ""
  if (raw.facts === undefined) {
    return [heading, raw.body.trim()]
      .filter((line) => line.trim().length > 0)
      .join("\n")
  }
  return [heading, introLine(raw.body), ...renderFactLines(raw.facts)]
    .filter((line) => line.trim().length > 0)
    .join("\n")
}

/**
 * P1 只实现 chat / result / failure 的独立版式；其余 kind 暂按通知版式渲染，
 * 让调用方可以先接入统一出口，P3 再替换为专用模板。
 */
const TEMPLATES: Readonly<Record<MessageKind, (raw: RawOutbound) => string>> = {
  chat: renderChat,
  result: renderNotice,
  failure: renderNotice,
  progress: renderNotice,
  confirm: renderNotice,
  reminder: renderNotice,
}

function deliveryKeyOf(raw: RawOutbound): string {
  return `${raw.correlationId}:${raw.kind}:${raw.revision ?? 0}`
}

function observe(observer: PresentationObserver | undefined, event: PresentationEvent): void {
  if (observer === undefined) return
  try {
    observer.observe(event)
  } catch {
    // 指标出口永远不能阻断发送。
  }
}

/**
 * 呈现入口：永不抛错，模板失败时降级为固定兜底文案。
 */
export function present(raw: RawOutbound, options: PresentOptions = {}): PresentedMessage {
  const profile = options.profile ?? WECHAT_PROFILE
  const startedAt = Date.now()
  const inputChars = raw.body.length
  const cleanTitle = raw.title?.trim() ?? ""

  const finish = (
    parts: readonly string[],
    degraded: PresentedMessage["degraded"],
    summarized: boolean,
  ): PresentedMessage => {
    const message: PresentedMessage = {
      kind: raw.kind,
      ...(cleanTitle.length === 0 ? {} : { title: raw.title }),
      parts,
      deliveryKey: deliveryKeyOf(raw),
      degraded,
      meta: {
        inputChars,
        outputChars: parts.reduce((total, part) => total + part.length, 0),
      },
    }
    observe(options.observer, {
      kind: raw.kind,
      channel: profile.id,
      correlationId: raw.correlationId,
      inputChars,
      outputChars: message.meta.outputChars,
      summarized,
      degraded,
      latencyMs: Date.now() - startedAt,
    })
    return message
  }

  let text = ""
  try {
    text = TEMPLATES[raw.kind](raw)
  } catch {
    return finish([FALLBACK_REPLY], "fallback", false)
  }

  const clean = sanitizeForWechat(text)
  if (clean.length === 0) return finish([FALLBACK_REPLY], "fallback", false)

  let content = clean
  let summarized = false
  const budget = profile.id === "wechat" ? KIND_BUDGET_CHARS[raw.kind] : undefined
  // `confirm` 的选项必须完整，永不压缩；chat 在 P2 保持原样。
  if (raw.kind !== "confirm" && budget !== undefined && clean.length > budget) {
    const condensed = condenseNotification({
      text: clean,
      maxChars: budget,
      ...(raw.detailRef === undefined ? {} : { detailRef: raw.detailRef }),
    })
    content = condensed.text
    summarized = condensed.condensed
  }

  const hardTruncated = content.length > MAX_REPLY_CHARS
  const finalized = hardTruncated
    ? `${content.slice(0, MAX_REPLY_CHARS)}\n${TRUNCATION_NOTICE}`
    : content
  const parts = splitForWechat(finalized, profile.maxChars)
  return finish(
    parts,
    summarized || hardTruncated ? "truncated" : "none",
    summarized,
  )
}

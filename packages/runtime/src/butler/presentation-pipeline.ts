/**
 * Phase 9 P1 — the one exit every owner-visible message goes through.
 *
 * `present()` turns a typed `RawOutbound` into a `PresentedMessage`: it picks
 * the layout for the message kind, reuses the WeChat text rules from
 * `presentation.ts` (sanitize / cap / split) and reports how the message was
 * degraded. It performs no I/O — the caller still sends `parts` through its
 * ChannelPort.
 *
 * P1 keeps output equivalent to the legacy paths: `chat` renders the butler
 * reply, `result` / `failure` render the existing heading + detail-line
 * notification layout. Budgets, condensation and `/详情` arrive in P2.
 */
import {
  FALLBACK_REPLY,
  MAX_REPLY_CHARS,
  MAX_WECHAT_MESSAGE_CHARS,
  TRUNCATION_NOTICE,
  sanitizeForWechat,
  splitForWechat,
} from "./presentation.js"

export type MessageKind =
  | "chat" // 用户对话回复
  | "progress" // 任务开始/阶段推进（P3 模板）
  | "result" // 任务或子代理完成
  | "failure" // 失败/需人工
  | "confirm" // 审批/澄清（P3 模板）
  | "reminder" // 定时提醒/巡检（P3 模板）

export interface RawOutbound {
  readonly kind: MessageKind
  /** 原始正文（管家回复 / 子代理产物 / 通知明细行）。 */
  readonly body: string
  /** 通知类标题；chat 不使用。 */
  readonly title?: string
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

function renderChat(raw: RawOutbound): string {
  return raw.body
}

/** 通知类版式：标题一行 + 调用方已排好的明细行（与旧模板逐字一致）。 */
function renderNotice(raw: RawOutbound): string {
  return [raw.title ?? "", raw.body.trim()]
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

function fallbackMessage(raw: RawOutbound, inputChars: number): PresentedMessage {
  return {
    kind: raw.kind,
    ...(raw.title === undefined || raw.title.trim().length === 0 ? {} : { title: raw.title }),
    parts: [FALLBACK_REPLY],
    deliveryKey: deliveryKeyOf(raw),
    degraded: "fallback",
    meta: { inputChars, outputChars: FALLBACK_REPLY.length },
  }
}

/**
 * 呈现入口：永不抛错，模板失败时降级为固定兜底文案。
 */
export function present(
  raw: RawOutbound,
  profile: ChannelProfile = WECHAT_PROFILE,
): PresentedMessage {
  const inputChars = raw.body.length
  let text = ""
  try {
    text = TEMPLATES[raw.kind](raw)
  } catch {
    return fallbackMessage(raw, inputChars)
  }

  const clean = sanitizeForWechat(text)
  if (clean.length === 0) return fallbackMessage(raw, inputChars)

  const truncated = clean.length > MAX_REPLY_CHARS
  const finalized = truncated ? `${clean.slice(0, MAX_REPLY_CHARS)}\n${TRUNCATION_NOTICE}` : clean
  const parts = splitForWechat(finalized, profile.maxChars)
  return {
    kind: raw.kind,
    ...(raw.title === undefined || raw.title.trim().length === 0 ? {} : { title: raw.title }),
    parts,
    deliveryKey: deliveryKeyOf(raw),
    degraded: truncated ? "truncated" : "none",
    meta: {
      inputChars,
      outputChars: parts.reduce((total, part) => total + part.length, 0),
    },
  }
}

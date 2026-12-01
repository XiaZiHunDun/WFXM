/**
 * Phase 9 — the one exit every owner-visible message goes through.
 *
 * `present()` turns a typed `RawOutbound` into a `PresentedMessage`: it picks
 * the layout for the message kind, applies the channel rules (sanitize / cap /
 * split) and condenses notification kinds to their per-kind budget. It performs
 * no I/O — the caller still sends `parts` through its ChannelPort.
 *
 * P1 kept output equivalent to the legacy paths (`chat` = butler reply,
 * `result` / `failure` = heading + detail lines). P1 决定：P2 只压缩通知类
 * 消息；`chat`（对话与确定性命令共用出口）维持原有截断/分条行为。
 *
 * P3 adds the remaining kind templates (`progress` / `reminder` / `confirm`),
 * the demo markdown profile, and an optional asynchronous LLM summarizer.
 * `presentAsync()` is synchronous `present()` plus a bounded summary attempt;
 * it falls back to deterministic condensation on null / error / timeout.
 */
import {
  FALLBACK_REPLY,
  MAX_REPLY_CHARS,
  MAX_WECHAT_MESSAGE_CHARS,
  TRUNCATION_NOTICE,
  sanitizeForDemo,
  sanitizeForWechat,
  splitForWechat,
} from "./presentation.js"
import {
  KIND_BUDGET_CHARS,
  clipToChars,
  condenseNotification,
  detailHint,
  introLine,
  renderFactLines,
} from "./presentation-condense.js"

export type MessageKind =
  | "chat" // 用户对话回复
  | "progress" // 任务开始/阶段推进
  | "result" // 任务或子代理完成
  | "failure" // 失败/需人工
  | "confirm" // 审批/澄清
  | "reminder" // 定时提醒/巡检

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
  /** wechat：纯文本、1800 字；demo：允许 Markdown、更长。 */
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

/**
 * Optional compression port (P3). Composition roots only wire an LLM-backed
 * implementation when the env switch is on; `null` means "give up" and the
 * pipeline falls back to deterministic condensation. Implementations swallow
 * their own errors.
 */
export interface OutboundSummarizer {
  readonly id: "deterministic" | "llm"
  summarize(input: {
    readonly kind: MessageKind
    readonly text: string
    readonly maxChars: number
  }): Promise<string | null>
}

/** 只有完成/提醒类通知才允许交给模型压缩。 */
export const SUMMARIZABLE_KINDS: readonly MessageKind[] = ["result", "reminder"]

/** 摘要硬超时；到点立即回退确定性压缩。 */
export const SUMMARY_TIMEOUT_MS = 2000

export interface PresentOptions {
  readonly profile?: ChannelProfile
  /** 指标出口；抛错会被吞掉，绝不影响发送。 */
  readonly observer?: PresentationObserver
  /** P3：仅在 `presentAsync` 中生效。 */
  readonly summarizer?: OutboundSummarizer
  readonly summaryTimeoutMs?: number
}

function sanitizeFor(profile: ChannelProfile, text: string): string {
  return profile.markdown ? sanitizeForDemo(text) : sanitizeForWechat(text)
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

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  )
}

/** 进度：单行「在做什么 · 到哪一步」。 */
function renderProgress(raw: RawOutbound): string {
  const heading = raw.title?.trim() || raw.facts?.taskTitle?.trim() || "任务进行中"
  const step = firstLine(raw.body)
  return step.length === 0 || step === heading
    ? `【进行中】${heading}`
    : `【进行中】${heading} · ${step}`
}

/** 确认：标题 + 问题/选项，选项一行不丢；永不压缩。 */
function renderConfirm(raw: RawOutbound): string {
  return [raw.title?.trim() ?? "", raw.body.trim()]
    .filter((line) => line.length > 0)
    .join("\n")
}

/**
 * 提醒：标题与首行同行，保持历史文案「【提醒】交周报」；剩余行原样保留
 * （例如补发时间说明）。
 */
function renderReminder(raw: RawOutbound): string {
  const heading = raw.title?.trim() ?? ""
  const lines = raw.body
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const first = lines[0]
  if (first === undefined) return heading
  return [
    heading.length > 0 ? `${heading}${first}` : first,
    ...lines.slice(1),
  ].join("\n")
}

const TEMPLATES: Readonly<Record<MessageKind, (raw: RawOutbound) => string>> = {
  chat: renderChat,
  progress: renderProgress,
  result: renderNotice,
  failure: renderNotice,
  confirm: renderConfirm,
  reminder: renderReminder,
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

/** 渲染并清洗；返回 null 表示模板失败或清洗后为空。 */
function renderClean(raw: RawOutbound, profile: ChannelProfile): string | null {
  let text: string
  try {
    text = TEMPLATES[raw.kind](raw)
  } catch {
    return null
  }
  const clean = sanitizeFor(profile, text)
  return clean.length === 0 ? null : clean
}

/** 摘要结果按预算裁切，并在有 detailRef 时附上 `/详情` 入口。 */
function fitSummary(summary: string, maxChars: number, detailRef?: string): string {
  const budget = Math.max(1, maxChars)
  const ref = detailRef?.trim() ?? ""
  if (ref.length === 0) return clipToChars(summary, budget)
  const hint = detailHint(ref)
  const available = budget - hint.length - 1
  if (available <= 0) return clipToChars(summary, budget)
  const body =
    summary.length <= available
      ? summary
      : `${clipToChars(summary, Math.max(1, available - 1))}`
  return `${body}\n${hint}`
}

interface BuildArgs {
  readonly raw: RawOutbound
  readonly profile: ChannelProfile
  readonly clean: string
  readonly summarizedText?: string | null
  readonly options: PresentOptions
  readonly startedAt: number
  readonly inputChars: number
}

function buildPresented(args: BuildArgs): PresentedMessage {
  const { raw, profile, clean } = args
  const cleanTitle = raw.title?.trim() ?? ""
  let content = clean
  let summarized = false
  const budget = profile.id === "wechat" ? KIND_BUDGET_CHARS[raw.kind] : undefined
  // `confirm` 的选项必须完整，永不压缩；chat 在 P2 保持原样。
  if (raw.kind !== "confirm" && budget !== undefined && clean.length > budget) {
    const summary = args.summarizedText?.trim() ?? ""
    if (summary.length > 0) {
      content = fitSummary(sanitizeFor(profile, summary), budget, raw.detailRef)
      summarized = true
    } else {
      const condensed = condenseNotification({
        text: clean,
        maxChars: budget,
        ...(raw.detailRef === undefined ? {} : { detailRef: raw.detailRef }),
      })
      content = condensed.text
      summarized = condensed.condensed
    }
  }

  const hardTruncated = content.length > MAX_REPLY_CHARS
  const finalized = hardTruncated
    ? `${content.slice(0, MAX_REPLY_CHARS)}\n${TRUNCATION_NOTICE}`
    : content
  const parts = splitForWechat(finalized, profile.maxChars)
  const message: PresentedMessage = {
    kind: raw.kind,
    ...(cleanTitle.length === 0 ? {} : { title: raw.title }),
    parts,
    deliveryKey: deliveryKeyOf(raw),
    degraded: summarized || hardTruncated ? "truncated" : "none",
    meta: {
      inputChars: args.inputChars,
      outputChars: parts.reduce((total, part) => total + part.length, 0),
    },
  }
  observe(args.options.observer, {
    kind: raw.kind,
    channel: profile.id,
    correlationId: raw.correlationId,
    inputChars: args.inputChars,
    outputChars: message.meta.outputChars,
    summarized,
    degraded: message.degraded,
    latencyMs: Date.now() - args.startedAt,
  })
  return message
}

function fallbackPresented(
  raw: RawOutbound,
  profile: ChannelProfile,
  options: PresentOptions,
  startedAt: number,
  inputChars: number,
): PresentedMessage {
  const cleanTitle = raw.title?.trim() ?? ""
  const message: PresentedMessage = {
    kind: raw.kind,
    ...(cleanTitle.length === 0 ? {} : { title: raw.title }),
    parts: [FALLBACK_REPLY],
    deliveryKey: deliveryKeyOf(raw),
    degraded: "fallback",
    meta: { inputChars, outputChars: FALLBACK_REPLY.length },
  }
  observe(options.observer, {
    kind: raw.kind,
    channel: profile.id,
    correlationId: raw.correlationId,
    inputChars,
    outputChars: message.meta.outputChars,
    summarized: false,
    degraded: "fallback",
    latencyMs: Date.now() - startedAt,
  })
  return message
}

function presentInternal(
  raw: RawOutbound,
  options: PresentOptions,
  startedAt: number,
): PresentedMessage {
  const profile = options.profile ?? WECHAT_PROFILE
  const inputChars = raw.body.length
  const clean = renderClean(raw, profile)
  if (clean === null) {
    return fallbackPresented(raw, profile, options, startedAt, inputChars)
  }
  return buildPresented({
    raw,
    profile,
    clean,
    options,
    startedAt,
    inputChars,
  })
}

/**
 * 呈现入口：永不抛错，模板失败时降级为固定兜底文案。
 */
export function present(raw: RawOutbound, options: PresentOptions = {}): PresentedMessage {
  return presentInternal(raw, options, Date.now())
}

async function summarizeWithTimeout(
  summarizer: OutboundSummarizer,
  input: { readonly kind: MessageKind; readonly text: string; readonly maxChars: number },
  timeoutMs: number,
): Promise<string | null> {
  if (timeoutMs <= 0) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
      timer.unref?.()
    })
    const attempt = Promise.resolve()
      .then(() => summarizer.summarize(input))
      .then((value) => (typeof value === "string" && value.trim().length > 0 ? value : null))
      .catch(() => null)
    return await Promise.race([attempt, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 异步呈现：通知类超预算时先尝试摘要端口，超时/抛错/返回 null 都回退到
 * 确定性压缩。未配置摘要器时与 `present` 完全等价。
 */
export async function presentAsync(
  raw: RawOutbound,
  options: PresentOptions = {},
): Promise<PresentedMessage> {
  const startedAt = Date.now()
  const profile = options.profile ?? WECHAT_PROFILE
  const budget = profile.id === "wechat" ? KIND_BUDGET_CHARS[raw.kind] : undefined
  const summarizer = options.summarizer
  if (
    summarizer === undefined ||
    budget === undefined ||
    !SUMMARIZABLE_KINDS.includes(raw.kind)
  ) {
    return presentInternal(raw, options, startedAt)
  }
  const clean = renderClean(raw, profile)
  if (clean === null || clean.length <= budget) {
    return presentInternal(raw, options, startedAt)
  }
  const summary = await summarizeWithTimeout(
    summarizer,
    { kind: raw.kind, text: clean, maxChars: budget },
    options.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS,
  )
  if (summary === null) return presentInternal(raw, options, startedAt)
  return buildPresented({
    raw,
    profile,
    clean,
    summarizedText: summary,
    options,
    startedAt,
    inputChars: raw.body.length,
  })
}

/**
 * 渠道层消息协议 v1（DESIGN §7 Channel 的入站/出站消息契约）。
 *
 * 目的：把「渠道层能收到什么、能发出什么」收敛成封闭集合。任何渠道
 * （微信 iLink、Slack、Telegram）的上游报文字段，最终都必须映射到本文件
 * 定义的某一个 `kind`，不允许出现协议外的消息类别。渠道适配器只负责
 * 翻译，管家侧只认识这里的类型。
 *
 * 入站（6+1 类）：text / image / voice / file / video / command / event。
 *   - 链接、位置、贴纸等 iLink 没有独立字段的形态按 text 处理（链接文本里
 *     自带的 URL 由模型自行理解），不单独设类别。
 *   - command 是 text 的确定性分支（`/xxx` 前缀），单独成类是为了让渠道层
 *     CI 能锁定「命令不走模型」这条链路。
 *   - event 承接系统事件（审批回调、会话过期、机器人生命周期）。
 *
 * 出站（4 类）：reply-text / reply-media / notice / noop。
 *   - reply-media 只有 image / file 两种可发送媒体；模型仍然写
 *     `[[media:path]]`，渠道层解析后映射到本类，发送实现只有一套。
 *   - notice 是管家主动推送（任务完成/失败、审批提醒），与 reply-text 走
 *     同一发送实现，但语义上不是「对某条消息的回复」。
 *   - noop 表示「没有任何可发送内容」，让调用方显式跳过而不是伪造空消息。
 *
 * 兼容性：`protocol` 字段是所有消息的版本锚点。新增类别必须同时升级版本
 * 号并更新 `packages/*` 里的能力声明，否则渠道层 CI 会失败。
 */
import type { ChannelKind } from "./channel.js"

export const CHANNEL_PROTOCOL_VERSION = "v1"

export const CHANNEL_INBOUND_KINDS = [
  "text",
  "image",
  "voice",
  "file",
  "video",
  "command",
  "event",
] as const
export type ChannelInboundKind = (typeof CHANNEL_INBOUND_KINDS)[number]

export const CHANNEL_OUTBOUND_KINDS = ["reply-text", "reply-media", "notice", "noop"] as const
export type ChannelOutboundKind = (typeof CHANNEL_OUTBOUND_KINDS)[number]

export const CHANNEL_MEDIA_KINDS = ["image", "voice", "file", "video"] as const
export type ChannelMediaKind = (typeof CHANNEL_MEDIA_KINDS)[number]

/** 出站可发送的媒体：语音/视频不入出站集合（不作为回复附件投递）。 */
export const CHANNEL_OUTBOUND_MEDIA_KINDS = ["image", "file"] as const
export type ChannelOutboundMediaKind = (typeof CHANNEL_OUTBOUND_MEDIA_KINDS)[number]

export const CHANNEL_INBOUND_EVENTS = [
  "approval",
  "session-expired",
  "lifecycle",
  "unknown",
] as const
export type ChannelInboundEventName = (typeof CHANNEL_INBOUND_EVENTS)[number]

export type ChannelMessageScope = "dm" | "group"

export interface ChannelInboundMedia {
  readonly kind: ChannelMediaKind
  /** 上游文件名（iLink 图片/文件可能带，转发时复用）。 */
  readonly fileName?: string
  /** 落盘后按扩展名推断的 MIME，供附件库与多模态直通使用。 */
  readonly mimeType?: string
  readonly sizeBytes?: number
  /** 下载/缓存后的本地路径；未落盘时缺省。 */
  readonly localPath?: string
  /** 统一附件库 id；只有图片会带，用于直通给支持视觉的模型。 */
  readonly attachmentId?: string
  /** 语音转写文本（上游自带或 ASR 产出）。 */
  readonly transcript?: string
}

export interface ChannelInboundMessage {
  readonly protocol: typeof CHANNEL_PROTOCOL_VERSION
  readonly channelKind: ChannelKind
  readonly kind: ChannelInboundKind
  /** 渠道侧稳定消息 id；上游缺失时由适配器合成确定性 id。 */
  readonly messageId: string
  readonly fromUserId: string
  /** 会话标识：私聊等于 fromUserId，群聊等于群 id。 */
  readonly conversationId: string
  readonly scope: ChannelMessageScope
  /** 上游消息时间（毫秒）；缺失时由消费方补齐。 */
  readonly occurredAtMs?: number
  /**
   * 可读正文：text/command 为原文；媒体为占位或转写文本；event 为人读描述。
   * 媒体类允许为空字符串（下载链路会在 enrich 阶段补摘要）。
   */
  readonly text: string
  readonly media?: ChannelInboundMedia
  /** 仅 kind === "event" 时存在。 */
  readonly eventName?: ChannelInboundEventName
}

export interface ChannelOutboundMedia {
  readonly kind: ChannelOutboundMediaKind
  /** 允许发送的本地路径（由渠道层按白名单校验后传入）。 */
  readonly path: string
  readonly name: string
  readonly caption?: string
}

export type ChannelOutboundTextMessage = {
  readonly protocol: typeof CHANNEL_PROTOCOL_VERSION
  readonly kind: "reply-text"
  readonly text: string
}

export type ChannelOutboundMediaMessage = {
  readonly protocol: typeof CHANNEL_PROTOCOL_VERSION
  readonly kind: "reply-media"
  /** 与媒体一起发送的说明文字；无文字时为 ""。 */
  readonly text: string
  readonly media: ChannelOutboundMedia
}

export type ChannelOutboundNoticeMessage = {
  readonly protocol: typeof CHANNEL_PROTOCOL_VERSION
  readonly kind: "notice"
  readonly text: string
}

export type ChannelOutboundNoopMessage = {
  readonly protocol: typeof CHANNEL_PROTOCOL_VERSION
  readonly kind: "noop"
  readonly reason: string
}

export type ChannelOutboundMessage =
  | ChannelOutboundTextMessage
  | ChannelOutboundMediaMessage
  | ChannelOutboundNoticeMessage
  | ChannelOutboundNoopMessage

/**
 * 渠道能力声明：CI 用它交叉校验「声明支持」与「协议全集」是否一致，
 * 避免新增类别后某个渠道静默失联。
 */
export interface ChannelCapabilities {
  readonly channelKind: ChannelKind
  /** 能够完整解析并交付给管家侧的入站类别。 */
  readonly inbound: readonly ChannelInboundKind[]
  /** 能收到、但当前只落盘/占位、不做语义解析的入站类别（与 inbound 不重叠）。 */
  readonly unsupportedInbound: readonly ChannelInboundKind[]
  readonly outbound: readonly ChannelOutboundKind[]
  readonly outboundMedia: readonly ChannelOutboundMediaKind[]
  /** 单条文本上限（字符）；超过由渠道层切分。 */
  readonly maxTextChars: number
  /** 单个媒体上限（字节）；超过直接拒绝而不是截断。 */
  readonly maxMediaBytes: number
}

const INBOUND_KIND_SET = new Set<string>(CHANNEL_INBOUND_KINDS)
const OUTBOUND_KIND_SET = new Set<string>(CHANNEL_OUTBOUND_KINDS)
const MEDIA_KIND_SET = new Set<string>(CHANNEL_MEDIA_KINDS)
const INBOUND_EVENT_SET = new Set<string>(CHANNEL_INBOUND_EVENTS)
const OUTBOUND_MEDIA_KIND_SET = new Set<string>(CHANNEL_OUTBOUND_MEDIA_KINDS)

export function isChannelInboundKind(value: unknown): value is ChannelInboundKind {
  return typeof value === "string" && INBOUND_KIND_SET.has(value)
}

export function isChannelOutboundKind(value: unknown): value is ChannelOutboundKind {
  return typeof value === "string" && OUTBOUND_KIND_SET.has(value)
}

export function isChannelMediaKind(value: unknown): value is ChannelMediaKind {
  return typeof value === "string" && MEDIA_KIND_SET.has(value)
}

export function isChannelInboundEventName(value: unknown): value is ChannelInboundEventName {
  return typeof value === "string" && INBOUND_EVENT_SET.has(value)
}

export function isChannelOutboundMediaKind(value: unknown): value is ChannelOutboundMediaKind {
  return typeof value === "string" && OUTBOUND_MEDIA_KIND_SET.has(value)
}

/** text 与 command 的唯一区别：`/` 前缀走确定性命令链路，不进模型。 */
export function classifyChannelInboundText(text: string): "text" | "command" {
  return /^\/[^\s/]/.test(text.trim()) ? "command" : "text"
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

/**
 * 入站消息是否满足协议不变量。返回空数组即合规；CI 对全部 fixture
 * 断言为空，运行时适配器可用来记录告警。
 */
export function channelInboundViolations(message: ChannelInboundMessage): readonly string[] {
  const violations: string[] = []
  if (message.protocol !== CHANNEL_PROTOCOL_VERSION) {
    violations.push(`protocol must be ${CHANNEL_PROTOCOL_VERSION}`)
  }
  if (!isChannelInboundKind(message.kind)) {
    violations.push(`unknown inbound kind: ${String(message.kind)}`)
  }
  if (!isNonBlank(message.fromUserId)) violations.push("fromUserId must not be blank")
  if (!isNonBlank(message.conversationId)) violations.push("conversationId must not be blank")
  if (message.scope !== "dm" && message.scope !== "group") {
    violations.push(`unknown scope: ${String(message.scope)}`)
  }
  if (typeof message.text !== "string") violations.push("text must be a string")
  const mediaKind = message.kind
  const mediaExpected = isChannelMediaKind(mediaKind)
  if (mediaExpected) {
    if (!message.media) {
      violations.push(`kind ${mediaKind} requires media`)
    } else if (message.media.kind !== mediaKind) {
      violations.push(`media.kind ${message.media.kind} must equal kind ${mediaKind}`)
    }
  } else if (message.media) {
    violations.push(`kind ${message.kind} must not carry media`)
  }
  const eventExpected = message.kind === "event"
  if (eventExpected) {
    if (!isChannelInboundEventName(message.eventName)) {
      violations.push(`kind event requires a known eventName`)
    }
  } else if (message.eventName !== undefined) {
    violations.push(`kind ${message.kind} must not carry eventName`)
  }
  if ((message.kind === "text" || message.kind === "command") && !isNonBlank(message.text)) {
    violations.push(`kind ${message.kind} requires non-blank text`)
  }
  if (message.occurredAtMs !== undefined && !Number.isFinite(message.occurredAtMs)) {
    violations.push("occurredAtMs must be a finite number")
  }
  return violations
}

/** 出站消息是否满足协议不变量。 */
export function channelOutboundViolations(message: ChannelOutboundMessage): readonly string[] {
  const violations: string[] = []
  if (message.protocol !== CHANNEL_PROTOCOL_VERSION) {
    violations.push(`protocol must be ${CHANNEL_PROTOCOL_VERSION}`)
  }
  if (!isChannelOutboundKind(message.kind)) {
    violations.push(`unknown outbound kind: ${String(message.kind)}`)
  }
  if (message.kind === "noop") {
    if (!isNonBlank(message.reason)) violations.push("noop requires a reason")
    return violations
  }
  if (typeof message.text !== "string") violations.push("text must be a string")
  if (message.kind === "reply-media") {
    if (!isChannelOutboundMediaKind(message.media?.kind)) {
      violations.push("reply-media requires an image/file media kind")
    }
    if (!isNonBlank(message.media?.path)) violations.push("reply-media requires a media path")
    if (!isNonBlank(message.media?.name)) violations.push("reply-media requires a media name")
  } else if (!isNonBlank(message.text)) {
    violations.push(`kind ${message.kind} requires non-blank text`)
  }
  return violations
}

/** 能力声明是否覆盖协议全集且不重叠。 */
export function channelCapabilityViolations(capabilities: ChannelCapabilities): readonly string[] {
  const violations: string[] = []
  const inbound = new Set<string>()
  for (const kind of capabilities.inbound) {
    if (!isChannelInboundKind(kind)) violations.push(`unknown declared inbound kind: ${kind}`)
    if (inbound.has(kind)) violations.push(`duplicate declared inbound kind: ${kind}`)
    inbound.add(kind)
  }
  for (const kind of capabilities.unsupportedInbound) {
    if (!isChannelInboundKind(kind)) violations.push(`unknown unsupported inbound kind: ${kind}`)
    if (inbound.has(kind))
      violations.push(`inbound kind ${kind} declared both supported and unsupported`)
    inbound.add(kind)
  }
  for (const kind of CHANNEL_INBOUND_KINDS) {
    if (!inbound.has(kind)) violations.push(`inbound kind ${kind} is not declared`)
  }
  for (const kind of capabilities.outbound) {
    if (!isChannelOutboundKind(kind)) violations.push(`unknown declared outbound kind: ${kind}`)
  }
  for (const kind of capabilities.outboundMedia) {
    if (!isChannelOutboundMediaKind(kind)) {
      violations.push(`unknown declared outbound media kind: ${kind}`)
    }
  }
  if (!Number.isFinite(capabilities.maxTextChars) || capabilities.maxTextChars <= 0) {
    violations.push("maxTextChars must be a positive number")
  }
  if (!Number.isFinite(capabilities.maxMediaBytes) || capabilities.maxMediaBytes <= 0) {
    violations.push("maxMediaBytes must be a positive number")
  }
  return violations
}

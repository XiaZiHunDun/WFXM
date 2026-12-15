/**
 * iLink 原始报文 → 渠道层消息协议 v1 的归一化。
 *
 * 渠道层只暴露协议里的 `kind`，上游字段（item_list / room_id / msg_id ...）
 * 不允许泄漏到管家侧。任何新增上游形态都必须在这里落到协议已有的某个
 * 类别上；落不下就说明协议需要升级（见 channel-message.ts 说明）。
 */
import type {
  ChannelCapabilities,
  ChannelInboundKind,
  ChannelInboundMedia,
  ChannelInboundMessage,
  ChannelMediaKind,
} from "@butler/ports/core/channel-message.js"
import {
  CHANNEL_PROTOCOL_VERSION,
  classifyChannelInboundText,
} from "@butler/ports/core/channel-message.js"
import {
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_VIDEO,
  ITEM_VOICE,
  extractIlinkMediaPlaceholder,
  extractIlinkText,
  extractIlinkVoiceText,
  isIlinkGroupMessage,
  type ILinkResult,
} from "./ilink-protocol.js"

/**
 * 微信（iLink）渠道能力声明。CI 会校验它覆盖协议全集且与归一化实现一致。
 *
 * - video 能收到、会落盘，但当前不做语义解析 → unsupportedInbound。
 * - 语音在拿到上游转写或本地 ASR 后可用，因此算 supported。
 */
export const WECHAT_CHANNEL_CAPABILITIES: ChannelCapabilities = {
  channelKind: "wechat",
  inbound: ["text", "image", "voice", "file", "command", "event"],
  unsupportedInbound: ["video"],
  outbound: ["reply-text", "reply-media", "notice"],
  outboundMedia: ["image", "file"],
  // 与 channel-outbound.ts 的 CHANNEL_TEXT_LIMIT 对齐：超长回复由渠道层切分。
  maxTextChars: 3900,
  // 与 WECHAT_MEDIA_MAX_BYTES 默认值对齐（send-wechat-file.ts 同口径）。
  maxMediaBytes: 8 * 1024 * 1024,
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function strField(rec: Record<string, unknown>, key: string): string {
  const v = rec[key]
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : ""
}

function mediaKindOfItemType(type: unknown): ChannelMediaKind | undefined {
  if (type === ITEM_IMAGE || type === "image") return "image"
  if (type === ITEM_VOICE || type === "voice") return "voice"
  if (type === ITEM_VIDEO || type === "video") return "video"
  if (type === ITEM_FILE || type === "file") return "file"
  return undefined
}

function nestedItemKey(kind: ChannelMediaKind): string {
  if (kind === "image") return "image_item"
  if (kind === "voice") return "voice_item"
  if (kind === "video") return "video_item"
  return "file_item"
}

type ItemScan = {
  readonly kind: ChannelInboundKind
  readonly text: string
  readonly media?: ChannelInboundMedia
}

function mediaFileName(item: Record<string, unknown>, kind: ChannelMediaKind): string {
  const nested = asRecord(item[nestedItemKey(kind)])
  if (!nested) return ""
  return strField(nested, "file_name").trim()
}

/**
 * 扫描 item_list，只取一条语义（与旧 `extractIlinkContent` 的优先级一致：
 * 文本优先，其次语音转写，最后媒体占位）。
 */
function scanItemList(itemList: unknown): ItemScan | undefined {
  if (!Array.isArray(itemList)) return undefined
  const items = itemList
    .map((raw) => asRecord(raw))
    .filter((item): item is Record<string, unknown> => item !== undefined)

  const text = extractIlinkText(itemList).trim()
  if (text) {
    return { kind: classifyChannelInboundText(text), text }
  }

  for (const item of items) {
    const kind = mediaKindOfItemType(item["type"])
    if (!kind) continue
    const fileName = mediaFileName(item, kind)
    const transcript = kind === "voice" ? extractIlinkVoiceText(itemList).trim() : ""
    // 媒体统一先给占位文本，下载/转写摘要由 enrichInbound 阶段替换。
    return {
      kind,
      text: extractIlinkMediaPlaceholder(itemList),
      media: {
        kind,
        ...(fileName ? { fileName } : {}),
        ...(transcript ? { transcript } : {}),
      },
    }
  }
  return undefined
}

function readRoomId(msg: Record<string, unknown>): string {
  return strField(msg, "room_id").trim() || strField(msg, "chat_room_id").trim()
}

function readOccurredAtMs(msg: Record<string, unknown>): number | undefined {
  for (const field of ["create_time", "msg_time", "timestamp"]) {
    const raw = msg[field]
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : Number.NaN
    if (!Number.isFinite(value) || value <= 0) continue
    return value < 1e12 ? value * 1000 : value
  }
  return undefined
}

/**
 * 上游没给 message_id 时合成确定性 id：同一发送者 + 同一时间 + 同一内容视为
 * 重复投递。确定性是有意的，幂等去重依赖它不能随机变化。
 */
function syntheticMessageId(input: {
  readonly fromUserId: string
  readonly occurredAtMs?: number
  readonly kind: ChannelInboundKind
  readonly text: string
}): string {
  return [
    "ilink",
    input.fromUserId,
    input.occurredAtMs ?? 0,
    input.kind,
    input.text.slice(0, 32),
  ].join("-")
}

/** 回复所需的 iLink 会话票据；属于传输层元数据，不进渠道消息协议。 */
export function readIlinkContextToken(msg: unknown): string {
  const rec = asRecord(msg)
  return rec ? strField(rec, "context_token").trim() : ""
}

export function normalizeIlinkInbound(msg: unknown): ILinkResult<ChannelInboundMessage> {
  const rec = asRecord(msg)
  if (!rec) return { ok: false, reason: "iLink message is not an object" }
  const fromUserId = strField(rec, "from_user_id").trim()
  if (!fromUserId) return { ok: false, reason: "iLink message has no from_user_id" }

  const scan = scanItemList(rec["item_list"])
  if (!scan) return { ok: false, reason: "iLink message has no text/media content" }

  const roomId = readRoomId(rec)
  const group = isIlinkGroupMessage(rec)
  const occurredAtMs = readOccurredAtMs(rec)
  const upstreamId =
    strField(rec, "message_id").trim() ||
    strField(rec, "msg_id").trim() ||
    strField(rec, "client_id").trim()
  const messageId =
    upstreamId ||
    syntheticMessageId({
      fromUserId,
      kind: scan.kind,
      text: scan.text,
      ...(occurredAtMs === undefined ? {} : { occurredAtMs }),
    })

  return {
    ok: true,
    value: {
      protocol: CHANNEL_PROTOCOL_VERSION,
      channelKind: "wechat",
      kind: scan.kind,
      messageId,
      fromUserId,
      conversationId: group && roomId ? roomId : fromUserId,
      scope: group ? "group" : "dm",
      ...(occurredAtMs === undefined ? {} : { occurredAtMs }),
      text: scan.text,
      ...(scan.media === undefined ? {} : { media: scan.media }),
    },
  }
}

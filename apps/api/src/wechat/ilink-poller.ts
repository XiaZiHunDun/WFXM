/**
 * v5 native iLink poller — long-poll Tencent iLink, POST /v1/wechat/inbound,
 * send the butler reply back via sendmessage.
 *
 * Opt-in: BUTLER_V5_ILINK_ENABLED=1 plus WECHAT_TOKEN.
 * Started from the CLI after Hono is listening so inbound is reachable.
 */
import {
  enrichIlinkInboundContent,
  ilinkGetUpdates,
  ilinkNotify,
  ilinkSendMessage,
  inboundFromIlinkMsg,
  isIlinkGroupMessage,
  isIlinkOk,
  isSessionExpired,
  makeTranscribeVoiceWithFallback,
  type ILinkClientConfig,
  type ILinkResult,
} from "@butler/adapters"
import {
  isDmAllowed,
  isIlinkEnabled,
  parseIlinkPollerConfig,
  type DmPolicy,
  type IlinkPollerConfig,
} from "./ilink-config.js"
import { loadSyncBuf, saveSyncBuf } from "./ilink-sync.js"
import { resolveWechatInboundProjectId } from "./active-project.js"
import { envAllowsPrivateInboundHosts, isBlockedInboundHost } from "../mcp/config.js"
import { basename, extname } from "node:path"
import { unlink } from "node:fs/promises"
import { resolveAttachmentLimits } from "@butler/domain"
import { checkInboundOrder } from "./inbound-ordering.js"
import { createHash } from "node:crypto"
import { makeGuardedFetch } from "../lib/dns-recheck.js"
import { formatAttachmentInline, type AttachmentService } from "./attachment-service.js"

export type IlinkPollerLogger = {
  readonly warn: (msg: string, ...args: unknown[]) => void
  readonly error: (msg: string, ...args: unknown[]) => void
}

export type IlinkPollerHandle = {
  readonly stop: () => void
}

export type IlinkPollState = {
  syncBuf: string
  readonly seenIds: Set<string>
}

/** 入站媒体附件：让 API 层能按 id 读取图片并直通给模型。 */
export interface IlinkInboundAttachment {
  readonly id: string
  readonly mimeType?: string
  readonly name?: string
}

export type IlinkEnrichResult =
  | string
  | {
      readonly text: string
      readonly attachments?: readonly IlinkInboundAttachment[]
    }

export type IlinkCycleDeps = {
  readonly getUpdates: (syncBuf: string) => Promise<ILinkResult<Record<string, unknown>>>
  readonly postInbound: (input: {
    readonly fromUserId: string
    readonly content: string
    readonly messageId: string
    readonly attachments?: readonly IlinkInboundAttachment[]
  }) => Promise<ILinkResult<string>>
  readonly sendMessage: (input: {
    readonly to: string
    readonly text: string
    readonly contextToken?: string
    readonly clientId?: string
  }) => Promise<ILinkResult<unknown>>
  readonly accountId: string
  readonly emptyPollDelayMs: number
  readonly sessionExpiredSleepMs: number
  readonly sleep: (ms: number) => Promise<void>
  readonly dmPolicy?: DmPolicy
  readonly allowedUserIds?: readonly string[]
  readonly dropGroups?: boolean
  readonly persistSyncBuf?: (syncBuf: string) => void
  readonly enrichInbound?: (msg: unknown, content: string) => Promise<IlinkEnrichResult>
  /** Operator-visible diagnostic line for inbound receipt / drop / send failure. */
  readonly log?: (msg: string) => void
}

export type IlinkCycleStats = {
  readonly processed: number
  readonly sent: number
  readonly skipped: number
  readonly expired: boolean
  readonly empty: boolean
  /** A retryable inbound/send failure left the cursor unadvanced. */
  readonly retryPending?: boolean
}

const defaultLogger: IlinkPollerLogger = {
  warn: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.warn(msg, ...args)
  },
  error: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error(msg, ...args)
  },
}

function isRetryableInboundFailure(reason: string): boolean {
  if (reason.includes('"message_id_conflict"') || reason.includes("message_id_conflict")) {
    return false
  }
  const status = /^inbound HTTP (\d{3})\b/.exec(reason)?.[1]
  if (status === undefined) return true
  const code = Number(status)
  if (code === 408 || code === 429) return true
  return code < 400 || code >= 500
}

function msgsFromResponse(response: Record<string, unknown>): unknown[] {
  const msgs = response["msgs"]
  return Array.isArray(msgs) ? msgs : []
}

export async function runIlinkPollCycle(
  deps: IlinkCycleDeps,
  state: IlinkPollState,
): Promise<IlinkCycleStats> {
  const polled = await deps.getUpdates(state.syncBuf)
  if (!polled.ok) {
    await deps.sleep(deps.emptyPollDelayMs)
    return { processed: 0, sent: 0, skipped: 0, expired: false, empty: true }
  }
  const response = polled.value
  const previousBuf = state.syncBuf
  const previousSeenIds = new Set(state.seenIds)
  const nextBuf = response["get_updates_buf"]
  // 先记录本轮游标，但只有整批消息处理结束后才持久化。进程在处理中退出时
  // 保留旧游标，上游会重投；API 层的持久化幂等负责避免重复执行副作用。
  if (typeof nextBuf === "string" && nextBuf.length > 0) {
    state.syncBuf = nextBuf
  }
  if (isSessionExpired(response)) {
    await deps.sleep(deps.sessionExpiredSleepMs)
    return { processed: 0, sent: 0, skipped: 0, expired: true, empty: true }
  }
  if (!isIlinkOk(response)) {
    await deps.sleep(deps.emptyPollDelayMs)
    return { processed: 0, sent: 0, skipped: 0, expired: false, empty: true }
  }

  const msgs = msgsFromResponse(response)
  if (msgs.length === 0) {
    if (typeof nextBuf === "string" && nextBuf.length > 0) {
      deps.persistSyncBuf?.(nextBuf)
    }
    await deps.sleep(deps.emptyPollDelayMs)
    return { processed: 0, sent: 0, skipped: 0, expired: false, empty: true }
  }
  deps.log?.(`[ilink-poller] recv ${msgs.length} message(s)`)

  const dmPolicy = deps.dmPolicy ?? "allowlist"
  const allowedUserIds = deps.allowedUserIds ?? []
  const dropGroups = deps.dropGroups ?? true

  let processed = 0
  let sent = 0
  let skipped = 0
  for (const msg of msgs) {
    if (dropGroups && isIlinkGroupMessage(msg)) {
      skipped += 1
      continue
    }
    const inbound = inboundFromIlinkMsg(msg)
    if (!inbound) {
      deps.log?.("[ilink-poller] skip: message has no text/media content")
      skipped += 1
      continue
    }
    if (deps.accountId && inbound.fromUserId === deps.accountId) {
      skipped += 1
      continue
    }
    if (!isDmAllowed(inbound.fromUserId, dmPolicy, allowedUserIds)) {
      deps.log?.(`[ilink-poller] skip: sender not allowed (policy=${dmPolicy})`)
      skipped += 1
      continue
    }
    const ordering = checkInboundOrder({
      channelId: "wechat",
      conversationId: inbound.fromUserId,
      ...(inbound.occurredAtMs === undefined ? {} : { occurredAtMs: inbound.occurredAtMs }),
    })
    if (!ordering.ok) {
      deps.log?.(`[ilink-poller] skip: out-of-order (${ordering.reason})`)
      skipped += 1
      continue
    }
    const dedupKey = inbound.messageId || `${inbound.fromUserId}:${inbound.content}`
    if (state.seenIds.has(dedupKey)) {
      skipped += 1
      continue
    }
    state.seenIds.add(dedupKey)
    if (state.seenIds.size > 2000) {
      const first = state.seenIds.values().next().value
      if (typeof first === "string") {
        state.seenIds.delete(first)
      }
    }
    processed += 1
    const enriched = deps.enrichInbound
      ? await deps.enrichInbound(msg, inbound.content)
      : inbound.content
    const content = typeof enriched === "string" ? enriched : enriched.text
    const attachments = typeof enriched === "string" ? undefined : enriched.attachments
    const reply = await deps.postInbound({
      fromUserId: inbound.fromUserId,
      content,
      messageId: inbound.messageId,
      ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
    })
    if (!reply.ok) {
      deps.log?.(`[ilink-poller] inbound failed: ${reply.reason}`)
      if (isRetryableInboundFailure(reply.reason)) {
        state.syncBuf = previousBuf
        state.seenIds.clear()
        for (const id of previousSeenIds) state.seenIds.add(id)
        await deps.sleep(deps.emptyPollDelayMs)
        return { processed, sent, skipped, expired: false, empty: false, retryPending: true }
      }
      continue
    }
    // Stable across in-process retries and cursor rollback/redelivery. iLink
    // may use client_id for transport-level dedupe; this is not a claim of
    // exactly-once delivery if the provider does not honor it.
    const replyClientId = `v5r-${createHash("sha256")
      .update(`${deps.accountId}:${inbound.messageId}`)
      .digest("hex")
      .slice(0, 32)}`
    let sentResult = await deps.sendMessage({
      to: inbound.fromUserId,
      text: reply.value,
      clientId: replyClientId,
      ...(inbound.contextToken ? { contextToken: inbound.contextToken } : {}),
    })
    const retryDelays = [500, 1500]
    for (let attempt = 0; !sentResult.ok && attempt < retryDelays.length; attempt += 1) {
      deps.log?.(
        `[ilink-poller] send failed (attempt ${attempt + 1}/${retryDelays.length + 1}): ${sentResult.reason}`,
      )
      await deps.sleep(retryDelays[attempt] ?? 0)
      sentResult = await deps.sendMessage({
        to: inbound.fromUserId,
        text: reply.value,
        clientId: replyClientId,
        ...(inbound.contextToken ? { contextToken: inbound.contextToken } : {}),
      })
    }
    if (sentResult.ok) {
      sent += 1
    } else {
      deps.log?.(`[ilink-poller] send failed after retries: ${sentResult.reason}`)
      state.syncBuf = previousBuf
      state.seenIds.clear()
      for (const id of previousSeenIds) state.seenIds.add(id)
      return { processed, sent, skipped, expired: false, empty: false, retryPending: true }
    }
  }
  // All messages reached a terminal outcome. A retryable failure returns
  // above with the previous cursor so the same batch is redelivered.
  if (typeof nextBuf === "string" && nextBuf.length > 0) {
    deps.persistSyncBuf?.(nextBuf)
  }
  return { processed, sent, skipped, expired: false, empty: false }
}

async function postInboundHttp(
  inboundUrl: string,
  timeoutMs: number,
  input: {
    readonly fromUserId: string
    readonly content: string
    readonly messageId: string
    readonly attachments?: readonly IlinkInboundAttachment[]
  },
  fetchImpl: typeof fetch,
): Promise<ILinkResult<string>> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  // /v1/wechat/inbound is fail-closed on BUTLER_V5_INBOUND_SHARED_SECRET
  // (same-process caller, but the route still authenticates). Without this
  // header every inbound message dies with 401 before reaching the butler.
  const sharedSecret = (process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] ?? "").trim()
  try {
    const res = await fetchImpl(inboundUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(sharedSecret ? { "x-inbound-secret": sharedSecret } : {}),
      },
      body: JSON.stringify({
        apiVersion: "v1",
        fromUserId: input.fromUserId,
        content: input.content,
        messageId: input.messageId,
        ...(input.attachments === undefined || input.attachments.length === 0
          ? {}
          : { attachments: input.attachments }),
        projectId: resolveWechatInboundProjectId(input.fromUserId, undefined, process.env),
      }),
      signal: ctrl.signal,
    })
    const raw = await res.text()
    if (!res.ok) {
      return { ok: false, reason: `inbound HTTP ${res.status}: ${raw.slice(0, 200)}` }
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: "inbound response is not a JSON object" }
      }
      const reply = (parsed as Record<string, unknown>)["reply"]
      if (typeof reply !== "string" || !reply) {
        return { ok: false, reason: "inbound response has no reply" }
      }
      return { ok: true, value: reply }
    } catch {
      return { ok: false, reason: "inbound returned non-JSON" }
    }
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 微信媒体只有 kind，没有可靠 mime；按 kind + 扩展名给出足够解析用的值。 */
function mimeForIlinkMedia(kind: "image" | "voice" | "video" | "file", filename: string): string {
  const ext = extname(filename).toLowerCase()
  if (kind === "image") {
    if (ext === ".png") return "image/png"
    if (ext === ".webp") return "image/webp"
    if (ext === ".gif") return "image/gif"
    return "image/jpeg"
  }
  if (kind === "voice") return "audio/ogg"
  if (kind === "video") return ext === ".mov" ? "video/quicktime" : "video/mp4"
  if (ext === ".pdf") return "application/pdf"
  if (ext === ".docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  }
  if (ext === ".xlsx") return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  if (ext === ".pptx") {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  }
  if (ext === ".md" || ext === ".markdown") return "text/markdown"
  if (ext === ".csv") return "text/csv"
  if (ext === ".json") return "application/json"
  if (ext === ".txt") return "text/plain"
  return "application/octet-stream"
}

function startIlinkPoller(
  config: IlinkPollerConfig,
  opts: {
    readonly fetch?: typeof fetch
    readonly logger?: IlinkPollerLogger
    readonly sleep?: (ms: number) => Promise<void>
    readonly attachmentService?: AttachmentService
  } = {},
): IlinkPollerHandle {
  const logger = opts.logger ?? defaultLogger
  const fetchImpl = opts.fetch ?? fetch
  // D73 SEC-002: wrap postInboundHttp's fetch with a DNS-recheck guard.
  // Each inbound POST re-resolves V5_INBOUND_URL and re-validates every
  // returned address against isBlockedInboundHost. The parse-time guard
  // runs once at startup; an attacker rebinding the DNS record between
  // cycles would otherwise bypass it.
  // Operator can opt out via BUTLER_V5_INBOUND_ALLOW_PRIVATE_HOSTS=1
  // (matches parse-time env knob).
  const inboundFetch = envAllowsPrivateInboundHosts(process.env)
    ? fetchImpl
    : makeGuardedFetch(fetchImpl, config.inboundUrl, isBlockedInboundHost)
  const sleep = opts.sleep ?? delay
  const client: ILinkClientConfig = {
    baseUrl: config.baseUrl,
    token: config.token,
    fetch: fetchImpl,
    longPollTimeoutMs: config.longPollTimeoutMs,
  }
  const state: IlinkPollState = {
    syncBuf: loadSyncBuf(config.syncBufPath),
    seenIds: new Set(),
  }
  let stopped = false

  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await runIlinkPollCycle(
        {
          getUpdates: (syncBuf) => ilinkGetUpdates(client, syncBuf),
          postInbound: (input) =>
            postInboundHttp(config.inboundUrl, config.inboundTimeoutMs, input, inboundFetch),
          sendMessage: (input) => ilinkSendMessage(client, input),
          accountId: config.accountId,
          emptyPollDelayMs: config.emptyPollDelayMs,
          sessionExpiredSleepMs: config.sessionExpiredSleepMs,
          sleep,
          dmPolicy: config.dmPolicy,
          allowedUserIds: config.allowedUserIds,
          dropGroups: config.dropGroups,
          persistSyncBuf: (syncBuf) => saveSyncBuf(config.syncBufPath, syncBuf),
          log: (msg) => logger.warn(msg),
          enrichInbound: async (msg, content) => {
            const rec =
              msg !== null && typeof msg === "object" && !Array.isArray(msg)
                ? (msg as Record<string, unknown>)
                : undefined
            // 图片附件随入站体一起上报，API 层可直通给支持视觉的管家模型；
            // 其他媒体仍只注入文本摘要。
            const attachments: IlinkInboundAttachment[] = []
            const text = await enrichIlinkInboundContent(rec?.["item_list"], content, {
              cacheDir: config.mediaCacheDir,
              cdnBaseUrl: config.cdnBaseUrl,
              fetch: fetchImpl,
              maxBytes: config.mediaMaxBytes,
              transcribeVoice: makeTranscribeVoiceWithFallback(process.env, fetchImpl),
              onMediaSaved: async ({ path, kind, bytes, fileName }) => {
                const service = opts.attachmentService
                if (!service) return undefined
                const name = fileName ?? basename(path)
                const mimeType = mimeForIlinkMedia(kind, name)
                const saved = await service.ingest({
                  subject: "owner",
                  filename: name,
                  mimeType,
                  bytes,
                  provenance: { channel: "wechat", note: path },
                  allowUnknown: true,
                })
                if (!saved.ok) {
                  logger.warn(`[ilink-poller] attachment ingest failed: ${saved.reason}`)
                  return undefined
                }
                // 媒体已落入 artifacts/upload，删除临时缓存，避免双份长期占用。
                await unlink(path).catch(() => undefined)
                if (kind === "image") {
                  attachments.push({ id: saved.record.id, mimeType, name })
                }
                const inlineChars = resolveAttachmentLimits(process.env).inlineChars
                const text = formatAttachmentInline(saved.record, inlineChars)
                return text ? { text } : undefined
              },
            })
            return { text, ...(attachments.length === 0 ? {} : { attachments }) }
          },
        },
        state,
      )
    } catch (err: unknown) {
      logger.error("[ilink-poller] cycle failed:", err)
      await sleep(config.emptyPollDelayMs)
    }
    if (!stopped) {
      void tick()
    }
  }

  logger.warn(
    `[ilink-poller] started baseUrl=${config.baseUrl} inbound=${config.inboundUrl} dmPolicy=${config.dmPolicy}`,
  )
  void ilinkNotify(client, "start").then((res) => {
    if (!res.ok || !isIlinkOk(res.value)) {
      logger.warn("[ilink-poller] notifyStart failed", res.ok ? res.value : res.reason)
    }
  })
  void tick()
  return {
    stop: () => {
      stopped = true
      void ilinkNotify(client, "stop")
    },
  }
}

export function startIlinkPollerIfEnabled(
  env: NodeJS.ProcessEnv,
  opts: {
    readonly fetch?: typeof fetch
    readonly logger?: IlinkPollerLogger
    readonly attachmentService?: AttachmentService
  } = {},
): IlinkPollerHandle | undefined {
  const parsed = parseIlinkPollerConfig(env)
  const logger = opts.logger ?? defaultLogger
  if (!parsed.ok) {
    if (isIlinkEnabled(env)) {
      throw new Error(`[ilink-poller] invalid WeChat configuration: ${parsed.reason}`)
    }
    logger.warn(`[ilink-poller] skipped: ${parsed.reason}`)
    return undefined
  }
  return startIlinkPoller(parsed.value, {
    logger,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.attachmentService ? { attachmentService: opts.attachmentService } : {}),
  })
}

import {
  buildGetUpdatesBody,
  buildIlinkHeaders,
  buildNotifyBody,
  buildQrRequestBody,
  buildSendMessageBody,
  EP_GET_BOT_QR,
  EP_GET_QR_STATUS,
  EP_GET_UPDATES,
  EP_NOTIFY_START,
  EP_NOTIFY_STOP,
  EP_SEND_MESSAGE,
  ILINK_APP_CLIENT_VERSION,
  ILINK_APP_ID,
  type ILinkResult,
} from "./ilink-protocol.js"
import { Secret } from "./secret.js"

export {
  buildGetUpdatesBody,
  buildGetUploadUrlBody,
  buildIlinkHeaders,
  buildNotifyBody,
  buildQrRequestBody,
  buildSendMediaMessageBody,
  buildSendMessageBody,
  cdnUploadUrl,
  CHANNEL_VERSION,
  classifyOutboundMedia,
  DEFAULT_ILINK_BASE_URL,
  EP_GET_BOT_QR,
  EP_GET_QR_STATUS,
  EP_GET_UPDATES,
  EP_GET_UPLOAD_URL,
  EP_NOTIFY_START,
  EP_NOTIFY_STOP,
  EP_SEND_MESSAGE,
  extractIlinkContent,
  extractIlinkMediaPlaceholder,
  extractIlinkText,
  extractIlinkVoiceText,
  ILINK_APP_CLIENT_VERSION,
  ILINK_APP_ID,
  inboundFromIlinkMsg,
  isIlinkGroupMessage,
  isIlinkOk,
  isSessionExpired,
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_TEXT,
  ITEM_VIDEO,
  ITEM_VOICE,
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_IMAGE,
  MSG_STATE_FINISH,
  MSG_TYPE_BOT,
  SESSION_EXPIRED_ERRCODE,
} from "./ilink-protocol.js"
export type { ILinkResult, IlinkInbound } from "./ilink-protocol.js"
export {
  DEFAULT_WECHAT_CDN_BASE_URL,
  describeSavedMedia,
  downloadAndCacheIlinkMedia,
  enrichIlinkInboundContent,
  extractIlinkMediaRef,
  WECHAT_OUTBOUND_NETWORK_HOST_SET,
} from "./ilink-media.js"
export type { IlinkMediaDownloadConfig, IlinkMediaKind, IlinkMediaRef } from "./ilink-media.js"
export {
  makeTranscribeVoice,
  makeTranscribeVoiceWithFallback,
  transcribeDashscopeFile,
  DASHSCOPE_ASR_URL,
} from "./ilink-asr.js"

export type ILinkClientConfig = {
  readonly baseUrl: string
  readonly token: string
  readonly fetch?: typeof fetch
  readonly longPollTimeoutMs?: number
}

function joinUrl(baseUrl: string, endpoint: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${endpoint}`
}

async function readJson(res: Response): Promise<ILinkResult<Record<string, unknown>>> {
  const raw = await res.text()
  if (!res.ok) {
    return { ok: false, reason: `HTTP ${res.status}: ${raw.slice(0, 200)}` }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "iLink response is not a JSON object" }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, reason: `iLink returned non-JSON: ${raw.slice(0, 200)}` }
  }
}

export async function ilinkPost(
  config: ILinkClientConfig,
  endpoint: string,
  body: string,
  timeoutMs: number,
): Promise<ILinkResult<Record<string, unknown>>> {
  const fetchImpl = config.fetch ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(joinUrl(config.baseUrl, endpoint), {
      method: "POST",
      headers: buildIlinkHeaders(config.token),
      body,
      signal: ctrl.signal,
    })
    return await readJson(res)
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : ""
    if (name === "AbortError" || name === "TimeoutError") {
      return { ok: false, reason: "timeout" }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

export async function ilinkGetUpdates(
  config: ILinkClientConfig,
  syncBuf: string,
): Promise<ILinkResult<Record<string, unknown>>> {
  const timeoutMs = config.longPollTimeoutMs ?? 35_000
  const result = await ilinkPost(config, EP_GET_UPDATES, buildGetUpdatesBody(syncBuf), timeoutMs)
  if (!result.ok && result.reason === "timeout") {
    return { ok: true, value: { ret: 0, msgs: [], get_updates_buf: syncBuf } }
  }
  return result
}

export async function ilinkSendMessage(
  config: ILinkClientConfig,
  input: {
    readonly to: string
    readonly text: string
    readonly contextToken?: string
    readonly clientId?: string
  },
): Promise<ILinkResult<Record<string, unknown>>> {
  const text = input.text.trim()
  if (!text) {
    return { ok: false, reason: "send text must not be empty" }
  }
  return ilinkPost(
    config,
    EP_SEND_MESSAGE,
    buildSendMessageBody({
      to: input.to,
      text,
      clientId: input.clientId ?? `v5-${Date.now()}`,
      ...(input.contextToken ? { contextToken: input.contextToken } : {}),
    }),
    15_000,
  )
}

function buildIlinkGetHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  }
}

export async function ilinkGet(
  config: Pick<ILinkClientConfig, "baseUrl" | "fetch">,
  endpoint: string,
  timeoutMs: number,
): Promise<ILinkResult<Record<string, unknown>>> {
  const fetchImpl = config.fetch ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(joinUrl(config.baseUrl, endpoint), {
      method: "GET",
      headers: buildIlinkGetHeaders(),
      signal: ctrl.signal,
    })
    return await readJson(res)
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : ""
    if (name === "AbortError" || name === "TimeoutError") {
      return { ok: false, reason: "timeout" }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

export async function ilinkGetBotQr(
  config: Pick<ILinkClientConfig, "baseUrl" | "fetch">,
  botType = "3",
  localTokens: readonly string[] = [],
): Promise<ILinkResult<Record<string, unknown>>> {
  // Official clients POST here and send recently used tokens so the existing
  // bot is rebound instead of a new bot being created.
  return ilinkPost(
    { baseUrl: config.baseUrl, token: "", ...(config.fetch ? { fetch: config.fetch } : {}) },
    `${EP_GET_BOT_QR}?bot_type=${encodeURIComponent(botType)}`,
    buildQrRequestBody(localTokens),
    35_000,
  )
}

/** Tells the backend this bot session is online/offline. */
export async function ilinkNotify(
  config: ILinkClientConfig,
  kind: "start" | "stop",
): Promise<ILinkResult<Record<string, unknown>>> {
  return ilinkPost(
    config,
    kind === "start" ? EP_NOTIFY_START : EP_NOTIFY_STOP,
    buildNotifyBody(),
    10_000,
  )
}

export async function ilinkGetQrStatus(
  config: Pick<ILinkClientConfig, "baseUrl" | "fetch">,
  qrcode: string,
): Promise<ILinkResult<Record<string, unknown>>> {
  return ilinkGet(config, `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}`, 35_000)
}

export type QrStatusAction =
  | { readonly kind: "wait" }
  | { readonly kind: "scaned" }
  | { readonly kind: "expired" }
  | { readonly kind: "binded" }
  | { readonly kind: "redirect"; readonly host: string }
  | {
      readonly kind: "confirmed"
      readonly accountId: string
      readonly token: Secret<string>
      readonly baseUrl: string
      readonly userId: string
    }

export function interpretQrStatus(response: Record<string, unknown>): QrStatusAction {
  const status = String(response["status"] ?? "wait")
  if (status === "scaned_but_redirect") {
    return { kind: "redirect", host: String(response["redirect_host"] ?? "") }
  }
  if (status === "expired") return { kind: "expired" }
  // 已绑定过的微信扫码只会被引导到对话页，不会返回 bot_token；
  // 之前落到 wait 分支会让安装向导一直挂着，这里显式识别。
  if (status === "binded_redirect") return { kind: "binded" }
  if (status === "scaned") return { kind: "scaned" }
  if (status === "confirmed") {
    return {
      kind: "confirmed",
      accountId: String(response["ilink_bot_id"] ?? ""),
      // D72 T3 (audit #18 SEC-002): wrap bot_token in Secret<string> so
      // accidental console.log / JSON.stringify leaks the wrapper shape,
      // not the cleartext value. Only the legitimate env-file writer
      // (cli/src/wechat-login.ts) calls .unwrap().
      token: Secret.create(String(response["bot_token"] ?? "")),
      baseUrl: String(response["baseurl"] ?? ""),
      userId: String(response["ilink_user_id"] ?? ""),
    }
  }
  return { kind: "wait" }
}

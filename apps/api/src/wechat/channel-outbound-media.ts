import { readFile, access } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { envTruthy } from "../bootstrap/env-util.js"
import { basename, isAbsolute, resolve } from "node:path"
// D59 T4 (audit #2 F-04): ChannelOutboundResult was defined identically
// in both channel-outbound.ts and channel-outbound-media.ts. Import the
// canonical definition from channel-outbound.ts (the broader file) to
// remove the duplicate.
import type { ChannelOutboundResult } from "./channel-outbound.js"
import { DEFAULT_MEDIA_TIMEOUT_MS } from "@butler/adapters"
import {
  CHANNEL_PROTOCOL_VERSION,
  type ChannelOutboundMessage,
} from "@butler/ports/core/channel-message.js"

export type { ChannelOutboundResult }

const MEDIA_TAG_RE = /\[\[media:([^\]]+)\]\]/g
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"])

export interface ChannelOutboundAttachment {
  readonly path: string
  readonly kind: "image" | "file"
  readonly name: string
}

export interface ParsedChannelOutbound {
  readonly text: string
  readonly attachments: readonly ChannelOutboundAttachment[]
}

export function channelOutboundMediaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_CHANNEL_OUTBOUND_MEDIA"])
}

function mediaKindForPath(filePath: string): "image" | "file" {
  const lower = filePath.toLowerCase()
  for (const ext of IMAGE_EXT) {
    if (lower.endsWith(ext)) return "image"
  }
  return "file"
}

export function parseChannelOutboundMedia(reply: string): ParsedChannelOutbound {
  const attachments: ChannelOutboundAttachment[] = []
  const seen = new Set<string>()
  for (const match of reply.matchAll(MEDIA_TAG_RE)) {
    const rawPath = match[1]?.trim()
    if (!rawPath || seen.has(rawPath)) continue
    seen.add(rawPath)
    attachments.push({
      path: rawPath,
      kind: mediaKindForPath(rawPath),
      name: basename(rawPath),
    })
  }
  const text = reply
    .replace(MEDIA_TAG_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { text, attachments }
}

/**
 * 回复字符串 → 渠道层出站协议（v1）。
 *
 * 模型仍然只写 `[[media:path]]`，这里把它翻译成 `reply-media`；纯文本回复是
 * 一条 `reply-text`；两者都没有时显式给出 `noop`，让调用方跳过发送而不是
 * 伪造空消息。顺序固定为「先文本、后媒体」，保证用户先看到说明再看附件。
 */
export function toChannelOutboundMessages(
  parsed: ParsedChannelOutbound,
): readonly ChannelOutboundMessage[] {
  const text = parsed.text.trim()
  const media: ChannelOutboundMessage[] = parsed.attachments.map((attachment) => ({
    protocol: CHANNEL_PROTOCOL_VERSION,
    kind: "reply-media",
    text: "",
    media: { kind: attachment.kind, path: attachment.path, name: attachment.name },
  }))
  if (text.length === 0 && media.length === 0) {
    return [{ protocol: CHANNEL_PROTOCOL_VERSION, kind: "noop", reason: "empty reply" }]
  }
  return text.length === 0
    ? media
    : [{ protocol: CHANNEL_PROTOCOL_VERSION, kind: "reply-text", text }, ...media]
}

function allowedOutboundMediaRoots(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const roots = [resolve(process.cwd()), resolve(process.cwd(), ".butler-v5")]
  const workspace = (env["BUTLER_V5_WORKSPACE"] ?? "").trim()
  if (workspace) roots.push(resolve(workspace))
  const telegramDir = (env["BUTLER_V5_TELEGRAM_MEDIA_DIR"] ?? "").trim()
  if (telegramDir) roots.push(resolve(telegramDir))
  return roots
}

export function isAllowedOutboundMediaPath(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const resolved = resolve(isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath))
  return allowedOutboundMediaRoots(env).some(
    (root) => resolved === root || resolved.startsWith(`${root}/`),
  )
}

/**
 * D71 T2 (audit #12 CQ-011 + SEC-019): the allowed-roots check above
 * operates on the literal path string, which a symlink inside an
 * allowed root could redirect outside the root (e.g. `.foo
 * → /etc/passwd`). Resolve any symlink chain before the check so
 * redirected reads are caught at the allowlist stage, not at the
 * readFile stage where the damage is already done. Falls back to
 * the literal resolved path if the file doesn't exist (realpathSync
 * throws ENOENT); the readFile attempt below will fail closed with
 * a clear error message.
 */
function resolveRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolve(isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath))
  }
}

/** D71 T2: symlink-aware variant of isAllowedOutboundMediaPath.
 *  Returns false if the literal path resolves to something outside
 *  the allowed roots via a symlink chain. */
export function isAllowedOutboundMediaPathReal(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const real = resolveRealpath(filePath)
  return allowedOutboundMediaRoots(env).some((root) => {
    try {
      const realRoot = realpathSync(root)
      return real === realRoot || real.startsWith(`${realRoot}/`)
    } catch {
      return real === root || real.startsWith(`${root}/`)
    }
  })
}

export async function resolveOutboundAttachment(
  attachment: ChannelOutboundAttachment,
  env: NodeJS.ProcessEnv = process.env,
): Promise<
  | { readonly ok: true; readonly path: string; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: string }
> {
  // D71 T2 (CQ-011 + SEC-019): use the symlink-aware variant instead
  // of the literal-path check. A symlink under . that points
  // outside the root now fails the allowlist instead of being served.
  if (!isAllowedOutboundMediaPathReal(attachment.path, env)) {
    return { ok: false, reason: `media path not allowed: ${attachment.path}` }
  }
  const resolved = resolveRealpath(attachment.path)
  try {
    await access(resolved)
    const bytes = await readFile(resolved)
    return { ok: true, path: resolved, bytes }
  } catch {
    return { ok: false, reason: `media file missing: ${attachment.path}` }
  }
}

export async function sendTelegramOutboundMedia(config: {
  readonly token: string
  readonly chatId: string
  readonly attachment: ChannelOutboundAttachment
  readonly bytes: Buffer
  readonly caption?: string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}): Promise<ChannelOutboundResult> {
  const fetchFn = config.fetch ?? fetch
  const token = config.token.trim()
  const method = config.attachment.kind === "image" ? "sendPhoto" : "sendDocument"
  const field = config.attachment.kind === "image" ? "photo" : "document"
  const url = `https://api.telegram.org/bot${token}/${method}`
  const form = new FormData()
  form.append("chat_id", config.chatId)
  form.append(field, new Blob([new Uint8Array(config.bytes)]), config.attachment.name)
  if (config.caption?.trim()) form.append("caption", config.caption.trim().slice(0, 1024))

  const controller = new AbortController()
  const timeoutMs = config.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, { method: "POST", body: form, signal: controller.signal })
    const parsed = JSON.parse(await res.text()) as {
      readonly ok?: boolean
      readonly description?: string
    }
    if (!res.ok || !parsed.ok) {
      return { ok: false, reason: parsed.description ?? `telegram ${method} HTTP ${res.status}` }
    }
    return { ok: true }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, reason: `telegram ${method} timeout after ${timeoutMs}ms` }
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

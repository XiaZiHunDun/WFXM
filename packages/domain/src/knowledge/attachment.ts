/**
 * 附件域：纯类型与限制，不做 IO。
 *
 * 一期只做「存储 + 文本类解析」；图片只存元数据，不做 OCR / 视觉理解。
 */

export type AttachmentKind = "image" | "document" | "audio" | "video" | "other"

export type AttachmentParseStatus = "parsed" | "metadata_only" | "unsupported" | "failed"

export interface AttachmentProvenance {
  readonly conversationId?: string
  readonly messageId?: string
  readonly channel?: string
  readonly sourceUrl?: string
  readonly note?: string
  /** 统一产物库中的对应记录；新附件写入时带上，读取/删除据此走 artifacts。 */
  readonly artifactId?: string
}

export interface AttachmentRecord {
  readonly id: string
  readonly subject: string
  readonly filename: string
  readonly mimeType: string
  readonly byteSize: number
  readonly kind: AttachmentKind
  /** 相对 attachments root 的路径：`<id>/<filename>`。 */
  readonly storagePath: string
  readonly extractedText: string
  readonly parseStatus: AttachmentParseStatus
  readonly parseError: string | null
  readonly provenance: AttachmentProvenance
  readonly createdAt: number
  readonly updatedAt: number
}

export interface AttachmentLimits {
  readonly maxBytes: number
  readonly maxChars: number
  readonly inlineChars: number
}

export const DEFAULT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
export const DEFAULT_ATTACHMENT_MAX_CHARS = 200_000
export const DEFAULT_ATTACHMENT_INLINE_CHARS = 2_000

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

const DOCUMENT_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
  "application/json",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
])

/** 明确拒绝的可执行/脚本类型（owner 上传与频道入站都不入库）。 */
const BLOCKED_MIMES = new Set([
  "application/x-msdownload",
  "application/x-sh",
  "text/x-shellscript",
  "application/x-executable",
  "application/vnd.microsoft.portable-executable",
])

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"])
const DOCUMENT_EXTS = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "json",
  "html",
  "htm",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
])

function extensionOf(filename: string): string {
  const base = filename.trim().toLowerCase()
  const dot = base.lastIndexOf(".")
  return dot === -1 ? "" : base.slice(dot + 1)
}

function normalizeMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? ""
}

export function resolveAttachmentKind(mimeType: string, filename: string): AttachmentKind {
  const mime = normalizeMime(mimeType)
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime.startsWith("text/") || DOCUMENT_MIMES.has(mime)) return "document"

  const ext = extensionOf(filename)
  if (IMAGE_EXTS.has(ext)) return "image"
  if (DOCUMENT_EXTS.has(ext)) return "document"
  return "other"
}

export function isBlockedAttachmentMime(mimeType: string): boolean {
  return BLOCKED_MIMES.has(normalizeMime(mimeType))
}

/**
 * owner 上传只接受图片与文本类文档；频道入站额外允许音视频（`allowMedia`）。
 */
export function isAllowedAttachmentMime(
  mimeType: string,
  options: { readonly allowMedia?: boolean } = {},
): boolean {
  const mime = normalizeMime(mimeType)
  if (!mime) return false
  if (BLOCKED_MIMES.has(mime)) return false
  if (IMAGE_MIMES.has(mime) || DOCUMENT_MIMES.has(mime)) return true
  if (options.allowMedia === true && (mime.startsWith("audio/") || mime.startsWith("video/"))) {
    return true
  }
  return false
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function resolveAttachmentLimits(
  env: Readonly<Record<string, string | undefined>> = {},
): AttachmentLimits {
  return {
    maxBytes: positiveInt(env["BUTLER_V5_ATTACHMENT_MAX_BYTES"], DEFAULT_ATTACHMENT_MAX_BYTES),
    maxChars: positiveInt(env["BUTLER_V5_ATTACHMENT_MAX_CHARS"], DEFAULT_ATTACHMENT_MAX_CHARS),
    inlineChars: positiveInt(
      env["BUTLER_V5_ATTACHMENT_INLINE_CHARS"],
      DEFAULT_ATTACHMENT_INLINE_CHARS,
    ),
  }
}

/** 去路径、去控制字符、长度上限 120；空结果回退为 `attachment`。 */
export function sanitizeAttachmentFilename(raw: string): string {
  const base = raw.trim().split(/[\\/]/).pop() ?? ""
  const cleaned = base
    // eslint-disable-next-line no-control-regex -- 文件名里的控制字符必须剔除
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120)
  return cleaned || "attachment"
}

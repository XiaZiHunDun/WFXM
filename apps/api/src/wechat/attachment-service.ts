/**
 * 附件服务：本地文件存储 + DB 元数据 + 文本解析。
 *
 * 文件落盘失败或 DB 写入失败都会回滚，避免「有记录没文件」或「有文件没记录」。
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { parseAttachment, type ParseAttachmentResult } from "@butler/adapters"
import {
  isAllowedAttachmentMime,
  isBlockedAttachmentMime,
  resolveAttachmentKind,
  resolveAttachmentLimits,
  sanitizeAttachmentFilename,
  type AttachmentProvenance,
  type AttachmentRecord,
} from "@butler/domain"
import type { AttachmentStore } from "@butler/persistence"
import type { ArtifactService } from "../artifacts/artifact-service.js"

export interface AttachmentIngestInput {
  readonly subject: string
  readonly filename: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly provenance?: AttachmentProvenance
  /** 频道入站允许音视频与未知 mime；owner 上传默认不允许。 */
  readonly allowUnknown?: boolean
}

export interface AttachmentService {
  readonly ingest: (
    input: AttachmentIngestInput,
  ) => Promise<
    | { readonly ok: true; readonly record: AttachmentRecord }
    | { readonly ok: false; readonly reason: string }
  >
  readonly list: (input: {
    readonly subject: string
    readonly limit?: number
    readonly offset?: number
    /** 文件名关键词（大小写不敏感，LIKE 通配符按字面处理）。 */
    readonly query?: string
  }) => Promise<readonly AttachmentRecord[]>
  readonly get: (attachmentId: string) => Promise<AttachmentRecord | null>
  readonly read: (
    attachmentId: string,
  ) => Promise<{ readonly record: AttachmentRecord; readonly bytes: Buffer } | null>
  readonly delete: (attachmentId: string) => Promise<boolean>
}

export interface AttachmentServiceOptions {
  readonly store: AttachmentStore
  readonly rootDir: string
  readonly env?: NodeJS.ProcessEnv
  readonly logger?: { warn(message: string, extra?: unknown): void }
  /** 提供时附件文件统一落到 artifacts/upload，附件表只保留业务元数据。 */
  readonly artifactService?: ArtifactService
  /**
   * 可选 OCR：图片附件解析后调用；失败不阻塞入库，状态记为 failed。
   * 扫描 PDF 需要页面渲染，本服务不内置，仍保持 unsupported。
   */
  readonly ocr?: (input: {
    readonly bytes: Uint8Array
    readonly mimeType: string
  }) => Promise<string>
}

async function parseWithOcr(
  options: AttachmentServiceOptions,
  mimeType: string,
  bytes: Uint8Array,
  maxChars: number,
  base: ParseAttachmentResult,
): Promise<ParseAttachmentResult> {
  if (options.ocr === undefined) return base
  if (resolveAttachmentKind(mimeType, "") !== "image") return base
  try {
    const text = (await options.ocr({ bytes, mimeType })).trim()
    if (text === "") return base
    return { ok: true, text: text.slice(0, maxChars), status: "parsed" }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, status: "failed", reason: `OCR 失败：${reason}` }
  }
}

export function resolveAttachmentRootDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env["BUTLER_V5_ATTACHMENTS_DIR"] ?? "").trim()
  return raw ? resolve(raw) : resolve(process.cwd(), ".butler", "attachments")
}

function safeJoin(root: string, relativePath: string): string | null {
  const abs = resolve(root, relativePath)
  return abs === root || abs.startsWith(`${root}${sep}`) ? abs : null
}

export function createAttachmentService(options: AttachmentServiceOptions): AttachmentService {
  const { store } = options
  const rootDir = resolve(options.rootDir)
  const limits = resolveAttachmentLimits(options.env ?? process.env)

  return {
    async ingest(input) {
      const subject = input.subject.trim()
      if (!subject) return { ok: false, reason: "subject is required" }
      const filename = sanitizeAttachmentFilename(input.filename)
      const mimeType = (input.mimeType.split(";")[0] ?? "").trim().toLowerCase()
      if (!mimeType) return { ok: false, reason: "mimeType is required" }
      if (isBlockedAttachmentMime(mimeType)) {
        return { ok: false, reason: "不支持的文件类型" }
      }
      if (
        !isAllowedAttachmentMime(mimeType, { allowMedia: true }) &&
        !(input.allowUnknown === true && !isBlockedAttachmentMime(mimeType))
      ) {
        return { ok: false, reason: `不支持的附件类型：${mimeType}` }
      }
      const byteSize = input.bytes.byteLength
      if (byteSize > limits.maxBytes) {
        return { ok: false, reason: `附件超过大小上限（${limits.maxBytes} 字节）` }
      }

      const id = crypto.randomUUID()
      const baseParsed = await parseAttachment({
        filename,
        mimeType,
        bytes: input.bytes,
        maxChars: limits.maxChars,
      })
      const parsed = await parseWithOcr(options, mimeType, input.bytes, limits.maxChars, baseParsed)
      const nowMs = Date.now()

      // 统一产物库模式：文件写入 artifacts/upload，附件表只存业务视图。
      if (options.artifactService) {
        const saved = await options.artifactService.save({
          source: "upload",
          subject,
          filename,
          mimeType,
          bytes: input.bytes,
          metadata: { kind: "attachment" },
        })
        if (!saved.ok) return { ok: false, reason: saved.reason }
        const record: AttachmentRecord = {
          id,
          subject,
          filename,
          mimeType,
          byteSize,
          kind: resolveAttachmentKind(mimeType, filename),
          storagePath: saved.record.storagePath,
          extractedText: parsed.ok ? parsed.text : "",
          parseStatus: parsed.status,
          parseError: parsed.ok ? null : parsed.reason,
          provenance: { ...(input.provenance ?? {}), artifactId: saved.record.id },
          createdAt: nowMs,
          updatedAt: nowMs,
        }
        try {
          await store.create(record)
        } catch (error) {
          await options.artifactService.delete(saved.record.id).catch(() => undefined)
          return {
            ok: false,
            reason: `附件入库失败：${error instanceof Error ? error.message : String(error)}`,
          }
        }
        return { ok: true, record }
      }

      const storagePath = `${id}/${filename}`
      const dir = safeJoin(rootDir, id)
      const abs = safeJoin(rootDir, storagePath)
      if (dir === null || abs === null) return { ok: false, reason: "非法的附件存储路径" }

      await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        await writeFile(abs, input.bytes, { mode: 0o600 })
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        return {
          ok: false,
          reason: `附件写入失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }

      const record: AttachmentRecord = {
        id,
        subject,
        filename,
        mimeType,
        byteSize,
        kind: resolveAttachmentKind(mimeType, filename),
        storagePath,
        extractedText: parsed.ok ? parsed.text : "",
        parseStatus: parsed.status,
        parseError: parsed.ok ? null : parsed.reason,
        provenance: input.provenance ?? {},
        createdAt: nowMs,
        updatedAt: nowMs,
      }

      try {
        await store.create(record)
      } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
        return {
          ok: false,
          reason: `附件入库失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      return { ok: true, record }
    },

    async list(input) {
      return await store.listBySubject(input)
    },

    async get(attachmentId) {
      return await store.get(attachmentId)
    },

    async read(attachmentId) {
      const record = await store.get(attachmentId)
      if (!record) return null
      const artifactId = record.provenance.artifactId
      if (artifactId !== undefined && options.artifactService) {
        const loaded = await options.artifactService.read(artifactId)
        return loaded === null ? null : { record, bytes: loaded.bytes }
      }
      const abs = safeJoin(rootDir, record.storagePath)
      if (abs === null) return null
      try {
        return { record, bytes: await readFile(abs) }
      } catch (error) {
        options.logger?.warn("[attachment] read failed", { attachmentId, error })
        return null
      }
    },

    async delete(attachmentId) {
      const record = await store.get(attachmentId)
      if (!record) return false
      const deleted = await store.delete(attachmentId)
      if (!deleted) return false
      const artifactId = record.provenance.artifactId
      if (artifactId !== undefined) {
        if (options.artifactService) await options.artifactService.delete(artifactId)
        return true
      }
      const dir = safeJoin(rootDir, record.storagePath.split("/")[0] ?? "")
      if (dir !== null) {
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
          options.logger?.warn("[attachment] file cleanup failed", { attachmentId, error })
        })
      }
      return true
    },
  }
}

const DEFAULT_MAX_INBOUND_IMAGES = 4
const DEFAULT_MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024
const DIRECT_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

/** 入站附件引用：只带 id 与提示信息，图片字节由服务端读取。 */
export interface InboundAttachmentRef {
  readonly id: string
  readonly mimeType?: string
  readonly name?: string
}

export interface InboundImageData {
  readonly mimeType: string
  readonly data: string
}

function resolveMaxInboundImageBytes(env: NodeJS.ProcessEnv): number {
  const raw = (env["BUTLER_V5_IMAGE_MAX_INPUT_BYTES"] ?? "").trim()
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_INBOUND_IMAGE_BYTES
}

/** 用文件头纠正扩展名推断的 mime，避免把 webp 当 jpeg 发给模型。 */
function detectImageMime(bytes: Buffer, fallback: string): string {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString("ascii") === "GIF") {
    return "image/gif"
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp"
  }
  return DIRECT_IMAGE_MIME.has(fallback) ? fallback : "image/jpeg"
}

/**
 * 把入站附件 id 读成可直通给模型的图片数据（base64）。
 *
 * 只处理图片附件；超过张数/大小、类型不支持或读取失败都会被跳过，
 * 调用方仍保留文本兜底（`[图片] ... attachmentId=`）。
 */
export async function loadInboundImageData(args: {
  readonly service: AttachmentService | null | undefined
  readonly attachments: readonly InboundAttachmentRef[] | undefined
  readonly env?: NodeJS.ProcessEnv
  readonly maxImages?: number
  readonly logger?: { warn(message: string, extra?: unknown): void }
}): Promise<readonly InboundImageData[]> {
  if (args.service === null || args.service === undefined) return []
  if (args.attachments === undefined || args.attachments.length === 0) return []
  const env = args.env ?? process.env
  const maxImages = args.maxImages ?? DEFAULT_MAX_INBOUND_IMAGES
  const maxBytes = resolveMaxInboundImageBytes(env)
  const seen = new Set<string>()
  const out: InboundImageData[] = []
  for (const attachment of args.attachments) {
    if (out.length >= maxImages) break
    const id = attachment.id.trim()
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    let loaded: Awaited<ReturnType<AttachmentService["read"]>>
    try {
      loaded = await args.service.read(id)
    } catch (error) {
      // 非 UUID / 存储层异常都只跳过这一张图，不能让整轮消息失败。
      args.logger?.warn("[inbound-image] attachment read failed", { attachmentId: id, error })
      continue
    }
    if (loaded === null) {
      args.logger?.warn("[inbound-image] attachment not found", { attachmentId: id })
      continue
    }
    if (loaded.record.kind !== "image") continue
    if (loaded.bytes.byteLength > maxBytes) {
      args.logger?.warn("[inbound-image] attachment exceeds size limit", {
        attachmentId: id,
        bytes: loaded.bytes.byteLength,
        maxBytes,
      })
      continue
    }
    const fallback = (loaded.record.mimeType.split(";")[0] ?? "").trim().toLowerCase()
    const mimeType = detectImageMime(loaded.bytes, fallback)
    if (!DIRECT_IMAGE_MIME.has(mimeType)) continue
    out.push({ mimeType, data: loaded.bytes.toString("base64") })
  }
  return out
}

/** 附件解析文本注入消息时的摘要。 */
export function formatAttachmentInline(record: AttachmentRecord, inlineChars: number): string {
  const mimeType = (record.mimeType.split(";")[0] ?? "").trim().toLowerCase()
  const text = record.extractedText.trim()
  if (text === "" && mimeType.startsWith("image/")) {
    return `[图片] ${record.filename} attachmentId=${record.id}`
  }
  if (!text || inlineChars <= 0) return ""
  const excerpt = text.length > inlineChars ? `${text.slice(0, inlineChars)}…` : text
  return `[附件] ${record.filename}\n${excerpt}`
}

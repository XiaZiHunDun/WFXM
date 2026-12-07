/**
 * 附件文本解析器。
 *
 * 依赖全部动态加载：未安装或加载失败时降级为 `unsupported`，不影响附件入库。
 * 一期不做 OCR / 视觉理解，图片只返回 `metadata_only`。
 */
import { isBlockedAttachmentMime, resolveAttachmentKind } from "@butler/domain"

export interface ParseAttachmentInput {
  readonly filename: string
  readonly mimeType: string
  readonly bytes: Uint8Array
  readonly maxChars: number
}

export type ParseAttachmentResult =
  | { readonly ok: true; readonly text: string; readonly status: "parsed" | "metadata_only" }
  | { readonly ok: false; readonly status: "unsupported" | "failed"; readonly reason: string }

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

function normalizeMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? ""
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissingDependency(error: unknown): boolean {
  const message = errorText(error)
  return (
    message.includes("Cannot find package") ||
    message.includes("Cannot find module") ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND")
  )
}

function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…[truncated]`
}

function decodeText(bytes: Uint8Array): ParseAttachmentResult {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes)
  if (text.includes("\u0000")) {
    return { ok: false, status: "failed", reason: "文件包含二进制内容" }
  }
  return { ok: true, text, status: "parsed" }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

async function parsePdf(bytes: Uint8Array): Promise<string> {
  const mod = (await import("pdf-parse")) as unknown as {
    default?: (input: Uint8Array) => Promise<{ text?: string }>
  }
  const parse = mod.default
  if (typeof parse !== "function") throw new Error("pdf-parse 导出不可用")
  const result = await parse(Buffer.from(bytes))
  return (result.text ?? "").trim()
}

async function parseDocx(bytes: Uint8Array): Promise<string> {
  const mammoth = (await import("mammoth")) as unknown as {
    extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>
  }
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) })
  return (result.value ?? "").trim()
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  if (typeof value === "object") {
    const record = value as { text?: unknown; result?: unknown; richText?: unknown }
    if (typeof record.text === "string") return record.text
    if (typeof record.result === "string" || typeof record.result === "number") {
      return String(record.result)
    }
    if (Array.isArray(record.richText)) {
      return record.richText
        .map((part) => (typeof part === "object" && part !== null ? cellText(part) : String(part)))
        .join("")
    }
  }
  return ""
}

async function parseXlsx(bytes: Uint8Array): Promise<string> {
  const ExcelJS = (await import("exceljs")) as unknown as {
    Workbook: new () => {
      xlsx: { load: (input: Buffer) => Promise<unknown> }
      worksheets: readonly {
        name: string
        eachRow: (
          options: { includeEmpty: boolean },
          cb: (row: { values: unknown[] }) => void,
        ) => void
      }[]
    }
  }
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(bytes))
  const lines: string[] = []
  for (const sheet of workbook.worksheets) {
    lines.push(`## ${sheet.name}`)
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : []
      const line = values.map(cellText).join("\t").trimEnd()
      if (line) lines.push(line)
    })
  }
  return lines.join("\n").trim()
}

async function parsePptx(bytes: Uint8Array): Promise<string> {
  const mod = (await import("jszip")) as unknown as {
    default: new () => {
      loadAsync: (input: Uint8Array) => Promise<{
        files: Record<string, { async: (type: "string") => Promise<string> }>
      }>
    }
  }
  const JSZip = mod.default
  const zip = await new JSZip().loadAsync(bytes)
  const slides = Object.keys(zip.files)
    .map((name) => {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name)
      return match === null ? null : { name, index: Number.parseInt(match[1] ?? "0", 10) }
    })
    .filter((entry): entry is { name: string; index: number } => entry !== null)
    .sort((a, b) => a.index - b.index)
  const pages: string[] = []
  for (const slide of slides) {
    const file = zip.files[slide.name]
    if (file === undefined) continue
    const xml = await file.async("string")
    const texts: string[] = []
    const pattern = /<a:t>([\s\S]*?)<\/a:t>/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(xml)) !== null) {
      texts.push(decodeXmlEntities(match[1] ?? ""))
    }
    if (texts.length > 0) pages.push(texts.join(" "))
  }
  return pages.join("\n---\n").trim()
}

async function parseDocument(
  filename: string,
  mimeType: string,
  bytes: Uint8Array,
): Promise<ParseAttachmentResult> {
  const mime = normalizeMime(mimeType)
  const lower = filename.toLowerCase()
  try {
    if (mime === "application/pdf" || lower.endsWith(".pdf")) {
      const text = await parsePdf(bytes)
      if (!text) {
        return { ok: false, status: "unsupported", reason: "PDF 无文本层（需要 OCR，未启用）" }
      }
      return { ok: true, text, status: "parsed" }
    }
    if (mime === DOCX_MIME || lower.endsWith(".docx")) {
      return { ok: true, text: await parseDocx(bytes), status: "parsed" }
    }
    if (mime === XLSX_MIME || lower.endsWith(".xlsx")) {
      return { ok: true, text: await parseXlsx(bytes), status: "parsed" }
    }
    if (mime === PPTX_MIME || lower.endsWith(".pptx")) {
      return { ok: true, text: await parsePptx(bytes), status: "parsed" }
    }
    return decodeText(bytes)
  } catch (error) {
    if (isMissingDependency(error)) {
      return { ok: false, status: "unsupported", reason: `解析依赖未安装：${errorText(error)}` }
    }
    return { ok: false, status: "failed", reason: errorText(error) }
  }
}

export async function parseAttachment(input: ParseAttachmentInput): Promise<ParseAttachmentResult> {
  const mime = normalizeMime(input.mimeType)
  if (isBlockedAttachmentMime(mime)) {
    return { ok: false, status: "unsupported", reason: "不支持的可执行文件类型" }
  }
  const kind = resolveAttachmentKind(input.mimeType, input.filename)
  if (kind === "image") {
    // 一期不做 OCR / 视觉理解，只保存元数据。
    return { ok: true, text: "", status: "metadata_only" }
  }
  if (kind === "audio" || kind === "video" || kind === "other") {
    return { ok: false, status: "unsupported", reason: "该附件类型暂不支持文本解析" }
  }
  const result = await parseDocument(input.filename, input.mimeType, input.bytes)
  if (result.ok) return { ...result, text: truncate(result.text, input.maxChars) }
  return result
}

/**
 * 附件读取工具（P20 P0 file_parse）。
 *
 * 入站消息里已经内联了附件摘要，但当用户过几轮再问「把刚才那份 PDF 的表格
 * 转成清单」时，模型需要一个按 id / 文件名取回解析文本的入口。图片只做
 * 元数据（OCR 未接入），扫描 PDF 无文本层时同样如实说明，不假装解析成功。
 */
import type { LLMTool } from "@butler/adapters"
import type { AttachmentRecord } from "@butler/domain"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import type { AttachmentService } from "../wechat/attachment-service.js"

export const ATTACHMENT_TOOL_NAMES = ["list_attachments", "read_attachment"] as const

export const ATTACHMENT_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "list_attachments",
    description:
      "列出当前用户上传过的附件（文件名、类型、解析状态）。用户说「刚才那份文件」但没给 id 时先用它定位。只读。",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "最多返回几条，默认 10，上限 50。" },
      },
    },
  },
  {
    name: "read_attachment",
    description:
      "读取一个附件的解析文本（PDF / Word / Excel / PPT / 文本）。id 与 query 二选一；图片只返回元数据（OCR 未接入）。只读。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "附件 id（已知时优先）。" },
        query: { type: "string", description: "文件名关键词。" },
        maxChars: { type: "number", description: "最多返回多少字符，默认 4000，上限 8000。" },
      },
    },
  },
]

export interface AttachmentToolContext {
  readonly attachmentService?: AttachmentService
  /** 当前会话用户；多用户白名单下按用户隔离附件，缺省回落 `owner`。 */
  readonly wechatUserId?: string
}

function subjectOf(ctx: AttachmentToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

const DEFAULT_LIST_LIMIT = 10
const MAX_LIST_LIMIT = 50
/** 按文件名读取时检索的候选上限；远大于个人附件量，避免漏掉早期同名附件。 */
const READ_QUERY_MATCH_LIMIT = 200
const DEFAULT_READ_CHARS = 4_000
const MAX_READ_CHARS = 8_000

function listLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return DEFAULT_LIST_LIMIT
  return Math.min(Math.floor(raw), MAX_LIST_LIMIT)
}

function readChars(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return DEFAULT_READ_CHARS
  return Math.min(Math.floor(raw), MAX_READ_CHARS)
}

function describe(record: AttachmentRecord): string {
  const status =
    record.parseStatus === "parsed"
      ? "已解析"
      : record.parseStatus === "metadata_only"
        ? "仅元数据"
        : record.parseStatus === "failed"
          ? "解析失败"
          : "不支持解析"
  const size = `${Math.max(1, Math.round(record.byteSize / 1024))}KB`
  return `${record.filename}｜${record.mimeType}｜${status}｜${size}｜id=${record.id}`
}

function ownerOnly(
  records: readonly AttachmentRecord[],
  subject: string,
): readonly AttachmentRecord[] {
  return records.filter((record) => record.subject === subject)
}

export function makeListAttachmentsTool(ctx: AttachmentToolContext): ToolDefinition {
  return {
    name: makeToolName("list_attachments"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      const service = ctx.attachmentService
      if (service === undefined) return { ok: false, reason: "附件功能暂不可用。" }
      try {
        const subject = subjectOf(ctx)
        const rows = ownerOnly(
          await service.list({ subject, limit: listLimit(args["limit"]) }),
          subject,
        )
        if (rows.length === 0) return { ok: true, output: "还没有上传过附件。" }
        return {
          ok: true,
          output: `最近的附件（${rows.length} 条）：\n${rows.map((row) => `- ${describe(row)}`).join("\n")}`,
          meta: { attachmentIds: rows.map((row) => row.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeReadAttachmentTool(ctx: AttachmentToolContext): ToolDefinition {
  return {
    name: makeToolName("read_attachment"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      const service = ctx.attachmentService
      if (service === undefined) return { ok: false, reason: "附件功能暂不可用。" }
      try {
        const subject = subjectOf(ctx)
        const id = typeof args["id"] === "string" ? args["id"].trim() : ""
        let target: AttachmentRecord | null = null
        if (id.length > 0) {
          target = await service.get(id)
          if (target !== null && target.subject !== subject) target = null
        } else {
          const query = typeof args["query"] === "string" ? args["query"].trim() : ""
          if (query.length === 0) {
            return { ok: false, reason: "请给出附件 id 或文件名关键词。" }
          }
          // 直接按文件名过滤，避免只搜最近 50 条而漏掉更早的同名附件。
          const matches = ownerOnly(
            await service.list({ subject, query, limit: READ_QUERY_MATCH_LIMIT }),
            subject,
          )
          if (matches.length === 0) return { ok: false, reason: "未找到匹配的附件。" }
          if (matches.length > 1) {
            return {
              ok: true,
              output: `找到多个匹配的附件，请先确认读哪一个：\n${matches
                .map((row) => `- ${describe(row)}`)
                .join("\n")}`,
            }
          }
          target = matches[0] ?? null
        }
        if (target === null) return { ok: false, reason: "未找到这个附件，可能已被删除。" }

        if (target.parseStatus === "metadata_only") {
          return {
            ok: true,
            output: `[未接入] 图片文字识别（OCR）还没接入，只能看到元数据：${describe(target)}。`,
          }
        }
        if (target.parseStatus !== "parsed") {
          const reason = target.parseError ?? "该类型暂不支持文本解析"
          return {
            ok: true,
            output: `这个附件解析失败：${reason}。可以换成文本、带文本层的 PDF、Word 或 Excel 再试。`,
          }
        }
        const text = target.extractedText.trim()
        if (text.length === 0) {
          return { ok: true, output: `附件 ${target.filename} 没有可提取的文本。` }
        }
        const maxChars = readChars(args["maxChars"])
        const excerpt = text.length > maxChars ? `${text.slice(0, maxChars)}\n…[已截断]` : text
        return {
          ok: true,
          output: `[附件] ${describe(target)}\n${excerpt}`,
          meta: { attachmentId: target.id, chars: text.length },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeAttachmentTools(ctx: AttachmentToolContext): readonly ToolDefinition[] {
  return [makeListAttachmentsTool(ctx), makeReadAttachmentTool(ctx)]
}

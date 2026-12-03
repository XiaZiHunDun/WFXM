import type { Context, Hono } from "hono"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { isAllowedSubject, safeOwnerErrorString, unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * Phase 14 附件一期：owner 上传 / 列表 / 详情 / 下载 / 删除。
 *
 * 只收图片与文本类文档；音视频与未知类型不上传。解析文本只返回预览，
 * 完整文本由详情接口返回。
 */

interface FileLike {
  readonly name?: string
  readonly type?: string
  readonly size?: number
  readonly arrayBuffer: () => Promise<ArrayBuffer>
}

function isFileLike(value: unknown): value is FileLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function"
  )
}

function preview(text: string): string {
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

function contentDisposition(filename: string): string {
  const safe = filename.replace(/["\\\r\n]/g, "_")
  return `attachment; filename="${safe}"`
}

function audit(
  wiring: Wiring,
  action: string,
  subject: string,
  detail: Record<string, unknown>,
): Promise<void> {
  return wiring.runtimeStore.appendAuditEvent({
    auditId: crypto.randomUUID(),
    runId: null,
    conversationId: null,
    correlationId: null,
    action,
    actor: "owner-direct",
    subject,
    detail,
    createdAt: new Date(),
  })
}

export function registerAttachmentRoutes(app: Hono, wiring: Wiring): void {
  app.post("/v1/owner/attachments", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.attachmentService
    if (!service) return c.json({ ok: false, reason: "附件库暂不可用" }, 503)

    const body = await c.req.parseBody().catch(() => null)
    const file = body?.["file"]
    if (!isFileLike(file)) return c.json({ ok: false, reason: "缺少 file 文件字段" }, 400)
    const subjectRaw = typeof body?.["subject"] === "string" ? body["subject"] : "owner"
    const subject = subjectRaw.trim() || "owner"

    const bytes = new Uint8Array(await file.arrayBuffer())
    const result = await service.ingest({
      subject,
      filename: file.name ?? "attachment",
      mimeType: file.type ?? "application/octet-stream",
      bytes,
    })
    if (!result.ok) {
      return c.json({ ok: false, reason: safeOwnerErrorString(result.reason) }, 400)
    }

    await audit(wiring, "attachment.created", isAllowedSubject(subject) ? subject : "owner", {
      attachmentId: result.record.id,
      filename: result.record.filename,
      mimeType: result.record.mimeType,
      parseStatus: result.record.parseStatus,
    })
    return c.json({
      ok: true,
      item: { ...result.record, extractedText: preview(result.record.extractedText) },
    })
  })

  app.get("/v1/owner/attachments", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.attachmentService
    if (!service) return c.json({ ok: false, reason: "附件库暂不可用" }, 503)
    const subject = (c.req.query("subject") ?? "owner").trim() || "owner"
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const items = await service.list({
      subject,
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({
      items: items.map((item) => ({ ...item, extractedText: preview(item.extractedText) })),
    })
  })

  app.get("/v1/owner/attachments/:attachmentId", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.attachmentService
    if (!service) return c.json({ ok: false, reason: "附件库暂不可用" }, 503)
    const item = await service.get(c.req.param("attachmentId") ?? "")
    if (!item) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    return c.json({ ok: true, item })
  })

  app.get("/v1/owner/attachments/:attachmentId/content", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.attachmentService
    if (!service) return c.json({ ok: false, reason: "附件库暂不可用" }, 503)
    const found = await service.read(c.req.param("attachmentId") ?? "")
    if (!found) return c.json({ ok: false, reason: "未找到对应文件" }, 404)
    return c.body(new Uint8Array(found.bytes), 200, {
      "Content-Type": found.record.mimeType,
      "Content-Disposition": contentDisposition(found.record.filename),
      "Content-Length": String(found.bytes.byteLength),
    })
  })

  app.delete("/v1/owner/attachments/:attachmentId", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const service = wiring.attachmentService
    if (!service) return c.json({ ok: false, reason: "附件库暂不可用" }, 503)
    const attachmentId = c.req.param("attachmentId") ?? ""
    const ok = await service.delete(attachmentId)
    if (!ok) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    await audit(wiring, "attachment.deleted", "owner", { attachmentId })
    return c.json({ ok: true, attachmentId })
  })
}

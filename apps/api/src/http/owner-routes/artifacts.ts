import type { Context, Hono } from "hono"
import type { Wiring } from "../../bootstrap/wiring.js"
import type { ArtifactSource } from "@butler/domain"
import { ownerAuthorized } from "../owner-auth.js"
import { unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * P18-1 产物治理：Owner 浏览 / 下载 / 删除统一产物库。
 * 鉴权与限流已由 owner-routes 入口统一处理，这里只做参数校验与响应。
 */

const SOURCES: ReadonlySet<string> = new Set(["upload", "generated", "cache"])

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

export function registerArtifactRoutes(app: Hono, wiring: Wiring): void {
  const service = wiring.artifactService

  app.get("/v1/owner/artifacts", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    if (!service) return c.json({ ok: false, reason: "产物库暂不可用" }, 503)
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)

    const sourceRaw = (c.req.query("source") ?? "").trim()
    if (sourceRaw !== "" && !SOURCES.has(sourceRaw)) {
      return c.json({ ok: false, reason: `不支持的产物来源：${sourceRaw}` }, 400)
    }
    const subject = (c.req.query("subject") ?? "").trim()
    const sha256 = (c.req.query("sha256") ?? "").trim()

    const items = await service.list({
      ...(sourceRaw === "" ? {} : { source: sourceRaw as ArtifactSource }),
      ...(subject === "" ? {} : { subject }),
      ...(sha256 === "" ? {} : { sha256 }),
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({ items })
  })

  // 必须先于 `/:artifactId` 注册，避免 "stats" 被当成 id。
  app.get("/v1/owner/artifacts/stats", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    if (!service) return c.json({ ok: false, reason: "产物库暂不可用" }, 503)
    return c.json(await service.stats())
  })

  app.get("/v1/owner/artifacts/:artifactId", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    if (!service) return c.json({ ok: false, reason: "产物库暂不可用" }, 503)
    const item = await service.get(c.req.param("artifactId") ?? "")
    if (!item) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    return c.json({ ok: true, item })
  })

  app.get("/v1/owner/artifacts/:artifactId/content", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    if (!service) return c.json({ ok: false, reason: "产物库暂不可用" }, 503)
    const found = await service.read(c.req.param("artifactId") ?? "")
    if (!found) return c.json({ ok: false, reason: "未找到对应文件" }, 404)
    return c.body(new Uint8Array(found.bytes), 200, {
      "Content-Type": found.record.mimeType,
      "Content-Disposition": contentDisposition(found.record.filename),
      "Content-Length": String(found.bytes.byteLength),
    })
  })

  app.delete("/v1/owner/artifacts/:artifactId", async (c: Context) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    if (!service) return c.json({ ok: false, reason: "产物库暂不可用" }, 503)
    const artifactId = c.req.param("artifactId") ?? ""
    const item = await service.get(artifactId)
    const ok = await service.delete(artifactId)
    if (!ok) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    await audit(wiring, "artifact.deleted", "owner", {
      artifactId,
      ...(item === null ? {} : { source: item.source, filename: item.filename }),
    })
    return c.json({ ok: true, artifactId })
  })
}

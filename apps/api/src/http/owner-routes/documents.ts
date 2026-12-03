import type { Hono } from "hono"
import {
  ingestDocumentRecord,
  parseDocumentFormat,
} from "@butler/domain/knowledge/document-ingest.js"
import { projectKnowledgeFromDocument } from "@butler/domain/knowledge/project-knowledge.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { makeDedupChecker } from "./memory-dedup.js"
import { handlePromoteMemory } from "./documents-promote-memory.js"
import { isAllowedSubject, safeOwnerErrorString, unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * Owner control-surface routes for documents, including document→memory and
 * document→project-knowledge promotion plus cascade delete.
 * Split from owner-routes.ts (file-size gate) — behavior unchanged.
 */
export function registerDocumentsRoutes(app: Hono, wiring: Wiring): void {
  // G2 dedup guard shared with the memories routes (module-scoped config).
  const checkDedup = makeDedupChecker()

  app.get("/v1/owner/documents", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.documentStore
    if (!store) return c.json({ ok: false, reason: "文档库暂不可用" }, 503)
    const subject = (c.req.query("subject") ?? "owner").trim() || "owner"
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const items = await store.listBySubject({
      subject,
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({
      items: items.map((d) => ({
        ...d,
        extractedText:
          d.extractedText.length > 500 ? `${d.extractedText.slice(0, 500)}…` : d.extractedText,
      })),
    })
  })

  app.get("/v1/owner/documents/:documentId", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.documentStore
    if (!store) return c.json({ ok: false, reason: "文档库暂不可用" }, 503)
    const item = await store.get(c.req.param("documentId"))
    if (!item) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    return c.json({ ok: true, item })
  })

  app.post("/v1/owner/documents", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.documentStore
    if (!store) return c.json({ ok: false, reason: "文档库暂不可用" }, 503)
    const body = (await c.req.json().catch(() => ({}))) as {
      readonly subject?: string
      readonly title?: string
      readonly format?: string
      readonly text?: string
      readonly mimeType?: string
      readonly byteSize?: number
      readonly provenance?: Record<string, unknown>
    }
    const format = parseDocumentFormat(body.format ?? "plaintext")
    if (!format) {
      return c.json({ ok: false, reason: "不支持的文档格式（plaintext/markdown/pdf）" }, 400)
    }
    const created = ingestDocumentRecord({
      subject: body.subject ?? "owner",
      title: body.title ?? "",
      format,
      text: body.text ?? "",
      ...(typeof body.mimeType === "string" ? { mimeType: body.mimeType } : {}),
      ...(typeof body.byteSize === "number" ? { byteSize: body.byteSize } : {}),
      ...(body.provenance
        ? {
            provenance: {
              ...(typeof body.provenance["conversationId"] === "string"
                ? { conversationId: body.provenance["conversationId"] }
                : {}),
              ...(typeof body.provenance["messageId"] === "string"
                ? { messageId: body.provenance["messageId"] }
                : {}),
              ...(typeof body.provenance["sourcePath"] === "string"
                ? { sourcePath: body.provenance["sourcePath"] }
                : {}),
              ...(typeof body.provenance["note"] === "string"
                ? { note: body.provenance["note"] }
                : {}),
            },
          }
        : {}),
    })
    if (!created.ok) return c.json({ ok: false, reason: safeOwnerErrorString(created.reason) }, 400)
    const saved = await store.create(created.value)
    // D59 T1 (audit #1 F-24): §13 audit completeness — owner state
    // mutations must leave an audit_event row. Mirror mcp.ts revoke-grants.
    await wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      // D66 T1b-apps-api: thread request-scoped correlation. Owner
      // direct API call; no inbound run — pass null.
      correlationId: null,
      action: "document.created",
      // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
      actor: "owner-direct",
      // D74 T1 (audit #20 SO-007): subject allowlist — audit emit must
      // reject attacker-controllable subjects at the boundary. Defaults
      // to "owner" rather than echoing body.subject if disallowed.
      subject: body.subject && isAllowedSubject(body.subject) ? body.subject : "owner",
      detail: { documentId: saved.id, title: saved.title },
      createdAt: new Date(),
    })
    return c.json({ ok: true, item: saved })
  })

  app.post("/v1/owner/documents/:documentId/promote-memory", (c) =>
    handlePromoteMemory(c, wiring, checkDedup),
  )

  app.post("/v1/owner/documents/:documentId/promote-project-knowledge", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const docs = wiring.documentStore
    const pk = wiring.projectKnowledgeStore
    if (!docs || !pk) {
      return c.json({ ok: false, reason: "文档库或项目知识库暂不可用" }, 503)
    }
    const documentId = c.req.param("documentId")
    const doc = await docs.get(documentId)
    if (!doc) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    const body = (await c.req.json().catch(() => ({}))) as {
      readonly projectId?: string
      readonly title?: string
    }
    const projectId = (body.projectId ?? c.req.query("projectId") ?? "").trim()
    if (!projectId) return c.json({ ok: false, reason: "缺少 projectId 参数" }, 400)
    const created = projectKnowledgeFromDocument({
      projectId,
      document: doc,
      ...(typeof body.title === "string" && body.title.trim() ? { title: body.title } : {}),
    })
    if (!created.ok) return c.json({ ok: false, reason: safeOwnerErrorString(created.reason) }, 400)
    const saved = await pk.create(created.value)
    // D59 T1 (audit #1 F-22): §13 audit completeness — document→project
    // knowledge promotion mutates durable state.
    await wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      // D66 T1b-apps-api: thread request-scoped correlation. Owner
      // direct API call; no inbound run — pass null.
      correlationId: null,
      action: "project_knowledge.created_from_document",
      // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
      actor: "owner-direct",
      subject: "owner",
      detail: { itemId: saved.id, projectId: saved.projectId, documentId: doc.id },
      createdAt: new Date(),
    })
    return c.json({ ok: true, item: saved })
  })

  app.delete("/v1/owner/documents/:documentId", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.documentStore
    if (!store) return c.json({ ok: false, reason: "文档库暂不可用" }, 503)
    const documentId = c.req.param("documentId")
    const ok = await store.delete(documentId)
    if (!ok) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    const cascaded = (await wiring.durableMemoryStore?.deleteBySourceDocumentId(documentId)) ?? 0
    const cascadedProjectKnowledge =
      (await wiring.projectKnowledgeStore?.deleteBySourceDocumentId(documentId)) ?? 0
    // D59 T1 (audit #1 F-25 + F-28): §13 audit completeness — document
    // deletion cascades memories + project-knowledge; mirror mcp.ts
    // revoke-grants so owner audit queries find these destructive ops.
    await wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      // D66 T1b-apps-api: thread request-scoped correlation. Owner
      // direct API call; no inbound run — pass null.
      correlationId: null,
      action: "document.deleted",
      // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
      actor: "owner-direct",
      subject: "owner",
      detail: {
        documentId,
        cascadedMemories: cascaded,
        cascadedProjectKnowledge,
      },
      createdAt: new Date(),
    })
    return c.json({
      ok: true,
      documentId,
      cascadedMemories: cascaded,
      cascadedProjectKnowledge,
    })
  })
}

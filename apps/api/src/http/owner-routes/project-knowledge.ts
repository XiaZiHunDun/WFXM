import type { Hono } from "hono"
import {
  createProjectKnowledgeRecord,
  type ProjectKnowledgeKind,
} from "@butler/domain/knowledge/project-knowledge.js"
import { readFileSync } from "node:fs"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { safeOwnerError } from "../safe-owner-error.js"
import { resolveUnderWorkspace, workspaceRootFrom } from "../../project/workspace-tools.js"
import {
  loadProjectKnowledgeSourcesFromEnv,
  isProjectKnowledgeWatchEnabled,
} from "../../project/knowledge-sources-config.js"
import { syncProjectKnowledgeFromManifest } from "../../project/knowledge-sync.js"
import { safeOwnerErrorString, unauthorizedForOwner } from "../owner-jargon.js"
import { parseOwnerPage } from "./pagination.js"

/**
 * Owner control-surface routes for project knowledge, including file-backed
 * snapshots and manifest sync. Split from owner-routes.ts (file-size gate) —
 * behavior unchanged.
 */
export function registerProjectKnowledgeRoutes(app: Hono, wiring: Wiring): void {
  app.get("/v1/owner/project-knowledge", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.projectKnowledgeStore
    if (!store) return c.json({ ok: false, reason: "项目知识库暂不可用" }, 503)
    const projectId = (c.req.query("projectId") ?? "").trim()
    if (!projectId) return c.text("缺少 projectId 参数", 400)
    const parsed = parseOwnerPage(c, { defaultLimit: 100, maxLimit: 200 })
    if (!parsed.ok) return c.json({ ok: false, reason: parsed.reason }, 400)
    const items = await store.listByProject({
      projectId,
      limit: parsed.page.limit,
      offset: parsed.page.offset,
    })
    return c.json({
      items: items.map((item) => ({
        ...item,
        body: item.body.length > 500 ? `${item.body.slice(0, 500)}…` : item.body,
      })),
    })
  })

  app.get("/v1/owner/project-knowledge/:itemId", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.projectKnowledgeStore
    if (!store) return c.json({ ok: false, reason: "项目知识库暂不可用" }, 503)
    const item = await store.get(c.req.param("itemId"))
    if (!item) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    return c.json({ ok: true, item })
  })

  app.post("/v1/owner/project-knowledge", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.projectKnowledgeStore
    if (!store) return c.json({ ok: false, reason: "项目知识库暂不可用" }, 503)
    const body = (await c.req.json().catch(() => ({}))) as {
      readonly projectId?: string
      readonly title?: string
      readonly kind?: string
      readonly text?: string
      readonly filePath?: string
      readonly provenance?: Record<string, unknown>
    }
    const projectId = (body.projectId ?? "").trim()
    if (!projectId) return c.json({ ok: false, reason: "缺少 projectId 参数" }, 400)

    const kindRaw = (body.kind ?? "manual_note").trim() as ProjectKnowledgeKind
    if (kindRaw === "ingested_document") {
      return c.json({ ok: false, reason: "该类型请改用 promote-project-knowledge 接口处理" }, 400)
    }

    let text = typeof body.text === "string" ? body.text : ""
    let sourcePath: string | undefined
    if (typeof body.filePath === "string" && body.filePath.trim()) {
      const rootEnv = process.env["BUTLER_V5_WORKSPACE_ROOT"]
      const root = workspaceRootFrom({
        ...(rootEnv === undefined ? {} : { workspaceRoot: rootEnv }),
      })
      const resolved = resolveUnderWorkspace(root, body.filePath.trim())
      if (!resolved.ok) return c.json({ ok: false, reason: resolved.reason }, 400)
      try {
        text = readFileSync(resolved.path, "utf8")
        sourcePath = body.filePath.trim()
      } catch (err) {
        return c.json(
          {
            ok: false,
            reason: safeOwnerError(err, "文件路径无效或无读取权限", {
              operation: "project-knowledge-read",
              sourcePath: body.filePath.trim(),
            }),
          },
          400,
        )
      }
    }

    const created = createProjectKnowledgeRecord({
      projectId,
      title: body.title ?? (sourcePath ? sourcePath : "note"),
      kind: kindRaw === "file_snapshot" || sourcePath ? "file_snapshot" : kindRaw,
      body: text,
      ...(body.provenance || sourcePath
        ? {
            provenance: {
              ...(sourcePath ? { sourcePath } : {}),
              ...(typeof body.provenance?.["note"] === "string"
                ? { note: body.provenance["note"] }
                : {}),
            },
          }
        : {}),
    })
    if (!created.ok) return c.json({ ok: false, reason: safeOwnerErrorString(created.reason) }, 400)
    const saved = await store.create(created.value)
    // D59 T1 (audit #1 F-23): §13 audit completeness — manual project
    // knowledge POST creates durable state; mirror mcp.ts revoke-grants.
    await wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      // D66 T1b-apps-api: thread request-scoped correlation. Owner
      // direct API call; no inbound run — pass null.
      correlationId: null,
      action: "project_knowledge.created",
      // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
      actor: "owner-direct",
      subject: "owner",
      detail: {
        itemId: saved.id,
        projectId: saved.projectId,
        kind: saved.kind,
      },
      createdAt: new Date(),
    })
    return c.json({ ok: true, item: saved })
  })

  app.post("/v1/owner/project-knowledge/sync", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.projectKnowledgeStore
    if (!store) return c.json({ ok: false, reason: "项目知识库暂不可用" }, 503)
    const loaded = loadProjectKnowledgeSourcesFromEnv(process.env)
    if (loaded.kind === "none") {
      return c.json({ ok: false, reason: "未配置项目知识库源清单" }, 400)
    }
    if (loaded.kind === "error") {
      return c.json({ ok: false, reason: loaded.reason }, 400)
    }
    const stats = await syncProjectKnowledgeFromManifest({
      wiring,
      manifest: loaded.manifest,
      env: process.env,
    })
    // E6（P13-E）：知识库同步会写业务表，必须留审计。
    try {
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        correlationId: null,
        action: "project_knowledge.synced",
        actor: "owner-direct",
        subject: "owner",
        detail: { stats },
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[project-knowledge] appendAuditEvent (project_knowledge.synced) failed:", err)
    }
    return c.json({ ok: true, stats, watchEnabled: isProjectKnowledgeWatchEnabled(process.env) })
  })

  app.delete("/v1/owner/project-knowledge/:itemId", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const store = wiring.projectKnowledgeStore
    if (!store) return c.json({ ok: false, reason: "项目知识库暂不可用" }, 503)
    const itemId = c.req.param("itemId")
    const ok = await store.delete(itemId)
    if (!ok) return c.json({ ok: false, reason: "未找到对应记录" }, 404)
    // D59 T1 (audit #1 F-29): §13 audit completeness.
    await wiring.runtimeStore.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: null,
      // D66 T1b-apps-api: thread request-scoped correlation. Owner
      // direct API call; no inbound run — pass null.
      correlationId: null,
      action: "project_knowledge.deleted",
      // D73 T4 (audit #19 SO-011): owner-direct actor sentinel — distinguishes from wechat-inbound 'fatigue-agent' in audit_events.
      actor: "owner-direct",
      subject: "owner",
      detail: { itemId },
      createdAt: new Date(),
    })
    return c.json({ ok: true, itemId })
  })
}

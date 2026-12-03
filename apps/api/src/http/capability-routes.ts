/**
 * Phase 15：Owner 能力管理 REST + 控制台入口。
 *
 * 所有写操作都通过 CapabilityManager 的两阶段请求；owner API 只负责把
 * 请求转成 actor 调用，不复用工具执行的 ScopedGrant。
 */
import type { Hono } from "hono"
import type { CapabilityScope, CapabilityTarget } from "@butler/domain/capability.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { ownerAuthorized } from "./owner-auth.js"
import { unauthorizedForOwner } from "./owner-jargon.js"
import { safeOwnerError } from "./safe-owner-error.js"
import { fetchRegistryIndex } from "@butler/runtime/capabilities/index.js"
import { capabilityConsoleHtml, capabilityConsoleJs } from "../project/capability-console.js"

const OWNER_ACTOR = { kind: "owner" as const, subject: "owner" }

interface RequestBody {
  readonly action?: unknown
  readonly kind?: unknown
  readonly name?: unknown
  readonly path?: unknown
  readonly attachmentId?: unknown
  readonly content?: unknown
  readonly projectId?: unknown
  readonly global?: unknown
  readonly status?: unknown
}

function scopeFromBody(body: RequestBody): CapabilityScope | null {
  if (body.global === true) return { kind: "global" }
  if (typeof body.projectId === "string" && body.projectId.trim().length > 0) {
    return { kind: "project", projectId: body.projectId.trim() }
  }
  return null
}

function targetFromBody(body: RequestBody): CapabilityTarget | null {
  if (typeof body.path === "string" && body.path.trim().length > 0) {
    return { type: "path", path: body.path.trim() }
  }
  if (typeof body.attachmentId === "string" && body.attachmentId.trim().length > 0) {
    return { type: "attachment", attachmentId: body.attachmentId.trim() }
  }
  if (typeof body.content === "string" && body.content.length > 0) {
    return { type: "inline", content: body.content }
  }
  return null
}

export function registerCapabilityRoutes(app: Hono, wiring: Wiring): void {
  const manager = wiring.capabilities

  app.get("/v1/owner/capabilities", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const kind = c.req.query("kind")
    const status = c.req.query("status")
    const projectId = c.req.query("project")
    // 分页：limit 上限 100，默认 50；total 为过滤后的总数。
    const limitRaw = Number(c.req.query("limit") ?? "")
    const offsetRaw = Number(c.req.query("offset") ?? "")
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : 50
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0
    // 指定 project 时展示该项目可见的 MCP（global + 该项目 scope）。
    const mcp = projectId && wiring.mcpFor ? wiring.mcpFor(projectId) : wiring.mcp
    const now = new Date()
    const servers = await Promise.all(
      mcp.servers.map(async (server) => ({
        ...server,
        grants: await wiring.runtimeStore
          .countActiveScopedGrantsForMcpServer(server.serverId, now)
          .catch(() => 0),
      })),
    )
    const all = manager.list({
      ...(kind ? { kind: kind as never } : {}),
      ...(status ? { status: status as never } : {}),
      ...(projectId ? { projectId } : {}),
    })
    return c.json({
      capabilities: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
      policy: manager.effectivePolicy(),
      mcp: {
        mode: mcp.mode,
        servers,
        statuses: wiring.mcpSupervisor?.status() ?? [],
      },
    })
  })

  app.get("/v1/owner/capabilities/policy", (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    return c.json({ policy: manager.effectivePolicy() })
  })

  app.put("/v1/owner/capabilities/policy", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const body = (await c.req.json().catch(() => null)) as unknown
    const raw =
      body !== null && typeof body === "object" && "policy" in body
        ? (body as { policy: unknown }).policy
        : body
    const outcome = await manager.updatePolicy(raw, OWNER_ACTOR)
    return c.json(outcome, outcome.ok ? 200 : 400)
  })

  app.post("/v1/owner/capabilities/policy/rollback", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const outcome = await manager.rollbackPolicy(OWNER_ACTOR)
    return c.json(outcome, outcome.ok ? 200 : 400)
  })

  app.get("/v1/owner/capabilities/registry", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const url = c.req.query("url")?.trim() ?? ""
    if (url === "") return c.json({ ok: false, error: "需要 url" }, 400)
    const allowHosts = (process.env["BUTLER_V5_CAPABILITY_REGISTRY_HOSTS"] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
    const result = await fetchRegistryIndex({ url, allowHosts })
    return c.json(result, result.ok ? 200 : 400)
  })

  app.get("/v1/owner/capabilities/requests", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    return c.json({ requests: await manager.listRequests() })
  })

  app.post("/v1/owner/capabilities/requests", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const body = (await c.req.json().catch(() => ({}))) as RequestBody
    const action = typeof body.action === "string" ? body.action : "install"
    try {
      if (action === "install") {
        const kind = body.kind
        if (kind !== "tool" && kind !== "skill" && kind !== "mcp" && kind !== "plugin") {
          return c.json({ ok: false, error: "kind 必须是 tool|skill|mcp|plugin" }, 400)
        }
        const target = targetFromBody(body)
        if (!target)
          return c.json({ ok: false, error: "需要 path 或 attachmentId 或 content" }, 400)
        const scope = scopeFromBody(body)
        const outcome = await manager.requestInstall(
          {
            kind,
            target,
            ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
            ...(scope === null ? {} : { scope }),
          },
          OWNER_ACTOR,
        )
        return c.json(outcome, outcome.ok ? 200 : 400)
      }

      const id = typeof body.name === "string" ? body.name.trim() : ""
      if (!id) return c.json({ ok: false, error: "需要 name（能力 id）" }, 400)

      if (action === "upgrade") {
        const record = manager.get(id)
        if (!record) return c.json({ ok: false, error: `能力 ${id} 不存在` }, 404)
        const target = targetFromBody(body)
        if (!target)
          return c.json({ ok: false, error: "需要 path 或 attachmentId 或 content" }, 400)
        const outcome = await manager.upgrade(id, { kind: record.kind, target }, OWNER_ACTOR)
        return c.json(outcome, outcome.ok ? 200 : 400)
      }

      if (action === "rollback") {
        const outcome = await manager.rollback(id, OWNER_ACTOR)
        return c.json(outcome, outcome.ok ? 200 : 400)
      }

      const outcome =
        action === "enable"
          ? await manager.enable(id, OWNER_ACTOR)
          : action === "disable"
            ? await manager.disable(id, OWNER_ACTOR)
            : action === "uninstall"
              ? await manager.uninstall(id, OWNER_ACTOR)
              : null
      if (outcome === null) return c.json({ ok: false, error: `未知 action ${action}` }, 400)
      return c.json(outcome, outcome.ok ? 200 : 400)
    } catch (error) {
      return c.json(
        {
          ok: false,
          error: safeOwnerError(error, "能力操作失败", { operation: "capability-request" }),
        },
        500,
      )
    }
  })

  app.post("/v1/owner/capabilities/requests/:id/approve", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const requestId = c.req.param("id").trim()
    if (!requestId) return c.json({ ok: false, error: "缺少 requestId" }, 400)
    const outcome = await manager.approve(requestId, OWNER_ACTOR)
    return c.json(outcome, outcome.ok ? 200 : 400)
  })

  app.post("/v1/owner/capabilities/requests/:id/reject", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const requestId = c.req.param("id").trim()
    const body = (await c.req.json().catch(() => ({}))) as { readonly reason?: unknown }
    await manager.reject(
      requestId,
      OWNER_ACTOR,
      typeof body.reason === "string" ? body.reason : undefined,
    )
    return c.json({ ok: true, requestId })
  })

  app.patch("/v1/owner/capabilities/:id", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const id = decodeURIComponent(c.req.param("id"))
    const body = (await c.req.json().catch(() => ({}))) as RequestBody
    const status = body.status
    if (status !== "enabled" && status !== "disabled") {
      return c.json({ ok: false, error: "status 必须是 enabled|disabled" }, 400)
    }
    const outcome =
      status === "enabled"
        ? await manager.enable(id, OWNER_ACTOR)
        : await manager.disable(id, OWNER_ACTOR)
    return c.json(outcome, outcome.ok ? 200 : 400)
  })

  app.delete("/v1/owner/capabilities/:id", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const id = decodeURIComponent(c.req.param("id"))
    const outcome = await manager.uninstall(id, OWNER_ACTOR)
    return c.json(outcome, outcome.ok ? 200 : 400)
  })

  app.get("/v1/owner/capabilities/console", (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    return c.html(capabilityConsoleHtml(), 200, {
      "content-security-policy": "default-src 'self'",
    })
  })

  app.get("/v1/owner/capabilities/console.js", (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    return c.body(capabilityConsoleJs(), 200, {
      "content-type": "text/javascript; charset=utf-8",
      "content-security-policy": "default-src 'self'",
    })
  })

  /** 运维：手动重连一个已登记的 MCP server；失败原因写回 status().lastError。 */
  app.post("/v1/owner/capabilities/mcp/:id/reconnect", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const serverId = decodeURIComponent(c.req.param("id"))
    if (!wiring.mcpSupervisor) {
      return c.json({ ok: false, error: "MCP 运行时未启用" }, 400)
    }
    try {
      await wiring.mcpSupervisor.reconnect(serverId)
      return c.json({ ok: true, status: wiring.mcpSupervisor.status() })
    } catch (error) {
      return c.json(
        {
          ok: false,
          error: safeOwnerError(error, "MCP 重连失败", { operation: "capability-mcp-reconnect" }),
          status: wiring.mcpSupervisor.status(),
        },
        400,
      )
    }
  })

  /** 详情：记录、曝光影响、待确认请求、MCP 连接状态与 grants。 */
  app.get("/v1/owner/capabilities/:id", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const id = decodeURIComponent(c.req.param("id"))
    const record = manager.get(id)
    if (!record) return c.json({ ok: false, error: `能力 ${id} 不存在` }, 404)
    const projectId = record.scope.kind === "project" ? record.scope.projectId : undefined
    const requests = (await manager.listRequests()).filter(
      (request) => request.capabilityId === record.id,
    )
    const serverId = record.manifest.mcp?.serverId ?? record.name
    const mcpStatus =
      record.kind === "mcp"
        ? (wiring.mcpSupervisor?.status().find((entry) => entry.serverId === serverId) ?? null)
        : null
    const grants =
      record.kind === "mcp"
        ? await wiring.runtimeStore
            .countActiveScopedGrantsForMcpServer(serverId, new Date())
            .catch(() => 0)
        : 0
    return c.json({
      ok: true,
      capability: record,
      exposure: {
        butler: manager.exposure({
          layer: "butler",
          ...(projectId === undefined ? {} : { projectId }),
        }),
        task: manager.exposure({
          layer: "task",
          ...(projectId === undefined ? {} : { projectId }),
        }),
      },
      pendingRequests: requests,
      mcp: mcpStatus,
      grants,
    })
  })
}

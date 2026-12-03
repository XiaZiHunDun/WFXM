/**
 * D75 T1 (CQ-005): channel handler split — top-level glue.
 *
 * routes.ts now owns:
 *   - parseAllowlist (shared env-driven allowlist parser used by the
 *     Slack + Telegram handlers)
 *   - /healthz + /v1/conversations glue
 *   - the createRoutes orchestrator that wires the four extracted
 *     handler modules under apps/api/src/routes/
 *
 * Channel handler bodies moved to:
 *   - routes/inbound.ts          (wechat + generic channel intake)
 *   - routes/slack-events.ts     (Slack webhook)
 *   - routes/telegram-webhook.ts (Telegram webhook)
 *   - routes/ws-subscribe.ts     (WS subscribe token issuer)
 */
import type { Hono } from "hono"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { registerInboundRoutes } from "./routes/inbound.js"
import { registerSlackEventsRoutes } from "./routes/slack-events.js"
import { registerTelegramWebhookRoutes } from "./routes/telegram-webhook.js"
import { registerWsSubscribeRoutes } from "./routes/ws-subscribe.js"
import { registerHealthRoutes } from "./routes/health.js"
import { registerButlerRoutes } from "./routes/butler.js"
import { createButlerRuntimeProvider } from "../butler/runtime-provider.js"
import type { ButlerRuntimeProvider } from "../butler/runtime-provider.js"
import { registerTaskLayerPort } from "../task/layer.js"
import { collectDiagnostics } from "./diagnostics.js"

/**
 * D71 T3 (audit #12 SEC-004 / SEC-005): parse a comma-separated
 * allowlist env var. Returns `null` (allowlist disabled) when the
 * env var is unset/empty; callers must check truthiness before
 * using the returned set so an unset env doesn't accidentally
 * reject every caller.
 */
function parseAllowlist(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined) return null
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (parts.length === 0) return null
  return new Set(parts)
}

export interface RoutesOptions {
  /** agent-rag ports wired by the composition root; omitted = no memory. */
  readonly memory?: {
    readonly butler?: ButlerMemoryPort
    readonly task?: TaskMemoryPort
  }
  /** Test seam: inject a prebuilt provider instead of assembling one. */
  readonly butler?: ButlerRuntimeProvider
}

export function createRoutes(app: Hono, wiring: Wiring, options: RoutesOptions = {}) {
  app.get("/healthz", async (c) => {
    const report = await collectDiagnostics(wiring)
    return c.json(report, report.status === "ok" ? 200 : 503)
  })
  app.post("/v1/conversations", async (c) => {
    // D69 T4 (audit #10 SEC-2): require BUTLER_V5_INBOUND_SHARED_SECRET
    // header — same FAIL-CLOSED pattern as /v1/wechat/inbound (D63 T4).
    // Previously any caller could appendConversationEvent into the event
    // bridge with no auth, enabling event-bridge write DoS if Hono bound
    // beyond loopback.
    const { requireInboundSharedSecret } = await import("../bootstrap/env-util.js")
    const denied = requireInboundSharedSecret(process.env, c.req.header("x-inbound-secret"))
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as null | {
      apiVersion?: string
      projectId?: string
      content?: string
    }
    if (
      !body ||
      body.apiVersion !== "v1" ||
      typeof body.projectId !== "string" ||
      typeof body.content !== "string"
    ) {
      return c.text("invalid body", 400)
    }
    const conversationId = `c-${body.projectId}-${Date.now()}`
    await wiring.eventBridge.appendConversationEvent({
      streamId: conversationId,
      eventId: `evt-${Date.now()}-conv`,
      eventType: "ConversationStarted",
      correlationId: `corr-${Date.now()}`,
      actor: { kind: "system", id: "wiring" },
      event: { _tag: "ConversationStarted", projectId: body.projectId, content: body.content },
    })
    return c.json({ conversationId, turnId: `turn-${Date.now()}` }, 201)
  })

  // One provider per process: the assembly is lazy and shared by every
  // channel entry point; per-channel cutover is decided at the route.
  const butler =
    options.butler ??
    createButlerRuntimeProvider(wiring, {
      ...(options.memory === undefined ? {} : { memory: options.memory }),
    })
  // M2：legacy /任务 执行复用同一个任务层端口，不再自建 PiTaskRunner。
  registerTaskLayerPort(async () => (await butler.assembly()).tasks)
  registerInboundRoutes(
    app,
    wiring,
    butler,
    options.memory === undefined ? {} : { memory: options.memory },
  )
  // New Butler Runtime entry point; legacy /v1/wechat/inbound stays primary
  // until butler-eval parity is reached.
  registerButlerRoutes(app, wiring, {
    provider: butler,
    ...(options.memory === undefined ? {} : { memory: options.memory }),
  })
  registerSlackEventsRoutes(app, wiring, parseAllowlist, butler)
  registerTelegramWebhookRoutes(app, wiring, parseAllowlist, butler)
  registerWsSubscribeRoutes(app)
  // D77 T5 (DEPLOY-HEALTH): /health (readiness) + /health/live (liveness).
  registerHealthRoutes(app, wiring)
}

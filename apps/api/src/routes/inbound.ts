/**
 * D75 T1 (CQ-005): inbound route handlers extracted from routes.ts.
 *
 * Owns /v1/wechat/inbound (line 103-279 before split) and
 * /v1/channel/inbound (line 280-338). The wechat handler is the
 * largest route in the API (the multi-step intake → butler loop →
 * session-digest → snapshot pipeline); the channel handler is the
 * generic v1 channel intake seam with per-channel secret auth.
 */
import type { Hono } from "hono"
import { normalizeWechatInbound } from "@butler/runtime/intake/index.js"
import type { Wiring } from "../wiring.js"
import { isChannelApiEnabled, resolveChannelEngine } from "../channel-config.js"
import { ChannelInboundError, handleChannelInbound } from "../channel-inbound.js"
import type { ButlerRuntimeProvider } from "../butler-runtime-provider.js"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import { runButlerLoop } from "../wechat-inbound-butler.js"
import { isWechatIntakeEnabled, routeWechatIntake } from "../wechat-intake.js"
import { resolveWechatInboundProjectId } from "../wechat-active-project.js"
import { tryWechatInboundCommand } from "../wechat-inbound-commands.js"
import { captureWechatSessionSnapshot } from "../wechat-session-snapshot.js"
import { maybePrependSessionDigest } from "../wechat-session-digest.js"
import { requireInboundSharedSecret } from "../env-util.js"
import { present } from "@butler/runtime/butler/presentation-pipeline.js"
import { createPresentationObserver } from "../presentation-observer.js"
import {
  combinePresentationObservers,
  createAuditPresentationObserver,
} from "../presentation-audit.js"
import {
  PRESENTATION_PROFILE_HEADER,
  resolvePresentationProfile,
} from "../presentation-profile.js"

const presentationObserver = createPresentationObserver()

export function registerInboundRoutes(
  app: Hono,
  wiring: Wiring,
  butler?: ButlerRuntimeProvider,
  options: {
    readonly memory?: { readonly butler?: ButlerMemoryPort; readonly task?: TaskMemoryPort }
  } = {},
): void {
  app.post("/v1/wechat/inbound", async (c) => {
    // D63 T4 (audit #9 F-03): require BUTLER_V5_INBOUND_SHARED_SECRET in
    // env + x-inbound-secret header in request. FAIL-CLOSED when env
    // secret is unset (mirror telegram webhook FAIL-CLOSED from D62 T4
    // F-07 — same auth-bypass class). Previously the handler had zero
    // auth, relying on the implicit loopback-only assumption that broke
    // the moment the Hono server bound to 0.0.0.0 (F-06).
    const denied = requireInboundSharedSecret(process.env, c.req.header("x-inbound-secret"))
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as null | {
      apiVersion?: string
      fromUserId?: string
      content?: string
      messageId?: string
      projectId?: string
      conversationId?: unknown
      /** Optional Run budget (e.g. maxToolCalls); trusted Owner inbound only. */
      budget?: unknown
    }
    if (
      !body ||
      body.apiVersion !== "v1" ||
      typeof body.fromUserId !== "string" ||
      typeof body.content !== "string"
    ) {
      return c.text("invalid body", 400)
    }
    const env = process.env
    // P3：demo 客户端显式声明后才启用 Markdown/长消息 profile。
    const presentationProfile = resolvePresentationProfile(
      c.req.header(PRESENTATION_PROFILE_HEADER),
    )
    const inboundBudget =
      body.budget !== null && typeof body.budget === "object" && !Array.isArray(body.budget)
        ? (body.budget as Readonly<Record<string, unknown>>)
        : undefined
    const projectSwitch = await tryWechatInboundCommand({
      wiring,
      fromUserId: body.fromUserId,
      content: body.content,
      env,
      mcpBundle: wiring.mcp,
    })
    if (projectSwitch) {
      const inboundProjectId = resolveWechatInboundProjectId(body.fromUserId, body.projectId, env)
      const normalized = normalizeWechatInbound({
        fromUserId: body.fromUserId,
        content: body.content,
        ...(body.messageId ? { messageId: body.messageId } : {}),
        projectId: inboundProjectId,
        conversationId: body.conversationId,
      })
      if (!normalized.ok) {
        if (normalized.error.kind === "invalid_conversation_id") {
          return c.text(`invalid conversationId: ${normalized.error.reason}`, 400)
        }
        return c.text(normalized.error.reason, 400)
      }
      // B 方向 推 2: capture per-user session snapshot after every bot reply.
      // Slash path passes no runResult → lastRunStatus stays "none".
      // D61 T4 (audit #1 F-09): previously a writeSessionStore failure
      // amplified into a 500 on every wechat slash reply. Wrap the
      // snapshot capture so we still serve the bot's reply.
      try {
        await captureWechatSessionSnapshot({
          wiring,
          userId: normalized.value.subject,
          env,
        })
      } catch (err) {
        // eslint-disable-next-line no-console -- operator log when no logger injected
        console.error("[routes] captureWechatSessionSnapshot failed:", err)
      }
      const audit = createAuditPresentationObserver({
        store: wiring.runtimeStore,
        conversationId: normalized.value.conversationId,
      })
      const presented = present(
        {
          kind: "chat",
          body: projectSwitch.reply,
          correlationId: normalized.value.conversationId,
        },
        {
          observer:
            combinePresentationObservers(presentationObserver, audit) ?? presentationObserver,
          profile: presentationProfile,
        },
      )
      // P4：返回前等 audit 落地，避免与关闭中的存储竞争。
      await audit?.flush()
      return c.json(
        {
          conversationId: normalized.value.conversationId,
          turnId: normalized.value.turnId,
          reply: presented.parts.join(""),
          meta: {
            iterations: projectSwitch.iterations,
            toolCalls: projectSwitch.toolCalls,
            finalDecision: projectSwitch.finalDecision,
            traces: projectSwitch.traces,
          },
        },
        201,
      )
    }
    const inboundProjectId = resolveWechatInboundProjectId(body.fromUserId, body.projectId, env)
    // R8.x.3 / R8.x.11 / R8.x.13: Intake normalize → Execution (butler loop).
    const normalized = normalizeWechatInbound({
      fromUserId: body.fromUserId,
      content: body.content,
      ...(body.messageId ? { messageId: body.messageId } : {}),
      projectId: inboundProjectId,
      conversationId: body.conversationId,
    })
    if (!normalized.ok) {
      if (normalized.error.kind === "invalid_conversation_id") {
        return c.text(`invalid conversationId: ${normalized.error.reason}`, 400)
      }
      return c.text(normalized.error.reason, 400)
    }
    const { value } = normalized
    await wiring.eventBridge.appendConversationEvent({
      streamId: value.conversationId,
      eventId: `evt-${Date.now()}-wechat-${body.messageId ?? "no-msgid"}`,
      eventType: "ConversationStarted",
      correlationId: `corr-${Date.now()}-${value.subject}`,
      actor: { kind: "system", id: "wechat-forward" },
      event: {
        _tag: "ConversationStarted",
        projectId: value.projectId,
        content: value.content,
        fromUserId: value.subject,
      },
    })
    const loopResult = isWechatIntakeEnabled(env)
      ? await routeWechatIntake({
          wiring,
          conversationId: value.conversationId,
          content: value.content,
          fromUserId: value.subject,
          projectId: value.projectId,
          idempotencyKey: value.idempotencyKey,
          turnId: value.turnId,
          runTrigger: value.runTrigger,
          ...(inboundBudget ? { budget: inboundBudget } : {}),
          ...(options.memory === undefined ? {} : { memory: options.memory }),
          env,
          mcpBundle: wiring.mcp,
        })
      : await runButlerLoop({
          wiring,
          conversationId: value.conversationId,
          content: value.content,
          fromUserId: value.subject,
          projectId: value.projectId,
          idempotencyKey: value.idempotencyKey,
          turnId: value.turnId,
          runTrigger: value.runTrigger,
          ...(inboundBudget ? { budget: inboundBudget } : {}),
          ...(options.memory === undefined ? {} : { memory: options.memory }),
        })
    // B 方向 推 2: prepend "since you were last here" digest when owner
    // returns after a long idle. Slash replies skip this — they are
    // deterministic data views, not LLM prose, and don't need a preamble.
    // Phase 5 P0: a failure envelope must lead the reply — prepending the
    // "since you were last here" digest would bury the code the Owner needs
    // to report. Skip the digest for envelope replies.
    const isFailureEnvelope = /^\[E-[A-Z]+-\d+/.test(loopResult.reply)
    const { reply, digest: sessionDigest } = isFailureEnvelope
      ? { reply: loopResult.reply, digest: null }
      : maybePrependSessionDigest({
          reply: loopResult.reply,
          userId: value.subject,
          now: Date.now(),
          env,
        })
    const traces = sessionDigest
      ? [...loopResult.traces, "session-open-digest:shown"]
      : loopResult.traces
    // Capture snapshot for the *next* session-open digest computation.
    // D62 T1 (audit #1 F-02): mirror the slash-path fix from D61 T4 F-09 —
    // writeSessionStore failure (disk-full / EACCES) must not 500 the
    // primary inbound reply. Log for operators, return the bot's reply.
    try {
      await captureWechatSessionSnapshot({
        wiring,
        userId: value.subject,
        runResult: {
          traces: loopResult.traces,
          finalDecision: loopResult.finalDecision,
        },
        env,
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[routes] captureWechatSessionSnapshot (default path) failed:", err)
    }
    const audit = createAuditPresentationObserver({
      store: wiring.runtimeStore,
      conversationId: value.conversationId,
    })
    const presented = present(
      {
        kind: "chat",
        body: reply,
        correlationId: value.conversationId,
      },
      {
        observer: combinePresentationObservers(presentationObserver, audit) ?? presentationObserver,
        profile: presentationProfile,
      },
    )
    // P4：返回前等 audit 落地，避免与关闭中的存储竞争。
    await audit?.flush()
    return c.json(
      {
        conversationId: value.conversationId,
        turnId: value.turnId,
        reply: presented.parts.join(""),
        meta: {
          iterations: loopResult.iterations,
          toolCalls: loopResult.toolCalls,
          finalDecision: loopResult.finalDecision,
          traces,
        },
      },
      201,
    )
  })

  app.post("/v1/channel/inbound", async (c) => {
    if (!isChannelApiEnabled(process.env)) {
      return c.text("channel api disabled", 404)
    }
    // D63 T4 (audit #9 F-09): require per-channel shared secret at the
    // generic channel intake seam. The slack/telegram sibling routes
    // have their own per-channel signature verification (x-slack-signature
    // / X-Telegram-Bot-Api-Secret-Token, post-D62 FAIL-CLOSED). The
    // generic channel intake had only allowlist (now FAIL-CLOSED via
    // channel-config.ts:24), but allowlist is operator config — adding
    // a shared-secret header gives an additional authentication factor.
    // FAIL-CLOSED when env secret is unset.
    const expectedChannelSecret = (process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"] ?? "").trim()
    if (!expectedChannelSecret) {
      return c.text("channel inbound secret not configured", 401)
    }
    const headerChannelSecret = c.req.header("x-channel-inbound-secret") ?? ""
    // D73 SEC-004: timing-safe compare (was `!==`). Symmetric with the
    // D72-closed Telegram timing-safe path. Length-mismatch short-circuits
    // without throwing (timingSafeEqual throws on unequal length).
    const { safeCompareTrimmedSecrets } = await import("../lib/secure-compare.js")
    if (!safeCompareTrimmedSecrets(expectedChannelSecret, headerChannelSecret)) {
      return c.text("invalid channel inbound secret", 401)
    }
    const body = (await c.req.json().catch(() => null)) as null | {
      apiVersion?: string
      channelId?: string
      fromSubject?: string
      content?: string
      messageId?: string
      conversationId?: unknown
      /** Optional ordering hints for out-of-order webhook delivery. */
      sequence?: unknown
      occurredAtMs?: unknown
    }
    if (
      !body ||
      body.apiVersion !== "v1" ||
      typeof body.channelId !== "string" ||
      typeof body.fromSubject !== "string" ||
      typeof body.content !== "string"
    ) {
      return c.text("invalid body", 400)
    }
    try {
      const engine = resolveChannelEngine(process.env, body.channelId)
      const result = await handleChannelInbound({
        wiring,
        channelId: body.channelId,
        fromSubject: body.fromSubject,
        content: body.content,
        ...(body.messageId ? { messageId: body.messageId } : {}),
        conversationId: body.conversationId,
        ...(typeof body.sequence === "number" ? { sequence: body.sequence } : {}),
        ...(typeof body.occurredAtMs === "number" ? { occurredAtMs: body.occurredAtMs } : {}),
        engine,
        ...(butler === undefined ? {} : { butler }),
      })
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof ChannelInboundError) {
        return c.text(err.message, err.status as 400 | 403)
      }
      throw err
    }
  })
}

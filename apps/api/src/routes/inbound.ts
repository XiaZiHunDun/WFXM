/**
 * WeChat inbound + generic channel intake routes.
 *
 * M5: `/v1/wechat/inbound` now runs the butler runtime (path C). The legacy
 * path-A pipeline is kept behind `BUTLER_V5_LEGACY_INBOUND=1` as a
 * `/v1/wechat/legacy/inbound` test fixture — production never registers it.
 */
import type { Context, Hono } from "hono"
import { normalizeWechatInbound } from "@butler/runtime/intake/index.js"
import type { Wiring } from "../wiring.js"
import { isChannelApiEnabled, resolveChannelEngine } from "../channel-config.js"
import { ChannelInboundError, handleChannelInbound } from "../channel-inbound.js"
import type { ButlerRuntimeProvider } from "../butler-runtime-provider.js"
import { createButlerRuntimeProvider } from "../butler-runtime-provider.js"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import type { ButlerLoopResult } from "../wechat-inbound-butler.js"
import { runButlerLoop } from "../wechat-inbound-butler.js"
import {
  isWechatIntakeEnabled,
  resolveWechatShortcut,
  routeWechatIntake,
} from "../wechat-intake.js"
import { resolveWechatInboundProjectId } from "../wechat-active-project.js"
import { tryWechatInboundCommand } from "../wechat-inbound-commands.js"
import { captureWechatSessionSnapshot } from "../wechat-session-snapshot.js"
import { maybePrependSessionDigest } from "../wechat-session-digest.js"
import { envTruthy, requireInboundSharedSecret } from "../env-util.js"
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
import { handleButlerInboundHttp } from "./butler.js"

const presentationObserver = createPresentationObserver()

type InboundOptions = {
  readonly memory?: { readonly butler?: ButlerMemoryPort; readonly task?: TaskMemoryPort }
}

type InboundBody = {
  apiVersion?: string
  fromUserId?: string
  content?: string
  messageId?: string
  projectId?: string
  conversationId?: unknown
  /** Optional Run budget; only the legacy path consumes it. */
  budget?: unknown
  activeTaskId?: string
  approvalPayload?: string
}

function invalidBody(body: InboundBody | null): boolean {
  return !body || body.apiVersion !== "v1" || typeof body.fromUserId !== "string"
}

export function registerInboundRoutes(
  app: Hono,
  wiring: Wiring,
  butler?: ButlerRuntimeProvider,
  options: InboundOptions = {},
): void {
  const env = process.env
  const provider =
    butler ??
    createButlerRuntimeProvider(wiring, {
      env,
      ...(options.memory === undefined ? {} : { memory: options.memory }),
    })

  // Test fixture only: the legacy path-A pipeline, never registered in prod.
  if (envTruthy(env["BUTLER_V5_LEGACY_INBOUND"])) {
    registerLegacyWechatInboundRoute(app, wiring, options)
  }

  app.post("/v1/wechat/inbound", async (c) => {
    const denied = requireInboundSharedSecret(env, c.req.header("x-inbound-secret"))
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as InboundBody | null
    if (invalidBody(body)) return c.text("invalid body", 400)
    const parsed = body as InboundBody & { fromUserId: string; content: string }
    const presentationProfile = resolvePresentationProfile(
      c.req.header(PRESENTATION_PROFILE_HEADER),
    )
    const approvalPayload =
      typeof parsed.approvalPayload === "string" && parsed.approvalPayload.length > 0
        ? parsed.approvalPayload
        : undefined
    if (approvalPayload === undefined && typeof parsed.content !== "string") {
      return c.text("invalid body", 400)
    }

    // Slash commands stay deterministic and never reach the model.
    if (approvalPayload === undefined) {
      const slash = await tryWechatInboundCommand({
        wiring,
        fromUserId: parsed.fromUserId,
        content: parsed.content,
        env,
        mcpBundle: wiring.mcp,
      })
      if (slash) {
        return respondLoop({
          c,
          wiring,
          fromUserId: parsed.fromUserId,
          content: parsed.content,
          projectId: parsed.projectId,
          conversationId: parsed.conversationId,
          loop: slash,
          profile: presentationProfile,
          env,
        })
      }
    }

    const inboundProjectId = resolveWechatInboundProjectId(
      parsed.fromUserId,
      parsed.projectId,
      env,
    )
    const normalized = normalizeWechatInbound({
      fromUserId: parsed.fromUserId,
      content: parsed.content,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      projectId: inboundProjectId,
      conversationId: parsed.conversationId,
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
      eventId: `evt-${Date.now()}-wechat-${parsed.messageId ?? "no-msgid"}`,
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

    // Deterministic shortcuts (dev session / project switch / digest).
    const shortcut = await resolveWechatShortcut({
      wiring,
      content: value.content,
      fromUserId: value.subject,
      env,
      mcpBundle: wiring.mcp,
    })
    if (shortcut) {
      return respondLoop({
        c,
        wiring,
        fromUserId: value.subject,
        content: value.content,
        projectId: value.projectId,
        conversationId: value.conversationId,
        turnId: value.turnId,
        loop: shortcut,
        profile: presentationProfile,
        env,
      })
    }

    // Free-form turn: the shared C pipeline owns execution + presentation.
    return handleButlerInboundHttp(
      c,
      { wiring, provider, env },
      {
        shape: "legacy",
        turnId: value.turnId,
        profile: presentationProfile,
        transform: (result) => {
          const isFailureEnvelope = /^\[E-[A-Z]+-\d+/.test(result.reply)
          let next = result
          if (!isFailureEnvelope) {
            const { reply, digest } = maybePrependSessionDigest({
              reply: result.reply,
              userId: value.subject,
              now: Date.now(),
              env,
            })
            next = digest
              ? { ...result, reply, traces: [...result.traces, "session-open-digest:shown"] }
              : result
          }
          void captureWechatSessionSnapshot({
            wiring,
            userId: value.subject,
            runResult: {
              traces: next.traces,
              finalDecision: next.rule === undefined ? "Respond" : "Finish",
            },
            env,
          }).catch((err) => {
            // eslint-disable-next-line no-console -- operator log
            console.error("[routes] captureWechatSessionSnapshot (c entry) failed:", err)
          })
          return next
        },
      },
    )
  })

  registerChannelInboundRoute(app, wiring, butler)
}

/**
 * Shared response path for slash commands and deterministic shortcuts.
 * Keeps the historical `/v1/wechat/inbound` response shape.
 */
async function respondLoop(args: {
  readonly c: Context
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly projectId?: string
  readonly conversationId?: unknown
  readonly turnId?: string
  readonly loop: ButlerLoopResult
  readonly profile: ReturnType<typeof resolvePresentationProfile>
  readonly env: NodeJS.ProcessEnv
}): Promise<Response> {
  const normalized = normalizeWechatInbound({
    fromUserId: args.fromUserId,
    content: args.content,
    projectId: args.projectId,
    conversationId: args.conversationId,
  })
  if (!normalized.ok) {
    if (normalized.error.kind === "invalid_conversation_id") {
      return args.c.text(`invalid conversationId: ${normalized.error.reason}`, 400)
    }
    return args.c.text(normalized.error.reason, 400)
  }
  const { value } = normalized
  const isFailureEnvelope = /^\[E-[A-Z]+-\d+/.test(args.loop.reply)
  const { reply, digest } = isFailureEnvelope
    ? { reply: args.loop.reply, digest: null }
    : maybePrependSessionDigest({
        reply: args.loop.reply,
        userId: value.subject,
        now: Date.now(),
        env: args.env,
      })
  const traces = digest ? [...args.loop.traces, "session-open-digest:shown"] : args.loop.traces
  try {
    await captureWechatSessionSnapshot({
      wiring: args.wiring,
      userId: value.subject,
      runResult: { traces: args.loop.traces, finalDecision: args.loop.finalDecision },
      env: args.env,
    })
  } catch (err) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[routes] captureWechatSessionSnapshot failed:", err)
  }
  const audit = createAuditPresentationObserver({
    store: args.wiring.runtimeStore,
    conversationId: value.conversationId,
  })
  const presented = present(
    { kind: "chat", body: reply, correlationId: value.conversationId },
    {
      observer:
        combinePresentationObservers(presentationObserver, audit) ?? presentationObserver,
      profile: args.profile,
    },
  )
  await audit?.flush()
  return args.c.json(
    {
      conversationId: value.conversationId,
      turnId: args.turnId ?? value.turnId,
      reply: presented.parts.join(""),
      meta: {
        iterations: args.loop.iterations,
        toolCalls: args.loop.toolCalls,
        finalDecision: args.loop.finalDecision,
        traces,
      },
    },
    201,
  )
}

/**
 * Legacy A pipeline. Registered only when `BUTLER_V5_LEGACY_INBOUND=1`
 * (tests/acceptance). Production WeChat traffic never reaches this handler.
 */
function registerLegacyWechatInboundRoute(
  app: Hono,
  wiring: Wiring,
  options: InboundOptions,
): void {
  app.post("/v1/wechat/legacy/inbound", async (c) => {
    const denied = requireInboundSharedSecret(process.env, c.req.header("x-inbound-secret"))
    if (denied) return denied
    const body = (await c.req.json().catch(() => null)) as InboundBody | null
    if (invalidBody(body)) return c.text("invalid body", 400)
    const parsed = body as InboundBody & { fromUserId: string; content: string }
    const env = process.env
    const presentationProfile = resolvePresentationProfile(
      c.req.header(PRESENTATION_PROFILE_HEADER),
    )
    const inboundBudget =
      parsed.budget !== null && typeof parsed.budget === "object" && !Array.isArray(parsed.budget)
        ? (parsed.budget as Readonly<Record<string, unknown>>)
        : undefined
    const slash = await tryWechatInboundCommand({
      wiring,
      fromUserId: parsed.fromUserId,
      content: parsed.content,
      env,
      mcpBundle: wiring.mcp,
    })
    if (slash) {
      return respondLoop({
        c,
        wiring,
        fromUserId: parsed.fromUserId,
        content: parsed.content,
        projectId: parsed.projectId,
        conversationId: parsed.conversationId,
        loop: slash,
        profile: presentationProfile,
        env,
      })
    }
    const inboundProjectId = resolveWechatInboundProjectId(
      parsed.fromUserId,
      parsed.projectId,
      env,
    )
    const normalized = normalizeWechatInbound({
      fromUserId: parsed.fromUserId,
      content: parsed.content,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      projectId: inboundProjectId,
      conversationId: parsed.conversationId,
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
      eventId: `evt-${Date.now()}-wechat-${parsed.messageId ?? "no-msgid"}`,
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
    return respondLoop({
      c,
      wiring,
      fromUserId: value.subject,
      content: value.content,
      projectId: value.projectId,
      conversationId: value.conversationId,
      turnId: value.turnId,
      loop: loopResult,
      profile: presentationProfile,
      env,
    })
  })
}

function registerChannelInboundRoute(
  app: Hono,
  wiring: Wiring,
  butler?: ButlerRuntimeProvider,
): void {
  app.post("/v1/channel/inbound", async (c) => {
    if (!isChannelApiEnabled(process.env)) {
      return c.text("channel api disabled", 404)
    }
    const expectedChannelSecret = (process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"] ?? "").trim()
    if (!expectedChannelSecret) {
      return c.text("channel inbound secret not configured", 401)
    }
    const headerChannelSecret = c.req.header("x-channel-inbound-secret") ?? ""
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

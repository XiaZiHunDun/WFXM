/**
 * WeChat inbound + generic channel intake routes.
 *
 * `/v1/wechat/inbound` 运行 `ButlerRuntime`（C 入口）：路由只负责鉴权、
 * 归一化、会话快照与呈现，不直接驱动工具循环。
 */
import type { Hono } from "hono"
import { normalizeWechatInbound } from "@butler/runtime/intake/index.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { isChannelApiEnabled, resolveChannelEngine } from "../../wechat/channel-config.js"
import { ChannelInboundError, handleChannelInbound } from "../../wechat/channel-inbound.js"
import type { ButlerRuntimeProvider } from "../../butler/runtime-provider.js"
import { createButlerRuntimeProvider } from "../../butler/runtime-provider.js"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import { resolveWechatInboundProjectId } from "../../wechat/active-project.js"
import { captureWechatSessionSnapshot } from "../../wechat/session-snapshot.js"
import { maybePrependSessionDigest } from "../../wechat/session-digest.js"
import { requireInboundSharedSecret } from "../../bootstrap/env-util.js"
import { markChannelSeen } from "../../lib/channel-seen-ids.js"
import {
  PRESENTATION_PROFILE_HEADER,
  resolvePresentationProfile,
} from "../../butler/presentation-profile.js"
import { handleButlerInboundHttp } from "./butler.js"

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
    // Fast per-process cache only. With durable receipts a duplicate still
    // consults the receipt store below so the first response can be replayed;
    // without one, isolated legacy test assemblies retain the 204 behavior.
    const previouslySeen =
      parsed.messageId !== undefined && !markChannelSeen("wechat", parsed.messageId)
    if (previouslySeen && wiring.inboundReceiptStore === undefined) {
      return c.body(null, 204)
    }

    // Commands and deterministic shortcuts run inside the butler turn; the
    // route only authenticates, normalizes and forwards.
    const inboundProjectId = resolveWechatInboundProjectId(parsed.fromUserId, parsed.projectId, env)
    const normalized = normalizeWechatInbound({
      fromUserId: parsed.fromUserId,
      // 审批卡片回调可以不带正文；与 handleButlerInboundHttp 一致用「确认」占位，
      // 实际处理走 approvalPayload → resolveApproval → 任务审批，不经过文本规则。
      content: approvalPayload === undefined ? parsed.content : "确认",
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

    // Free-form turn: the shared C pipeline owns execution + presentation.
    return handleButlerInboundHttp(
      c,
      {
        wiring,
        provider,
        env,
        previouslySeen,
        onClaimed: async () => {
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
        },
      },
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
            // Deterministic commands are not runs: keep lastRunStatus=none.
            ...(next.route === "rule"
              ? {}
              : {
                  runResult: {
                    traces: next.traces,
                    finalDecision: "Respond",
                  },
                }),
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
    const { safeCompareTrimmedSecrets } = await import("../../lib/secure-compare.js")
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
    // Replay dedup before normalization/LLM work. messageId is the transport
    // identity; the content-fingerprint fallback still flows through normalize.
    if (body.messageId && !markChannelSeen(body.channelId, body.messageId)) {
      return c.body(null, 204)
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

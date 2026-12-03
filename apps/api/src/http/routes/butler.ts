/**
 * POST /v1/wechat/butler/inbound — entry point for the Butler Runtime.
 *
 * M5: this module also exports `handleButlerInboundHttp`, shared by the
 * legacy-compatible `/v1/wechat/inbound` route so both WeChat entry points
 * run the same C pipeline (auth → normalize → butler.handle → present).
 */
import type { Context, Hono } from "hono"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { ChannelPort } from "@butler/ports/core/channel.js"
import type { ChannelProfile } from "@butler/runtime/butler/presentation-pipeline.js"
import type { ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import { parseApprovalPayload } from "@butler/runtime/butler/approval-notice.js"
import { normalizeWechatInbound } from "@butler/runtime/intake/index.js"
import { handleButlerInbound } from "../../butler/inbound.js"
import type { ButlerAssembly } from "../../butler/assembly.js"
import { requireInboundSharedSecret } from "../../bootstrap/env-util.js"
import { parseProjectRoots } from "../../butler/projects.js"
import {
  createButlerRuntimeProvider,
  type ButlerRuntimeProvider,
} from "../../butler/runtime-provider.js"
import { resolveWechatInboundProjectId } from "../../wechat/active-project.js"
import type { Wiring } from "../../bootstrap/wiring.js"

export { parseProjectRoots }

export interface ButlerRoutesOptions {
  readonly env?: NodeJS.ProcessEnv
  /** agent-rag adapters; omitted when memory is not configured. */
  readonly memory?: {
    readonly butler?: ButlerMemoryPort
    readonly task?: TaskMemoryPort
  }
  /** Test seam: bypass env/model construction. */
  readonly createAssembly?: (
    wiring: Wiring,
    env: NodeJS.ProcessEnv,
  ) => ButlerAssembly | Promise<ButlerAssembly>
  /** Shared provider; one is created per route registration when omitted. */
  readonly provider?: ButlerRuntimeProvider
}

export interface ButlerInboundHttpDeps {
  readonly wiring: Wiring
  readonly provider: ButlerRuntimeProvider
  readonly env?: NodeJS.ProcessEnv
}

export interface ButlerInboundHttpOptions {
  /** `legacy` keeps `/v1/wechat/inbound`'s 201 {conversationId,turnId,reply,meta} shape. */
  readonly shape?: "butler" | "legacy"
  /** Intake turn id for the legacy response shape. */
  readonly turnId?: string
  /** Presentation profile (`x-presentation-profile`). */
  readonly profile?: ChannelProfile
  /** Applied before presentation (session digest). Traces may be extended. */
  readonly transform?: (result: ButlerTurnResult) => ButlerTurnResult
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toLlmTraceMeta(result: ButlerTurnResult): {
  readonly iterations: number
  readonly toolCalls: number
  readonly finalDecision: "Respond" | "Finish"
} {
  const iterations = result.traces.filter((trace) => trace.startsWith("agent:iteration:")).length
  const toolCalls = result.traces.filter((trace) => trace.startsWith("tool:")).length
  return {
    iterations: Math.max(result.route === "agent" ? 1 : 0, iterations),
    toolCalls,
    finalDecision: result.rule === undefined ? "Respond" : "Finish",
  }
}

/**
 * Shared C pipeline for both WeChat entries.
 *
 * Returns a Hono Response directly; callers that need preprocessing
 * (slash commands / intent shortcuts) run those first and only reach here
 * for the free-form turn.
 */
export async function handleButlerInboundHttp(
  c: Context,
  deps: ButlerInboundHttpDeps,
  options: ButlerInboundHttpOptions = {},
): Promise<Response> {
  const env = deps.env ?? process.env
  const denied = requireInboundSharedSecret(env, c.req.header("x-inbound-secret"))
  if (denied) return denied
  const body = (await c.req.json().catch(() => null)) as null | {
    apiVersion?: string
    fromUserId?: string
    content?: string
    messageId?: string
    projectId?: string
    conversationId?: unknown
    activeTaskId?: string
    approvalPayload?: string
    /** Accepted for gateway compatibility; the C runtime has no run budget. */
    budget?: unknown
  }
  if (!body || body.apiVersion !== "v1" || typeof body.fromUserId !== "string") {
    return c.text("invalid body", 400)
  }
  const approvalPayload =
    typeof body.approvalPayload === "string" && body.approvalPayload.length > 0
      ? body.approvalPayload
      : undefined
  if (
    approvalPayload !== undefined &&
    parseApprovalPayload({ payload: approvalPayload }) === null
  ) {
    return c.text(`invalid approvalPayload: ${approvalPayload}`, 400)
  }
  if (approvalPayload === undefined && typeof body.content !== "string") {
    return c.text("invalid body", 400)
  }

  const normalized = normalizeWechatInbound({
    fromUserId: body.fromUserId,
    content: approvalPayload === undefined ? (body.content as string) : "确认",
    ...(body.messageId ? { messageId: body.messageId } : {}),
    projectId: resolveWechatInboundProjectId(body.fromUserId, body.projectId, env),
    conversationId: body.conversationId,
  })
  if (!normalized.ok) {
    if (normalized.error.kind === "invalid_conversation_id") {
      return c.text(`invalid conversationId: ${normalized.error.reason}`, 400)
    }
    return c.text(normalized.error.reason, 400)
  }
  const inbound = normalized.value

  let runtime: ButlerAssembly
  try {
    runtime = await deps.provider.assembly()
  } catch (error) {
    return c.json({ error: `butler runtime unavailable: ${errorMessage(error)}` }, 503)
  }

  const channel: ChannelPort = {
    channelKind: "wechat",
    async sendText() {
      // Hono returns the reply in the response body; nothing to push.
      return { ok: true, messageId: null }
    },
  }

  try {
    deps.provider.rememberOwner(inbound.conversationId, {
      channelKind: "wechat",
      address: inbound.subject,
    })
    const outcome = await handleButlerInbound({
      butler: runtime.butler,
      channel,
      recipient: { address: inbound.subject, channelKind: "wechat" },
      input: {
        conversationId: inbound.conversationId,
        userId: inbound.subject,
        projectId: inbound.projectId,
        content: approvalPayload === undefined ? inbound.content : "",
        ...(approvalPayload === undefined ? {} : { approvalPayload }),
        ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
        ...(typeof body.activeTaskId === "string" ? { activeTaskId: body.activeTaskId } : {}),
      },
      runtimeStore: deps.wiring.runtimeStore,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      ...(options.transform === undefined ? {} : { transform: options.transform }),
    })
    const result = outcome.result
    if (options.shape === "legacy") {
      const meta = toLlmTraceMeta(result)
      return c.json(
        {
          conversationId: inbound.conversationId,
          ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
          reply: outcome.presented.parts.join(""),
          meta: {
            iterations: meta.iterations,
            toolCalls: meta.toolCalls,
            finalDecision: meta.finalDecision,
            traces: [...result.traces, "entry:c"],
          },
        },
        201,
      )
    }
    return c.json(
      {
        conversationId: inbound.conversationId,
        reply: outcome.presented.parts.join("\n"),
        route: result.route,
        ...(result.rule === undefined ? {} : { rule: result.rule }),
        ...(result.taskId === undefined ? {} : { taskId: result.taskId }),
        traces: result.traces,
        sent: outcome.sent,
        ...(outcome.sendError === undefined ? {} : { sendError: outcome.sendError }),
      },
      200,
    )
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 500)
  }
}

export function registerButlerRoutes(
  app: Hono,
  wiring: Wiring,
  options: ButlerRoutesOptions = {},
): void {
  const env = options.env ?? process.env
  const provider =
    options.provider ??
    createButlerRuntimeProvider(wiring, {
      env,
      ...(options.memory === undefined ? {} : { memory: options.memory }),
      ...(options.createAssembly === undefined ? {} : { createAssembly: options.createAssembly }),
    })

  app.post("/v1/wechat/butler/inbound", async (c) =>
    handleButlerInboundHttp(c, { wiring, provider, env }),
  )
}

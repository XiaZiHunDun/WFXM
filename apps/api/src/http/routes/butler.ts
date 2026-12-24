/**
 * POST /v1/wechat/butler/inbound — entry point for the Butler Runtime.
 *
 * M5: this module also exports `handleButlerInboundHttp`, shared by the
 * legacy-compatible `/v1/wechat/inbound` route so both WeChat entry points
 * run the same C pipeline (auth → normalize → butler.handle → present).
 */
import type { Context, Hono } from "hono"
import { planModelSupportsImages } from "@butler/adapters"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { ButlerContentPart } from "@butler/ports/core/butler-session.js"
import type { ChannelPort } from "@butler/ports/core/channel.js"
import type { ChannelProfile } from "@butler/runtime/butler/presentation-pipeline.js"
import type { ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import {
  hashInboundReceiptPart,
  type ClaimInboundReceiptResult,
  type InboundReceiptStore,
  type InboundResponseBody,
} from "@butler/persistence"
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
import { loadInboundImageData, type InboundAttachmentRef } from "../../wechat/attachment-service.js"
import type { Wiring } from "../../bootstrap/wiring.js"

export { parseProjectRoots }

/** 解析入站 `attachments` 字段；只接受带 id 的对象，其余忽略。 */
function parseInboundAttachments(raw: unknown): readonly InboundAttachmentRef[] {
  if (!Array.isArray(raw)) return []
  const out: InboundAttachmentRef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record["id"] === "string" ? record["id"].trim() : ""
    if (id === "") continue
    const mimeType = typeof record["mimeType"] === "string" ? record["mimeType"] : undefined
    const name = typeof record["name"] === "string" ? record["name"] : undefined
    out.push({
      id,
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(name === undefined ? {} : { name }),
    })
  }
  return out
}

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
  /** Omit only in isolated route unit tests; production wiring supplies it. */
  readonly receiptStore?: InboundReceiptStore
  readonly receiptChannel?: string
  /** Result of the legacy in-process dedupe cache for this delivery. */
  readonly previouslySeen?: boolean
  /** Enables fail-closed behavior for a Wiring constructed by makeWiring. */
  readonly requireReceiptStore?: boolean
  /** Called after a durable claim and before the turn executes. */
  readonly onClaimed?: () => Promise<void>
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

const RECEIPT_LEASE_MS = 10 * 60 * 1000
const RECEIPT_HEARTBEAT_MS = 60 * 1000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function replayResponse(
  c: Context,
  response: { readonly status: number; readonly body: InboundResponseBody },
): Response {
  const res = c.json(response.body, response.status as 200 | 201)
  res.headers.set("x-inbound-replayed", "true")
  return res
}

function processingResponse(c: Context, leaseUntil: Date | null): Response {
  return c.json(
    {
      error: "message is still processing",
      retryable: true,
      ...(leaseUntil === null ? {} : { leaseUntil: leaseUntil.toISOString() }),
    },
    409,
  )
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
    /**
     * 入站附件（图片理解直通）。元素形如 `{ id, mimeType?, name? }`，
     * 由 iLink poller 在媒体入库后附带。
     */
    attachments?: unknown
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
  const attachments = parseInboundAttachments(body.attachments)
  const receiptStore = deps.receiptStore ?? deps.wiring.inboundReceiptStore
  const receiptChannel = deps.receiptChannel ?? "wechat"
  const requireReceiptStore = deps.requireReceiptStore ?? deps.wiring.version === "v5"
  const messageId = inbound.messageId
  const requestHash = hashInboundReceiptPart({
    conversationId: inbound.conversationId,
    subject: inbound.subject,
    projectId: inbound.projectId ?? null,
    content: approvalPayload === undefined ? inbound.content : null,
    approvalPayload: approvalPayload ?? null,
    activeTaskId: typeof body.activeTaskId === "string" ? body.activeTaskId : null,
    attachments: attachments.map((attachment) => attachment.id),
    shape: options.shape ?? "butler",
  })
  let owner: string | null = null
  let heartbeat: ReturnType<typeof setInterval> | undefined

  const messageIdConflict = (): Response =>
    c.json(
      {
        error: "messageId was already used for a different request",
        code: "message_id_conflict",
      },
      409,
    )
  const replayCompleted = (completed: {
    readonly requestHash: string | null
    readonly status: number
    readonly body: InboundResponseBody
  }): Response => {
    if (completed.requestHash !== null && completed.requestHash !== requestHash) {
      return messageIdConflict()
    }
    return replayResponse(c, completed)
  }

  if (messageId !== undefined && receiptStore === undefined && requireReceiptStore) {
    return c.json({ error: "inbound receipt store is not configured" }, 503)
  }

  if (messageId !== undefined && receiptStore !== undefined) {
    try {
      let claim: ClaimInboundReceiptResult | undefined
      if (deps.previouslySeen === true) {
        const completed = await receiptStore.findCompleted({
          channel: receiptChannel,
          messageId,
        })
        if (completed !== null) return replayCompleted(completed)
      }
      if (claim === undefined) {
        claim = await receiptStore.claim({
          channel: receiptChannel,
          messageId,
          conversationId: inbound.conversationId,
          requestHash,
          owner: crypto.randomUUID(),
          leaseMs: RECEIPT_LEASE_MS,
        })
      }
      if (claim._tag === "completed") return replayCompleted(claim.response)
      if (claim._tag === "conflict") return messageIdConflict()
      if (claim._tag === "processing") return processingResponse(c, claim.leaseUntil)
      owner = claim.owner
      heartbeat = setInterval(() => {
        if (owner === null) return
        void receiptStore
          .heartbeat({
            channel: receiptChannel,
            messageId,
            owner,
            leaseMs: RECEIPT_LEASE_MS,
          })
          .then((alive) => {
            if (!alive && heartbeat !== undefined) clearInterval(heartbeat)
          })
          .catch(() => {
            // The next heartbeat or completion will observe the DB failure.
          })
      }, RECEIPT_HEARTBEAT_MS)
      heartbeat.unref()
    } catch (error) {
      return c.json(
        { error: `inbound receipt unavailable: ${errorMessage(error)}`, retryable: true },
        503,
      )
    }
  }

  const releaseFailed = async (): Promise<void> => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    if (messageId === undefined || receiptStore === undefined || owner === null) return
    const failedOwner = owner
    owner = null
    try {
      await receiptStore.fail({ channel: receiptChannel, messageId, owner: failedOwner })
    } catch {
      // Let the lease expire; a later delivery can then reclaim the attempt.
    }
  }

  try {
    await deps.onClaimed?.()

    let runtime: ButlerAssembly
    try {
      runtime = await deps.provider.assembly()
    } catch (error) {
      await releaseFailed()
      return c.json({ error: `butler runtime unavailable: ${errorMessage(error)}` }, 503)
    }

    const channel: ChannelPort = {
      channelKind: "wechat",
      async sendText() {
        // Hono returns the reply in the response body; nothing to push.
        return { ok: true, messageId: null }
      },
    }

    deps.provider.rememberOwner(inbound.conversationId, {
      channelKind: "wechat",
      address: inbound.subject,
    })
    // 管家层主模型能直读图片时，把当前轮图片作为多模态块一起发送；
    // 不支持视觉的主模型（如 DeepSeek 文本通道）继续走 image_understand 工具。
    const directImages =
      approvalPayload === undefined && planModelSupportsImages(env)
        ? await loadInboundImageData({
            service: deps.wiring.attachmentService,
            attachments,
            env,
          })
        : []
    const contentParts: readonly ButlerContentPart[] | undefined =
      directImages.length === 0
        ? undefined
        : [
            ...(inbound.content.trim() === ""
              ? []
              : [{ type: "text" as const, text: inbound.content }]),
            ...directImages.map((image) => ({
              type: "image" as const,
              mimeType: image.mimeType,
              data: image.data,
            })),
          ]
    const outcome = await handleButlerInbound({
      butler: runtime.butler,
      channel,
      recipient: { address: inbound.subject, channelKind: "wechat" },
      input: {
        conversationId: inbound.conversationId,
        userId: inbound.subject,
        projectId: inbound.projectId,
        content: approvalPayload === undefined ? inbound.content : "",
        ...(contentParts === undefined ? {} : { contentParts }),
        ...(approvalPayload === undefined ? {} : { approvalPayload }),
        ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
        ...(typeof body.activeTaskId === "string" ? { activeTaskId: body.activeTaskId } : {}),
      },
      runtimeStore: deps.wiring.runtimeStore,
      ...(options.profile === undefined ? {} : { profile: options.profile }),
      ...(options.transform === undefined ? {} : { transform: options.transform }),
    })
    const result = outcome.result
    let status: 200 | 201
    let responseBody: InboundResponseBody
    if (options.shape === "legacy") {
      const meta = toLlmTraceMeta(result)
      status = 201
      responseBody = {
        conversationId: inbound.conversationId,
        ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
        // 与非 legacy 形状一致：行边界分段必须以换行拼回，否则表格行/句子粘连。
        reply: outcome.presented.parts.join("\n"),
        meta: {
          iterations: meta.iterations,
          toolCalls: meta.toolCalls,
          finalDecision: meta.finalDecision,
          traces: [...result.traces, "entry:c"],
        },
      }
    } else {
      status = 200
      responseBody = {
        conversationId: inbound.conversationId,
        reply: outcome.presented.parts.join("\n"),
        route: result.route,
        ...(result.rule === undefined ? {} : { rule: result.rule }),
        ...(result.taskId === undefined ? {} : { taskId: result.taskId }),
        traces: result.traces,
        sent: outcome.sent,
        ...(outcome.sendError === undefined ? {} : { sendError: outcome.sendError }),
      }
    }

    if (messageId !== undefined && receiptStore !== undefined && owner !== null) {
      const currentOwner = owner
      const saved = await receiptStore.complete({
        channel: receiptChannel,
        messageId,
        owner: currentOwner,
        responseStatus: status,
        responseBody,
        route: result.route,
      })
      if (!saved) {
        if (heartbeat !== undefined) clearInterval(heartbeat)
        owner = null
        return c.json(
          { error: "inbound receipt lease lost before completion", retryable: true },
          409,
        )
      }
      owner = null
    }
    if (heartbeat !== undefined) clearInterval(heartbeat)
    return c.json(responseBody, status)
  } catch (error) {
    await releaseFailed()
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

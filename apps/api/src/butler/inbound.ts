/**
 * Butler Runtime inbound glue for the channel adapters.
 *
 * Keeps the legacy `runButlerLoop` pipeline untouched: the composition root
 * injects a `ButlerRuntime`, this module maps an inbound message (or an
 * interactive-card callback) onto it and delivers the reply through the
 * existing ChannelPort.
 */
import type { ButlerRuntime, ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import { parseApprovalPayload } from "@butler/runtime/butler/approval-notice.js"
import type {
  PresentedMessage,
  ChannelProfile,
} from "@butler/runtime/butler/presentation-pipeline.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { presentOutbound } from "./presentation-outbound.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { ChannelPort, ChannelRecipient } from "@butler/ports/core/channel.js"

export interface ButlerInboundInput {
  readonly conversationId: string
  readonly userId: string
  readonly projectId?: string
  readonly content: string
  /** Task awaiting approval in this conversation; enables 确认 / 拒绝 rules. */
  readonly activeTaskId?: string
  /** Inbound message id, used for idempotent task dispatch. */
  readonly messageId?: string
  /** Card button payload (`approve:<taskId>` / `reject:<taskId>`). */
  readonly approvalPayload?: string
}

export interface ButlerInboundResult {
  readonly result: ButlerTurnResult
  /** 已按渠道 profile 呈现并切分的回复，调用方直接使用。 */
  readonly presented: PresentedMessage
  readonly sent: boolean
  readonly sendError?: string
}

interface ButlerSendResult {
  readonly presented: PresentedMessage
  readonly sent: boolean
  readonly sendError?: string
}

export interface TaskSettledPushInput<TOwner = string> {
  readonly owner: TOwner
  readonly text: string
}

export type TaskSettledPushResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** Owner-facing copy for a detached task that finished without a prompt. */
export function formatTaskSettledNotice(ref: ButlerTaskRef): string {
  if (ref.status === "paused" || ref.status === "running") return ""
  const failed = ref.status === "failed"
  const header = failed ? "【任务失败】" : "【任务完成】"
  const title = ref.summary?.trim().slice(0, 120) ?? ""
  const detail = (failed ? ref.error : ref.lastReply)?.trim().slice(0, 400) ?? ""
  const files = ref.changedFiles?.filter((file) => file.trim().length > 0) ?? []
  const shown = files.slice(0, 8)
  const changes =
    files.length === 0
      ? []
      : [
          `改动：${shown.join("、")}${
            files.length > shown.length ? ` 等 ${files.length} 个文件` : ""
          }`,
        ]
  return [
    `${header}项目 ${ref.projectId} · 任务 ${ref.taskId.slice(0, 8)}${title ? ` ${title}` : ""}`,
    ...changes,
    ...(detail.length === 0 ? [] : [failed ? `原因：${detail}` : `结果：${detail}`]),
  ].join("\n")
}

/**
 * Turns detached-task settle events into one push. Missing owner mapping or a
 * task that already carries no notice is skipped rather than guessed.
 */
export function createTaskSettledNotifier<TOwner = string>(args: {
  readonly approvalNotice: (taskId: string) => Promise<{ readonly text: string } | null>
  readonly resolveOwner: (conversationId: string) => TOwner | undefined
  readonly push: (input: TaskSettledPushInput<TOwner>) => Promise<TaskSettledPushResult>
  readonly runtimeStore?: RuntimeStore | null
  readonly logger?: { warn(message: string, extra?: unknown): void }
}): (ref: ButlerTaskRef) => Promise<void> {
  const logger = args.logger ?? {
    warn: (message: string, extra?: unknown) => {
      // eslint-disable-next-line no-console -- operator-facing warning
      console.warn(message, extra ?? "")
    },
  }
  return async (ref: ButlerTaskRef): Promise<void> => {
    const conversationId = ref.conversationId
    if (conversationId === undefined) return
    // Structured report: progress/dropped are intentionally silent.
    if (ref.outcome === "progress" || ref.outcome === "dropped") return
    const owner = args.resolveOwner(conversationId)
    if (owner === undefined) return
    if (typeof owner === "string" && owner.trim().length === 0) return
    const notice = ref.status === "paused" ? await args.approvalNotice(ref.taskId) : null
    const text = (notice?.text ?? formatTaskSettledNotice(ref)).trim()
    if (text.length === 0) return
    const kind =
      ref.outcome === "blocked" || ref.status === "paused"
        ? "confirm"
        : ref.outcome === "failed" || ref.status === "failed"
          ? "failure"
          : "result"
    const presentation = presentOutbound({
      raw: { kind, body: text, correlationId: ref.taskId },
      conversationId,
      store: args.runtimeStore ?? null,
    })
    try {
      const result = await args.push({
        owner,
        text: presentation.message.parts.join("\n"),
      })
      if (!result.ok) logger.warn(`[butler] ${ref.taskId} proactive push failed`, result.reason)
    } catch (error) {
      logger.warn(`[butler] ${ref.taskId} proactive push threw`, error)
    } finally {
      await presentation.flush()
    }
  }
}

export async function handleButlerInbound(args: {
  readonly butler: ButlerRuntime
  readonly channel: ChannelPort
  readonly recipient: ChannelRecipient
  readonly input: ButlerInboundInput
  /** P4/M1：用于呈现 audit；缺省时只写 stderr 指标。 */
  readonly runtimeStore?: RuntimeStore | null
  /** 渠道呈现 profile（A 入口的 `x-presentation-profile`）。 */
  readonly profile?: ChannelProfile
  /** 呈现前装饰回复（如 session-open digest），可追加 traces。 */
  readonly transform?: (result: ButlerTurnResult) => ButlerTurnResult
}): Promise<ButlerInboundResult> {
  const { butler, channel, recipient, input } = args
  const raw = input.approvalPayload
    ? await resolveApproval(butler, input)
    : await butler.handle({
        conversationId: input.conversationId,
        userId: input.userId,
        ...(input.projectId === undefined
          ? {}
          : { projectId: input.projectId, projectAuthoritative: true }),
        content: input.content,
        ...(input.activeTaskId === undefined ? {} : { activeTaskId: input.activeTaskId }),
        ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      })
  const result = args.transform === undefined ? raw : args.transform(raw)

  const delivery = await deliver(
    channel,
    recipient,
    result.reply,
    input.conversationId,
    args.runtimeStore ?? null,
    args.profile,
  )
  // Project memory on a cadence; a slow or failing summary never blocks the reply.
  void butler.summarizeIfDue(input.conversationId).catch(() => undefined)
  return {
    result,
    presented: delivery.presented,
    ...(delivery.sent ? { sent: true } : { sent: false }),
    ...(delivery.sendError === undefined ? {} : { sendError: delivery.sendError }),
  }
}

async function resolveApproval(
  butler: ButlerRuntime,
  input: ButlerInboundInput,
): Promise<ButlerTurnResult> {
  const intent = parseApprovalPayload({
    ...(input.approvalPayload === undefined ? {} : { payload: input.approvalPayload }),
    ...(input.activeTaskId === undefined ? {} : { activeTaskId: input.activeTaskId }),
  })
  if (!intent) {
    throw new Error(`invalid approval payload: ${input.approvalPayload ?? ""}`)
  }
  return butler.handleApprovalCallback({
    conversationId: input.conversationId,
    userId: input.userId,
    taskId: intent.taskId,
    approved: intent.approved,
  })
}

async function deliver(
  channel: ChannelPort,
  recipient: ChannelRecipient,
  content: string,
  correlationId: string,
  runtimeStore: RuntimeStore | null,
  profile?: ChannelProfile,
): Promise<ButlerSendResult> {
  const presentation = presentOutbound({
    raw: { kind: "chat", body: content, correlationId },
    conversationId: correlationId,
    store: runtimeStore,
    ...(profile === undefined ? {} : { profile }),
  })
  const { parts } = presentation.message
  try {
    if (parts.length === 0) {
      return { presented: presentation.message, sent: false, sendError: "empty reply" }
    }
    for (const part of parts) {
      const sent = await channel.sendText({ recipient, content: part })
      if (!sent.ok) {
        return { presented: presentation.message, sent: false, sendError: sent.reason }
      }
    }
    return { presented: presentation.message, sent: true }
  } catch (error) {
    return {
      presented: presentation.message,
      sent: false,
      sendError: error instanceof Error ? error.message : String(error),
    }
  } finally {
    await presentation.flush()
  }
}

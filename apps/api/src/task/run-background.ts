import { runTaskGoal } from "./run.js"
import { envTruthy } from "../bootstrap/env-util.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { safeOwnerError } from "../http/safe-owner-error.js"
import {
  createNotifyObservation,
  formatTaskRunCompletionNotifyAsync,
  isRunNotifyEnabled,
  sendWechatProactiveNotify,
  taskRunDeliveryKey,
} from "../wechat/run-notify.js"
import { createLlmOutboundSummarizer } from "../butler/outbound-summarizer.js"
import { createDeliveryLedger } from "../butler/presentation-audit.js"
import { resolveErrorCode } from "@butler/domain/observability/error-codes.js"

/** Background /运行 when 1 or when run notify is enabled. */
export function isTaskRunAsyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_TASK_RUN_ASYNC"]) || isRunNotifyEnabled(env)
}

const inFlight = new Set<string>()

export function scheduleBackgroundTaskRun(args: {
  readonly wiring: Wiring
  readonly taskId: string
  readonly subject: string
  readonly title: string
  readonly projectId?: string
  readonly env?: NodeJS.ProcessEnv
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (inFlight.has(args.taskId)) {
    return { ok: false, reason: "该待办已在后台运行中" }
  }
  inFlight.add(args.taskId)
  const env = args.env ?? process.env
  void (async () => {
    const task = await args.wiring.taskStore?.get(args.taskId).catch(() => null)
    const conversationId = task?.conversationId ?? null
    const summarizer = createLlmOutboundSummarizer({ env })
    const observation = createNotifyObservation(args.wiring.runtimeStore)
    const ledger = createDeliveryLedger(args.wiring.runtimeStore)
    const notifyOptions = {
      observer: observation.observer,
      ...(summarizer === undefined ? {} : { summarizer }),
    }
    try {
      const result = await runTaskGoal({
        wiring: args.wiring,
        taskId: args.taskId,
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
        env,
      })
      const okText = await formatTaskRunCompletionNotifyAsync(
        {
          taskId: args.taskId,
          title: args.title,
          decision: result.loop.finalDecision,
          reply: result.loop.reply,
          ok: true,
        },
        notifyOptions,
      )
      if (isRunNotifyEnabled(env)) {
        await sendWechatProactiveNotify({
          to: args.subject,
          text: okText,
          env,
          deliveryKey: taskRunDeliveryKey({
            taskId: args.taskId,
            ok: true,
            revision: result.task.updatedAt,
          }),
          ...(ledger === null ? {} : { ledger }),
        })
      }
      await appendTaskSettledEvent(args.wiring, conversationId, okText)
    } catch (err) {
      const code = resolveErrorCode(err)
      // Phase 1 手机端异常定位：任务失败也留一个可抄写的问题编号。
      const recorded = await args.wiring.incidentService?.record({
        stage: "task",
        errorCode: code,
        taskId: args.taskId,
        subject: args.subject,
        conversationId,
        summary: "任务执行失败",
        detail: { reasonCode: code },
      })
      const failedBody = await formatTaskRunCompletionNotifyAsync(
        {
          taskId: args.taskId,
          title: args.title,
          decision: "Error",
          // D62 T1 (audit #3 F-11): replace raw err.message with safe
          // fallback in the notify path. Full error logged to stderr
          // via safeOwnerError. Owner sees Chinese reason + taskId,
          // not DB/network internals.
          reply: safeOwnerError(err, "运行失败，请稍后重试", {
            operation: "background-task-run",
            taskId: args.taskId,
          }),
          ok: false,
        },
        notifyOptions,
      )
      const failedText =
        recorded === undefined
          ? failedBody
          : `问题编号：${recorded.incidentId}\n${failedBody}`
      if (isRunNotifyEnabled(env)) {
        await sendWechatProactiveNotify({
          to: args.subject,
          text: failedText,
          env,
          deliveryKey: taskRunDeliveryKey({ taskId: args.taskId, ok: false }),
          ...(ledger === null ? {} : { ledger }),
        })
      }
      await appendTaskSettledEvent(args.wiring, conversationId, failedText)
    } finally {
      await observation.flush()
      inFlight.delete(args.taskId)
    }
  })()
  return { ok: true }
}

/** 任务完成后把结果写回会话事件流，WS 订阅者据此收到子代理推送。 */
export async function appendTaskSettledEvent(
  wiring: Wiring,
  conversationId: string | null,
  text: string,
): Promise<void> {
  if (conversationId === null || conversationId.trim() === "" || text.trim() === "") return
  try {
    await wiring.eventBridge.appendConversationEvent({
      streamId: conversationId,
      eventId: crypto.randomUUID(),
      eventType: "AssistantMessageProduced",
      correlationId: crypto.randomUUID(),
      actor: { kind: "system", id: "task-run" },
      event: { _tag: "AssistantMessageProduced", content: text },
    })
  } catch {
    // 推送事件是旁路能力，失败不影响任务结果与通知。
  }
}

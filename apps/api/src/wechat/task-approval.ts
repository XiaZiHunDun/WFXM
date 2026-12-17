/**
 * M2 — 把微信「确认/拒绝」路由到任务层（PiTaskRunner）。
 *
 * legacy 任务的审批原本写在 runtimeStore 的 waiting step 里；切到 pi 后
 * `pendingStep` 只存在于任务层会话。这里按 conversationId + projectId="task"
 * 找回唯一的暂停任务，转发 approve/deny，并校验任务归属。
 */
import type { ButlerLoopResult } from "./loop-result.js"
import { resolveTaskLayerPort } from "../task/layer.js"
import type { Wiring } from "../bootstrap/wiring.js"
import type { InlineApprovalIntent } from "@butler/runtime/inline-approval-intent.js"
import { ButlerTaskAdmissionError, type ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import { formatTaskSettledNotice } from "../butler/inbound.js"
import { appendTaskSettledEvent } from "../task/run-background.js"
import { advanceProcedureAfterApproval } from "../task/run.js"
import { parseCsvIds } from "./ilink-config.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import { isRunNotifyEnabled, sendWechatProactiveNotify, taskRunDeliveryKey } from "./run-notify.js"

function reply(text: string, trace: string): ButlerLoopResult {
  return {
    reply: text,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: [trace],
  }
}

export async function tryPiTaskApproval(args: {
  readonly wiring: Wiring
  readonly conversationId: string
  readonly fromUserId: string
  readonly intent: InlineApprovalIntent
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  const env = args.env ?? process.env
  let port: Awaited<ReturnType<typeof resolveTaskLayerPort>>
  try {
    port = await resolveTaskLayerPort()
  } catch {
    // 任务层尚未就绪时交回 legacy 审批，不能阻断「确认」。
    return null
  }
  if (port === null || port.approve === undefined) return null

  let refs: Awaited<ReturnType<typeof port.list>>
  try {
    // 项目切换后 conversationId 会变（c-<project>-<user>），所以按全量暂停
    // 任务找回，再用 owner 归属过滤；旧任务无 userId 时仍可精确匹配会话。
    refs = await port.list()
  } catch {
    return null
  }
  const paused = refs.filter(
    (ref) =>
      ref.status === "paused" &&
      (ref.conversationId === args.conversationId ||
        (ref.userId !== undefined && ref.userId === args.fromUserId)),
  )
  if (paused.length === 0) return null
  if (paused.length > 1) {
    return reply(
      "当前对话有多个待确认的任务。请说「任务列表」查看，或先处理其中一个。",
      "pi-approval: ambiguous paused tasks",
    )
  }
  const ref = paused[0]
  if (ref === undefined) return null

  const task = await args.wiring.taskStore?.get(ref.taskId)
  if (task) {
    const ownerSubject = resolveOwnerSubject(env, args.fromUserId)
    const subjectMatches =
      task.subject === args.fromUserId ||
      (task.subject === "owner" &&
        (args.fromUserId === ownerSubject ||
          parseCsvIds(env["BUTLER_OWNER_WECHAT_ID"]).includes(args.fromUserId)))
    if (!subjectMatches) return null
  } else if (ref.userId !== undefined) {
    // pi-native /new tasks have no relational todo row. Their persisted owner
    // is still mandatory; conversation-only matching applies to old sessions.
    if (ref.userId !== args.fromUserId) return null
  } else if (ref.conversationId !== args.conversationId) {
    return null
  }

  const approved = args.intent === "approve"
  let result: Awaited<ReturnType<typeof port.approve>>
  try {
    result = await port.approve(ref.taskId, approved)
  } catch (error) {
    if (error instanceof ButlerTaskAdmissionError) {
      const text =
        error.reason === "project-busy"
          ? `项目 ${error.projectId} 已有任务在执行，等它完成后再确认。`
          : "当前并行任务已达上限，请等已有任务完成后再确认。"
      return reply(text, `pi-approval: admission ${ref.taskId}`)
    }
    return reply("任务执行失败，请稍后重试。", `pi-approval: approve threw ${ref.taskId}`)
  }
  if (result === null) {
    return reply("任务状态已变化，请说「任务列表」查看。", "pi-approval: approve returned null")
  }

  const outcome = result.approvalOutcome
  if (outcome === "expired") {
    return reply("审批已过期，本步未执行。", `pi-approval: expired ${ref.taskId}`)
  }
  if (outcome === "duplicate") {
    if (result.status === "paused" && result.pending === undefined) {
      return reply(
        "任务当前处于暂停状态，没有待确认步骤；请发送「继续」或「重试」恢复。",
        `pi-approval: not-pending ${ref.taskId}`,
      )
    }
    return reply("该操作已处理，无需重复审批。", `pi-approval: duplicate ${ref.taskId}`)
  }
  if (!approved) {
    return reply("已拒绝，任务已停止。", `pi-approval: denied ${ref.taskId}`)
  }
  if (result.status === "closed" || result.status === "idle") {
    let procedureAdvanced = false
    try {
      procedureAdvanced = await advanceProcedureAfterApproval({ wiring: args.wiring, ref: result })
    } catch {
      return reply(
        `${result.lastReply ?? "任务已执行完成。"}\n\n注意：执行已完成，但待办步骤同步失败，请查看任务列表。`,
        `pi-approval: approved ${ref.taskId} procedure sync failed`,
      )
    }
    await pushSettled(result, args)
    return reply(
      result.lastReply ??
        (procedureAdvanced ? "已确认，任务执行完成并推进待办步骤。" : "已确认，任务执行完成。"),
      `pi-approval: approved ${ref.taskId} closed`,
    )
  }
  if (result.status === "paused") {
    return reply(
      `已确认，任务还需要下一步确认：${result.pending?.reason ?? "继续执行需要审批"}。`,
      `pi-approval: approved ${ref.taskId} paused`,
    )
  }
  if (result.status === "failed") {
    await pushSettled(result, args)
    return reply(
      result.error ?? "已确认，但任务执行失败，请稍后重试。",
      `pi-approval: approved ${ref.taskId} failed`,
    )
  }
  return reply("已确认，任务已继续执行。", `pi-approval: approved ${ref.taskId}`)
}

/**
 * 暂停任务经「确认」恢复并结束后，补一次完成/失败推送与 WS 事件。
 * 后台 runner 在暂停时已返回，不会走到它自己的完成分支。
 */
async function pushSettled(
  ref: ButlerTaskRef,
  args: {
    readonly wiring: Wiring
    readonly conversationId: string
    readonly fromUserId: string
  },
): Promise<void> {
  const text = formatTaskSettledNotice(ref)
  if (text.trim() === "") return
  const env = process.env
  if (isRunNotifyEnabled(env)) {
    try {
      await sendWechatProactiveNotify({
        to: args.fromUserId,
        text,
        env,
        deliveryKey: taskRunDeliveryKey({
          taskId: ref.taskId,
          ok: ref.status !== "failed",
          revision: Date.now(),
        }),
      })
    } catch {
      // 主动推送失败不影响审批结果返回
    }
  }
  await appendTaskSettledEvent(args.wiring, args.conversationId, text)
}

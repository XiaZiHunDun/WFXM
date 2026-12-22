/**
 * Approval notices and card callbacks.
 *
 * Transport-neutral: the WeChat adapter renders `text` for a plain message and
 * may map `actions[].payload` onto interactive-card buttons. Both directions
 * end up in `ButlerRuntime.handleApprovalCallback` via `parseApprovalPayload`.
 */
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import { sanitizeForWechat, toolActionLabel } from "./presentation.js"

export interface ButlerApprovalAction {
  readonly id: "approve" | "reject"
  readonly label: string
  /** Opaque string a card button sends back, e.g. `approve:task-1`. */
  readonly payload: string
}

export interface ButlerApprovalNotice {
  readonly taskId: string
  readonly title: string
  readonly text: string
  readonly actions: readonly ButlerApprovalAction[]
}

export interface ButlerApprovalIntent {
  readonly taskId: string
  readonly approved: boolean
}

const MAX_SUMMARY_CHARS = 120

/** 目标只保留首行摘要，避免同一任务多次审批时反复推送整段任务说明。 */
function summaryLine(summary: string | undefined): string {
  const sanitized = sanitizeForWechat(summary ?? "")
  const first =
    sanitized
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  return first.length <= MAX_SUMMARY_CHARS ? first : `${first.slice(0, MAX_SUMMARY_CHARS - 1)}…`
}

export function buildApprovalNotice(task: ButlerTaskRef): ButlerApprovalNotice | null {
  const pending = task.pending
  if (!pending || task.status !== "paused") return null

  const title = `任务 ${task.taskId} 需要确认`
  const summary = summaryLine(task.summary)
  const reason = sanitizeForWechat(pending.reason)
  const text = [
    title,
    ...(summary.length === 0 ? [] : [`目标：${summary}`]),
    `待执行：${toolActionLabel(pending.toolName)}`,
    ...(pending.preview === undefined || pending.preview.trim().length === 0
      ? []
      : [`预览：${sanitizeForWechat(pending.preview)}`]),
    ...(reason.length === 0 ? [] : [`原因：${reason}`]),
    "回复「确认」继续，或「拒绝」取消。",
  ].join("\n")

  return {
    taskId: task.taskId,
    title,
    text,
    actions: [
      { id: "approve", label: "确认", payload: `approve:${task.taskId}` },
      { id: "reject", label: "拒绝", payload: `reject:${task.taskId}` },
    ],
  }
}

export function approvalDecisionText(
  approved: boolean,
  taskId: string,
  notice: ButlerApprovalNotice | null,
): string {
  if (!approved) return `已拒绝 ${taskId} 的待执行步骤。`
  return notice !== null ? "已确认上一步，下一步仍需确认。" : `已确认，继续执行 ${taskId}。`
}

/** 已结算任务的统一结果块：成功带【任务完成】，失败带【任务失败】，便于客户端识别终态。 */
export function taskResultBlock(task: ButlerTaskRef): string {
  if (task.status === "paused" || task.status === "running" || task.status === "closed") return ""
  if (task.error && task.error.trim().length > 0) {
    return `\n【任务失败】\n原因：${task.error.trim()}`
  }
  const reply = task.lastReply?.trim() ?? ""
  return reply.length === 0 ? "" : `\n【任务完成】\n${reply}`
}

/** continue_task 的统一结果：closed 明确失败；其余带上结果块，避免只回“已继续”。 */
export function continueTaskOutcome(task: ButlerTaskRef): {
  readonly output: string
  readonly failed?: true
  readonly background?: true
} {
  if (task.status === "closed") {
    return { output: `任务 ${task.taskId} 已结束，不能继续；请新建任务。`, failed: true }
  }
  if (task.status === "paused") {
    const notice = buildApprovalNotice(task)
    return {
      output: `任务 ${task.taskId} 正在等待审批，请先确认或拒绝。${notice ? `\n\n${notice.text}` : ""}`,
    }
  }
  if (task.status === "running") {
    return {
      output: `任务 ${task.taskId} 已在后台继续执行，完成后我会主动通知你结果。`,
      background: true,
    }
  }
  return { output: `已继续任务 ${task.taskId}（${task.status}）。${taskResultBlock(task)}` }
}

/**
 * Parses a card callback payload (`approve:<taskId>` / `reject:<taskId>`) or a
 * bare action id together with the active task.
 */
export function parseApprovalPayload(input: {
  readonly payload?: string
  readonly action?: string
  readonly activeTaskId?: string
}): ButlerApprovalIntent | null {
  if (input.payload) {
    const match = /^(approve|reject):(.+)$/.exec(input.payload.trim())
    if (match) {
      return { taskId: match[2] as string, approved: match[1] === "approve" }
    }
  }
  if ((input.action === "approve" || input.action === "reject") && input.activeTaskId) {
    return { taskId: input.activeTaskId, approved: input.action === "approve" }
  }
  return null
}

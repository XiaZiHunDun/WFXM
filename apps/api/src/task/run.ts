import {
  advanceTaskAfterStep,
  defaultTaskConversationId,
  resolveTaskRunGoal,
  type TaskRecord,
} from "@butler/domain/knowledge/task-procedure.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { ButlerLoopResult } from "../wechat/loop-result.js"
import { resolveTaskLayerPort } from "./layer.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"

/** A turn that failed, expired or was rejected must never advance a procedure. */
export function isSuccessfulTaskSettlement(ref: ButlerTaskRef): boolean {
  if (ref.status === "failed" || ref.error) return false
  if (ref.approvalOutcome !== undefined && ref.approvalOutcome !== "approved") return false
  if (ref.status === "idle") return ref.outcome !== "dropped"
  return ref.status === "closed" && ref.outcome !== "dropped"
}

/** M2：pi 任务结果映射回管家循环结果，保持三个调用方的返回形状不变。 */
function loopFromTaskRef(ref: ButlerTaskRef): ButlerLoopResult {
  const reply =
    ref.status === "paused"
      ? `任务需要确认：${ref.pending?.reason ?? "下一步操作需要审批"}。回复「确认」继续，或「拒绝」取消。`
      : ref.status === "failed"
        ? (ref.error ?? "任务执行失败，请稍后重试。")
        : (ref.lastReply ?? "任务已执行完成。")
  const finalDecision =
    ref.status === "paused"
      ? "WaitForApproval"
      : ref.status === "closed" || ref.status === "idle"
        ? "Finish"
        : "Respond"
  return {
    reply,
    iterations: 1,
    toolCalls: 0,
    finalDecision,
    traces: [`pi-task:${ref.taskId}:${ref.status}`],
  }
}

export async function runTaskGoal(args: {
  readonly wiring: Wiring
  readonly taskId: string
  /** 业务项目 id；待办按创建时的项目运行，缺省才落到任务层 internal "task"。 */
  readonly projectId?: string
  readonly advance?: boolean
  readonly env?: NodeJS.ProcessEnv
}): Promise<{
  readonly task: TaskRecord
  readonly loop: ButlerLoopResult
  readonly goal: string
  readonly stepKey: string | null
}> {
  const tasks = args.wiring.taskStore
  const procedures = args.wiring.procedureStore
  if (!tasks) throw new Error("任务存储暂不可用")

  const task = await tasks.get(args.taskId)
  if (!task) throw new Error(`task not found: ${args.taskId}`)

  const procedure = task.procedureId && procedures ? await procedures.get(task.procedureId) : null
  const resolved = resolveTaskRunGoal(task, procedure)
  if (!resolved.ok) throw new Error(resolved.reason)

  const conversationId = task.conversationId ?? defaultTaskConversationId(task.id)
  const procedureAdvance =
    args.advance !== false && procedure && task.procedureId
      ? {
          procedureId: task.procedureId,
          stepIndex: task.procedureStepIndex ?? 0,
          taskUpdatedAt: task.updatedAt,
        }
      : undefined

  // M5: the task layer is the only execution path; the legacy loop shim is gone.
  const taskPort = await resolveTaskLayerPort()
  if (taskPort === null) throw new Error("任务层未接入")
  const ref = await taskPort.start({
    projectId: args.projectId ?? "task",
    goal: resolved.goal,
    conversationId,
    userId:
      task.subject === "owner"
        ? resolveOwnerSubject(args.env ?? process.env, task.subject)
        : task.subject,
    taskId: task.id,
    detached: false,
    notify: false,
    ...(procedureAdvance === undefined ? {} : { procedureAdvance }),
  })
  const loop = loopFromTaskRef(ref)
  let nextTask = task
  if (args.advance !== false && procedure && procedureAdvance && isSuccessfulTaskSettlement(ref)) {
    await advanceProcedureAfterApproval({
      wiring: args.wiring,
      ref: { ...ref, procedureAdvance },
    })
    nextTask = (await tasks.get(task.id)) ?? task
  }
  return { task: nextTask, loop, goal: resolved.goal, stepKey: resolved.stepKey }
}

/**
 * Advance a procedure task after an approval-resumed pi run closes. The
 * persisted pointer makes this a no-op for `advance:false`, duplicate approvals,
 * manually completed tasks, or a step that already moved while waiting.
 */
export async function advanceProcedureAfterApproval(args: {
  readonly wiring: Wiring
  readonly ref: ButlerTaskRef
}): Promise<boolean> {
  const pointer = args.ref.procedureAdvance
  const tasks = args.wiring.taskStore
  const procedures = args.wiring.procedureStore
  if (!pointer || !tasks || !procedures || !isSuccessfulTaskSettlement(args.ref)) return false
  const task = await tasks.get(args.ref.taskId)
  if (
    !task ||
    task.status !== "open" ||
    task.procedureId !== pointer.procedureId ||
    (task.procedureStepIndex ?? 0) !== pointer.stepIndex ||
    task.updatedAt !== pointer.taskUpdatedAt
  ) {
    return false
  }
  const procedure = await procedures.get(pointer.procedureId)
  if (!procedure) return false
  const advanced = advanceTaskAfterStep(task, procedure, Date.now())
  const next = {
    ...advanced,
    updatedAt: Math.max(advanced.updatedAt, pointer.taskUpdatedAt + 1),
  }
  if (tasks.compareAndAdvance) {
    return tasks.compareAndAdvance({
      next,
      expectedUpdatedAt: pointer.taskUpdatedAt,
      expectedProcedureId: pointer.procedureId,
      expectedStepIndex: pointer.stepIndex,
    })
  }
  await tasks.update(next)
  return true
}

/** Reconcile successful idle sessions after a crash before the host task update. */
export async function reconcileProcedureTasks(args: {
  readonly wiring: Wiring
  readonly records: readonly PiTaskSessionRecord[]
}): Promise<void> {
  for (const record of args.records) {
    if (
      record.status !== "idle" ||
      record.snapshot.lastTurn !== "completed" ||
      record.snapshot.lastError ||
      !record.snapshot.procedureAdvance
    ) {
      continue
    }
    try {
      await advanceProcedureAfterApproval({
        wiring: args.wiring,
        ref: {
          taskId: record.taskId,
          projectId: record.projectId,
          status: "idle",
          procedureAdvance: record.snapshot.procedureAdvance,
        },
      })
    } catch (error) {
      // eslint-disable-next-line no-console -- startup reconciliation must be visible
      console.warn(
        `[butler] procedure reconciliation failed for ${record.taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }
}

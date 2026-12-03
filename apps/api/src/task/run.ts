import {
  advanceTaskAfterStep,
  defaultTaskConversationId,
  resolveTaskRunGoal,
  type TaskRecord,
} from "@butler/domain/knowledge/task-procedure.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { ButlerLoopResult } from "../wechat/inbound-butler.js"
import { resolveTaskLayerPort } from "./layer.js"
import type { Wiring } from "../bootstrap/wiring.js"

/** M2：pi 任务结果映射回管家循环结果，保持三个调用方的返回形状不变。 */
function loopFromTaskRef(ref: ButlerTaskRef): ButlerLoopResult {
  const reply =
    ref.status === "paused"
      ? `任务需要确认：${ref.pending?.reason ?? "下一步操作需要审批"}。回复「确认」继续，或「拒绝」取消。`
      : ref.status === "failed"
        ? (ref.error ?? "任务执行失败，请稍后重试。")
        : (ref.lastReply ?? "任务已执行完成。")
  const finalDecision =
    ref.status === "paused" ? "WaitForApproval" : ref.status === "closed" ? "Finish" : "Respond"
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

  // M5: the task layer is the only execution path; the legacy loop shim is gone.
  const taskPort = await resolveTaskLayerPort()
  if (taskPort === null) throw new Error("任务层未接入")
  const ref = await taskPort.start({
    projectId: args.projectId ?? "task",
    goal: resolved.goal,
    conversationId,
    taskId: task.id,
    detached: false,
    notify: false,
  })
  const loop = loopFromTaskRef(ref)
  let nextTask = task
  if (args.advance !== false && procedure && ref.status === "closed") {
    nextTask = advanceTaskAfterStep(task, procedure, Date.now())
    await tasks.update(nextTask)
  }
  return { task: nextTask, loop, goal: resolved.goal, stepKey: resolved.stepKey }
}

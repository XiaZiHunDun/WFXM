import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"

/** Convert an orphaned running row without replaying its model/tool side effects. */
export function interruptedRunRecord(
  record: PiTaskSessionRecord,
  nowIso: string,
): PiTaskSessionRecord {
  const reason = "服务重启中断了该任务；未自动重放已执行操作。请检查工作区后发送新指令继续。"
  return {
    ...record,
    status: "failed",
    pendingStep: null,
    updatedAt: nowIso,
    snapshot: {
      ...record.snapshot,
      lastReply: reason,
      lastError: "interrupted_by_restart",
    },
  }
}

/**
 * pi 任务会话快照的序列化 / 校验。
 *
 * 从 `pi-task-runner.ts` 抽出：快照是跨进程恢复的边界，校验必须严格
 * （版本、角色、首条 system、toolResult 必须有 toolCallId）。
 */
import type { AgentMessage } from "@butler/pi-agent"
import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"

export const SNAPSHOT_VERSION = 1
const MESSAGE_ROLES = new Set(["system", "user", "assistant", "toolResult"])

export function nowIso(): string {
  return new Date().toISOString()
}

export function cloneMessages(messages: readonly AgentMessage[]): readonly unknown[] {
  return JSON.parse(JSON.stringify(messages)) as unknown[]
}

/**
 * Validate the persisted transcript before it is handed back to the Agent.
 * A corrupted or newer snapshot must fail loudly; silently resetting the
 * session would drop the conversation and re-run side effects.
 */
export function parseSnapshot(record: PiTaskSessionRecord): AgentMessage[] {
  const snapshot = record.snapshot
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error(`task ${record.taskId}: session snapshot is missing`)
  }
  if (snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error(
      `task ${record.taskId}: unsupported session snapshot version ${String(snapshot.version)}`,
    )
  }
  if (!Array.isArray(snapshot.messages)) {
    throw new Error(`task ${record.taskId}: session snapshot messages must be an array`)
  }
  const messages = JSON.parse(JSON.stringify(snapshot.messages)) as unknown[]
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object") {
      throw new Error(`task ${record.taskId}: invalid message at index ${index}`)
    }
    const role = (message as { role?: unknown }).role
    if (typeof role !== "string" || !MESSAGE_ROLES.has(role)) {
      throw new Error(
        `task ${record.taskId}: invalid message role at index ${index}: ${String(role)}`,
      )
    }
    if (index === 0 && role !== "system") {
      throw new Error(`task ${record.taskId}: first message must be a system message`)
    }
    if (
      role === "toolResult" &&
      typeof (message as { toolCallId?: unknown }).toolCallId !== "string"
    ) {
      throw new Error(`task ${record.taskId}: tool result at index ${index} has no toolCallId`)
    }
  }
  // pi-agent 在工具集变化时会插入额外的 system 消息声明 delta；
  // 快照允许多个 system 消息，只要求首条是 system。
  return messages as AgentMessage[]
}

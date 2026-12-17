/**
 * P4.1: task-level session contract for the pi-native task layer.
 *
 * The task layer is stateless: an Agent is rebuilt from a JSON snapshot on
 * every turn. The butler layer owns durability through this port and can swap
 * the in-memory store for the Drizzle-backed table.
 */

import type { ButlerProcedureAdvance } from "./butler-task.js"
import type { TaskMemoryTestResult } from "./task-memory.js"

export type PiTaskSessionStatus = "idle" | "running" | "paused" | "closed" | "failed"

/** A tool call that was blocked pending owner approval. */
export interface PiTaskPendingStep {
  readonly toolCallId: string
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly reason: string
  readonly requestedAt: string
  /**
   * Durable claim written before the approved tool runs. A second process that
   * sees this marker must not execute the same pending step again.
   */
  readonly decidedAt?: string
}

/**
 * JSON-serializable pi transcript. `messages` stays `unknown[]` here so the
 * port package does not depend on pi types; the runtime narrows it after
 * validating the snapshot.
 */
export interface PiTaskSessionSnapshot {
  readonly version: 1
  readonly systemPrompt: string
  readonly summary?: string
  readonly messages: readonly unknown[]
  /** Latest owner-facing reply, so status/list can report the outcome. */
  readonly lastReply?: string
  /** Failure reason when the latest turn failed. */
  readonly lastError?: string
  /** Conversation that owns the task; approvals are scoped to it. */
  readonly conversationId?: string
  /** Owner that created the task; lets approvals survive a project switch. */
  readonly userId?: string
  /** Parent task id when this session is a task-layer subagent. */
  readonly parentTaskId?: string
  /** Capability allowlist applied when the subagent session is reconstructed. */
  readonly capabilities?: readonly string[]
  /** Owner constraints persisted so follow-up turns keep the same bounds. */
  readonly constraints?: readonly string[]
  /** Exact host procedure step that may advance after approval closure. */
  readonly procedureAdvance?: ButlerProcedureAdvance
  /** Durable outcome of the latest turn, used by crash reconciliation. */
  readonly lastTurn?:
    "pending" | "completed" | "failed" | "waiting" | "not-executed" | "denied" | "cancelled"
  /**
   * Files changed by successful `write`/`edit` calls, accumulated across
   * turns. Relative paths win, absolute project paths are normalized by the
   * adapter before being shown to the owner.
   */
  readonly changedFiles?: readonly string[]
  /** P21 G1：最近一轮 trace（≤40 条），供 /status 与 task_log 排障。 */
  readonly lastTrace?: readonly string[]
  /** P21 G2：最近一轮测试命令结果摘要，随完成通知交付。 */
  readonly tests?: TaskMemoryTestResult
}

export interface PiTaskSessionRecord {
  readonly taskId: string
  readonly projectId: string
  readonly cwd: string
  readonly status: PiTaskSessionStatus
  readonly snapshot: PiTaskSessionSnapshot
  readonly pendingStep: PiTaskPendingStep | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PiTaskSessionStore {
  load(taskId: string): Promise<PiTaskSessionRecord | null>
  save(record: PiTaskSessionRecord): Promise<void>
  delete(taskId: string): Promise<void>
  /** Optional durable scan; enables /tasks and approval lookup after restarts. */
  list?(): Promise<readonly PiTaskSessionRecord[]>
  listByStatus?(status: PiTaskSessionStatus): Promise<readonly PiTaskSessionRecord[]>
}

/**
 * P4.2: butler -> task-layer dispatch port.
 *
 * The butler runtime routes work to the task layer through this port; it does
 * not know whether the task layer is pi-backed, another runtime, or a stub.
 * Approval decisions are forwarded here instead of re-implementing task state.
 */

import type { TaskMemoryTestResult } from "./task-memory.js"

export type ButlerTaskStatus = "idle" | "running" | "paused" | "failed" | "closed"

/**
 * P20：执行模式。`plan` / `read_only` 只做只读分析，任务层按能力收窄工具集
 * （不落写、不跑写命令），用于「先给方案」「先只读分析」这类要求。
 */
export type ButlerTaskMode = "execute" | "plan" | "read_only"

/** Cross-project task budget shared by the assembly, runner and adapter. */
export const DEFAULT_MAX_CONCURRENT_TASKS = 2

/** Why a task could not be admitted; lets the butler answer precisely. */
export type ButlerTaskAdmissionReason = "project-busy" | "global-limit"

/**
 * Admission is a synchronous, per-project decision made by the task adapter
 * before a turn starts. Rejection is explicit: a queued turn would be lost on
 * restart, so the owner is told to wait or switch projects instead.
 */
export class ButlerTaskAdmissionError extends Error {
  readonly code = "task-admission"

  constructor(
    readonly reason: ButlerTaskAdmissionReason,
    readonly projectId: string,
    readonly runningTaskId?: string,
  ) {
    super(`task admission rejected: ${reason} (${projectId})`)
    this.name = "ButlerTaskAdmissionError"
  }
}

/**
 * Structured task report (Phase 10). `status` is the lifecycle; `outcome`
 * tells the butler what to do with the result: push it, ask a question, or
 * stay quiet.
 */
export type ButlerTaskOutcome = "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped"

/** What the owner must confirm before the task can continue. */
export interface ButlerTaskPending {
  readonly toolName: string
  readonly reason: string
  readonly requestedAt?: string
  /** P13-C：给 owner 判断用的最小事实（命令/文件/行数）。 */
  readonly preview?: string
}

/** Optimistic host-step token for one /run invocation. */
export interface ButlerProcedureAdvance {
  readonly procedureId: string
  readonly stepIndex: number
  readonly taskUpdatedAt: number
}

/**
 * Result of forwarding an owner decision; only `approve()` returns it.
 * `duplicate` also covers a paused task with no pending approval step
 * (soft pause); callers distinguish it by `status === "paused"` + absent
 * `pending` and should point the owner at continue/retry instead.
 */
export type ButlerTaskApprovalOutcome = "approved" | "denied" | "expired" | "duplicate"

export interface ButlerTaskRef {
  readonly taskId: string
  readonly projectId: string
  /** Conversation that created the task; approvals are scoped to it. */
  readonly conversationId?: string
  /** Owner that created the task; lets approvals survive a project switch. */
  readonly userId?: string
  readonly status: ButlerTaskStatus
  outcome?: ButlerTaskOutcome
  readonly summary?: string
  readonly pending?: ButlerTaskPending
  /** Latest task reply, surfaced to the owner by status/list. */
  readonly lastReply?: string
  /** Failure reason of the latest turn, when status is failed. */
  readonly error?: string
  /** Exact host procedure step to advance after approval-triggered closure. */
  readonly procedureAdvance?: ButlerProcedureAdvance
  /**
   * Files written/edited by successful `write`/`edit` tool calls. Paths are
   * relative to the project root so completion notices stay readable.
   */
  readonly changedFiles?: readonly string[]
  /** P21 G1：最近一轮 trace（≤40 条），task_log / status 排障。 */
  readonly lastTrace?: readonly string[]
  /** P21 G2：最近一轮测试命令结果摘要，随完成通知交付。 */
  readonly tests?: TaskMemoryTestResult
  /**
   * Set by `approve()` so the butler can distinguish a real approval from an
   * expired or already-processed decision instead of claiming it ran.
   */
  readonly approvalOutcome?: ButlerTaskApprovalOutcome
}

export interface ButlerTaskPort {
  /**
   * Starts (or resumes) a task. Throws `ButlerTaskAdmissionError` when the
   * project already has an active task or the process-wide concurrency limit
   * is reached.
   */
  start(input: {
    readonly projectId: string
    readonly goal: string
    readonly conversationId?: string
    /** Owner that started the task; persisted for cross-project approvals. */
    readonly userId?: string
    /**
     * M2：用宿主侧的稳定 id（如 TaskRecord.id）对齐任务层会话，
     * 让审批/重试可以按同一个 id 找回 pi 任务。
     */
    readonly taskId?: string
    /**
     * Phase 10：同一条入站消息只创建一个任务。密钥由管家层按
     * conversationId + messageId 生成，适配器据此派生稳定的 taskId。
     */
    readonly idempotencyKey?: string
    /** 显式约束（来自用户原话），由任务层注入任务提示。 */
    readonly constraints?: readonly string[]
    /** P20：执行模式；缺省 execute。plan / read_only 只读分析，不落写。 */
    readonly mode?: ButlerTaskMode
    /** 单次覆盖 adapter 的 detached 默认值。 */
    readonly detached?: boolean
    /** detached 时是否触发 onSettled 通知；默认 true。 */
    readonly notify?: boolean
    /** Exact procedure step that may advance when this task closes. */
    readonly procedureAdvance?: ButlerProcedureAdvance
  }): Promise<ButlerTaskRef>
  status(taskId: string): Promise<ButlerTaskRef | null>
  list(projectId?: string): Promise<readonly ButlerTaskRef[]>
  /** Continue an existing task with a follow-up requirement. */
  continue?(
    taskId: string,
    goal: string,
    constraints?: readonly string[],
  ): Promise<ButlerTaskRef | null>
  /** Forward an owner approval decision for a paused task. */
  approve?(taskId: string, approved: boolean): Promise<ButlerTaskRef | null>
  /**
   * Re-runs a stopped task (failed / idle / paused without a pending step).
   * Returns null when the task is unknown or cannot be retried.
   */
  retry?(taskId: string): Promise<ButlerTaskRef | null>
  /**
   * 取消任务（P21 G4）：中止当前轮次回 `idle`（outcome `dropped`），保留转录，
   * 可 /continue 或 /retry。`close` 仍是管理性删除，二者语义分开。
   */
  cancel?(taskId: string): Promise<ButlerTaskRef | null>
}

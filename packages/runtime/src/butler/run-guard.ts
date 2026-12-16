/**
 * Phase 19-C：管家运行守卫。
 *
 * 这里搬的是 RunEngine 的**语义**，不是代码：
 *   - 同一会话已有在处理中的请求 → 拒绝并发入站（`ActiveMainRunConflict`）；
 *   - 同一条消息重复投递 → 重放上次回复（`CompletedMainRunReplay`）。
 *
 * 管家轨没有 Run 存储，守卫因此是进程内状态：单实例部署语义等价；
 * 多实例部署下最终一致性仍由渠道层 receipt 去重兜底。
 */

export type ButlerRunStatus = "queued" | "running" | "waiting_approval" | "waiting_external"

/**
 * 把内部运行态映射成主人能看懂的话术。
 * 主人永远看不到 `waiting_approval` 这类内部状态名。
 */
export function activeRunConflictReply(status: string): string {
  switch (status) {
    case "waiting_approval":
      return "当前对话仍有未完成的审批步骤。请回复「确认」或「拒绝」继续，或等待你之前的请求结束。"
    case "waiting_external":
      return "当前对话还有未完成的请求（正在等待外部回执），稍后再试即可。"
    default:
      return "当前对话还有未完成的请求，请稍后再发。"
  }
}

export class ButlerRunConflictError extends Error {
  readonly code = "run-conflict"

  constructor(readonly status: ButlerRunStatus) {
    super(`conversation already has an active run: ${status}`)
    this.name = "ButlerRunConflictError"
  }
}

export class ButlerRunReplayError extends Error {
  readonly code = "run-replay"

  constructor(readonly reply: string) {
    super("duplicate inbound replayed from the completed turn")
    this.name = "ButlerRunReplayError"
  }
}

export interface ButlerRunLease {
  /** 本轮成功结束：记录回复，供重复投递重放。 */
  complete(reply: string): void
  /** 本轮异常结束：释放并发占用，不记录可重放的回复。 */
  abort(): void
}

export type GuardedTurn =
  | { readonly kind: "start"; readonly lease: ButlerRunLease }
  | { readonly kind: "replay"; readonly reply: string; readonly traces: readonly string[] }
  | { readonly kind: "conflict"; readonly reply: string; readonly traces: readonly string[] }

export interface ButlerRunGuardOptions {
  /** 最多保留多少条已完成消息用于重放；0 表示不记录。 */
  readonly maxCompletedEntries?: number
  /** 重放窗口；过期后同一条消息会重新执行。 */
  readonly completedTtlMs?: number
  readonly clock?: () => number
}

const DEFAULT_MAX_COMPLETED_ENTRIES = 200
const DEFAULT_COMPLETED_TTL_MS = 10 * 60_000

/**
 * 并发 / 重放守卫。
 *
 * `beginTurn` 是同步判定：检查与占位发生在同一个事件循环 tick 内，
 * 两条几乎同时到达的消息不会都通过。
 */
export class ButlerRunGuard {
  private readonly active = new Map<string, ButlerRunStatus>()
  private readonly completed = new Map<string, { reply: string; expiresAt: number }>()
  private readonly maxCompleted: number
  private readonly ttlMs: number
  private readonly clock: () => number

  constructor(options: ButlerRunGuardOptions = {}) {
    this.maxCompleted = Math.max(0, options.maxCompletedEntries ?? DEFAULT_MAX_COMPLETED_ENTRIES)
    this.ttlMs = Math.max(0, options.completedTtlMs ?? DEFAULT_COMPLETED_TTL_MS)
    this.clock = options.clock ?? (() => Date.now())
  }

  beginTurn(input: {
    readonly conversationId: string
    readonly messageId?: string
    /** 运行态由调用方声明（例如等待审批）；默认 running。 */
    readonly status?: ButlerRunStatus
  }): GuardedTurn {
    const replayKey = this.replayKey(input.conversationId, input.messageId)
    if (replayKey !== undefined) {
      const entry = this.completed.get(replayKey)
      if (entry !== undefined) {
        if (entry.expiresAt > this.clock()) {
          return {
            kind: "replay",
            reply: entry.reply,
            traces: [`run:replay:${input.conversationId}`],
          }
        }
        this.completed.delete(replayKey)
      }
    }
    const current = this.active.get(input.conversationId)
    if (current !== undefined) {
      return {
        kind: "conflict",
        reply: activeRunConflictReply(current),
        traces: [`run:conflict:${current}`],
      }
    }
    const status = input.status ?? "running"
    this.active.set(input.conversationId, status)
    let settled = false
    return {
      kind: "start",
      lease: {
        complete: (reply: string) => {
          if (settled) return
          settled = true
          if (this.active.get(input.conversationId) === status) {
            this.active.delete(input.conversationId)
          }
          if (replayKey !== undefined && this.maxCompleted > 0) {
            this.completed.set(replayKey, {
              reply,
              expiresAt: this.clock() + this.ttlMs,
            })
            this.prune()
          }
        },
        abort: () => {
          if (settled) return
          settled = true
          if (this.active.get(input.conversationId) === status) {
            this.active.delete(input.conversationId)
          }
        },
      },
    }
  }

  /** 直接查询会话当前运行态；供诊断与测试使用。 */
  statusOf(conversationId: string): ButlerRunStatus | undefined {
    return this.active.get(conversationId)
  }

  private replayKey(conversationId: string, messageId: string | undefined): string | undefined {
    const id = messageId?.trim()
    return id === undefined || id.length === 0 ? undefined : `${conversationId}\u0000${id}`
  }

  private prune(): void {
    const now = this.clock()
    for (const [key, entry] of this.completed) {
      if (entry.expiresAt <= now) this.completed.delete(key)
    }
    while (this.completed.size > this.maxCompleted) {
      const oldest = this.completed.keys().next()
      if (oldest.done) break
      this.completed.delete(oldest.value)
    }
  }
}

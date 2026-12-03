/**
 * Phase 9 P4 — 呈现事件落 audit + 投递幂等账本。
 *
 * 两件互不耦合的事：
 * 1. `createAuditPresentationObserver` 把每次呈现的结构化指标写入 audit_events
 *    （不含正文），失败静默，绝不影响发送。
 * 2. `createDeliveryLedger` 复用 audit 表做原子去重：发送前插入一条
 *    `presentation.claim`（auditId 由 deliveryKey + 分钟桶确定性派生），
 *    UUID 主键冲突即代表另一路已经抢到；成功后补一条 `presentation.sent`，
 *    10 分钟窗口内直接判定为已投递。
 */
import { createHash } from "node:crypto"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type {
  PresentationEvent,
  PresentationObserver,
} from "@butler/runtime/butler/presentation-pipeline.js"

/** 只依赖 audit 读写两个方法，便于测试注入窄接口。 */
export type PresentationAuditStore = Pick<
  RuntimeStore,
  "appendAuditEvent" | "listRecentAuditEvents"
>

export const PRESENTATION_RENDERED_ACTION = "presentation.rendered"
export const PRESENTATION_CLAIM_ACTION = "presentation.claim"
export const PRESENTATION_SENT_ACTION = "presentation.sent"
/** 通知类去重窗口：同一条完成/失败通知在 10 分钟内只投递一次。 */
export const DELIVERY_DEDUPE_WINDOW_MS = 10 * 60_000
/** 抢锁桶宽：失败后的重试最多被推迟一分钟，不会永久卡死。 */
export const DELIVERY_CLAIM_BUCKET_MS = 60_000

const DELIVERY_SCAN_LIMIT = 200
/** 账本行用独立 actor，避免和呈现指标行混在同一个查询里。 */
const DELIVERY_ACTOR = "delivery"

export type DeliveryClaim = "claimed" | "delivered" | "in-flight"

export interface DeliveryLedger {
  /** 原子抢投递权；`delivered` 可安全跳过，`in-flight` 表示并发送中。 */
  claim(deliveryKey: string): Promise<DeliveryClaim>
  /** 记录一次成功投递；失败静默（已发生的投递不能回滚）。 */
  markDelivered(deliveryKey: string, event?: PresentationEvent): Promise<void>
}

function auditId(): string {
  return crypto.randomUUID()
}

/** 由字符串派生稳定的 UUID（v5 形态），用于 audit 主键冲突抢锁。 */
function deliveryUuid(input: string): string {
  const hex = createHash("sha256").update(input).digest("hex")
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 2; depth += 1) {
    if (current === null || typeof current !== "object") return false
    const code = (current as { code?: unknown }).code
    if (code === "23505") return true
    const message = (current as { message?: unknown }).message
    if (typeof message === "string" && /duplicate key|unique constraint/i.test(message)) {
      return true
    }
    current = (current as { cause?: unknown }).cause
  }
  return false
}

export function createDeliveryLedger(
  store?: PresentationAuditStore | null,
  options: { readonly now?: () => number } = {},
): DeliveryLedger | null {
  if (store === undefined || store === null) return null
  const auditStore = store

  async function recentlySent(key: string): Promise<boolean> {
    try {
      const rows = await auditStore.listRecentAuditEvents({
        actor: DELIVERY_ACTOR,
        windowMs: DELIVERY_DEDUPE_WINDOW_MS,
        limit: DELIVERY_SCAN_LIMIT,
      })
      return rows.some(
        (row) => row.action === PRESENTATION_SENT_ACTION && row.detail["deliveryKey"] === key,
      )
    } catch {
      // 读账本失败按未投递处理，宁可重试也不漏发。
      return false
    }
  }

  return {
    async claim(deliveryKey) {
      const key = deliveryKey.trim()
      if (key.length === 0) return "claimed"
      if (await recentlySent(key)) return "delivered"
      const bucket = Math.floor((options.now?.() ?? Date.now()) / DELIVERY_CLAIM_BUCKET_MS)
      try {
        await auditStore.appendAuditEvent({
          auditId: deliveryUuid(`presentation.claim:${key}:${bucket}`),
          runId: null,
          conversationId: null,
          correlationId: key,
          action: PRESENTATION_CLAIM_ACTION,
          subject: "presentation",
          actor: DELIVERY_ACTOR,
          detail: { deliveryKey: key, bucket },
          createdAt: new Date(),
        })
        return "claimed"
      } catch (error) {
        // 主键冲突 = 同桶内另一路已抢到；其他错误（库不可用）放行避免漏发。
        return isUniqueViolation(error) ? "in-flight" : "claimed"
      }
    },
    async markDelivered(deliveryKey, event) {
      const key = deliveryKey.trim()
      if (key.length === 0) return
      try {
        await auditStore.appendAuditEvent({
          auditId: auditId(),
          runId: null,
          conversationId: null,
          correlationId: key,
          action: PRESENTATION_SENT_ACTION,
          subject: "presentation",
          actor: DELIVERY_ACTOR,
          detail: {
            deliveryKey: key,
            ...(event === undefined
              ? {}
              : {
                  kind: event.kind,
                  channel: event.channel,
                  correlationId: event.correlationId,
                  outputChars: event.outputChars,
                }),
          },
          createdAt: new Date(),
        })
      } catch {
        // 写账本失败不能阻断已成功的投递。
      }
    },
  }
}

/** flush 的上界：audit 库异常时也不能拖住用户回复。 */
const FLUSH_TIMEOUT_MS = 1_000

/** 可等待的 audit 观测出口：present 仍是同步的，调用方在返回前 `flush()`。 */
export interface AuditedPresentationObserver extends PresentationObserver {
  /** 等待已发出的 audit 写入落地；超时或失败直接返回。 */
  flush(): Promise<void>
}

/** 每次呈现写一条 `presentation.rendered`；无 store 时返回 null。 */
export function createAuditPresentationObserver(args: {
  readonly store?: PresentationAuditStore | null
  readonly conversationId?: string | null
}): AuditedPresentationObserver | null {
  const store = args.store
  if (store === undefined || store === null) return null
  const pending = new Set<Promise<void>>()
  return {
    observe(event) {
      const write = store
        .appendAuditEvent({
          auditId: auditId(),
          runId: null,
          conversationId: args.conversationId ?? null,
          action: PRESENTATION_RENDERED_ACTION,
          subject: "presentation",
          actor: "presentation",
          detail: {
            kind: event.kind,
            channel: event.channel,
            correlationId: event.correlationId,
            inputChars: event.inputChars,
            outputChars: event.outputChars,
            summarized: event.summarized,
            degraded: event.degraded,
            latencyMs: event.latencyMs,
          },
          createdAt: new Date(),
        })
        .catch(() => undefined)
      pending.add(write)
      void write.finally(() => pending.delete(write))
    },
    async flush() {
      const deadline = Date.now() + FLUSH_TIMEOUT_MS
      // 循环到清空：flush 期间可能有新的呈现事件写入。
      while (pending.size > 0) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return
        await Promise.race([
          Promise.allSettled([...pending]),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, remaining)
            timer.unref?.()
          }),
        ])
      }
    },
  }
}

/** 组合多个出口；单个出口抛错不影响其他出口。 */
export function combinePresentationObservers(
  ...observers: readonly (PresentationObserver | null | undefined)[]
): PresentationObserver | undefined {
  const active = observers.filter(
    (observer): observer is PresentationObserver => observer !== undefined && observer !== null,
  )
  if (active.length === 0) return undefined
  return {
    observe(event) {
      for (const observer of active) {
        try {
          observer.observe(event)
        } catch {
          // 一个出口失败不应影响其他出口。
        }
      }
    },
  }
}

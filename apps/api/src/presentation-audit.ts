/**
 * Phase 9 P4 — 呈现事件落 audit + 投递幂等账本。
 *
 * 两件互不耦合的事：
 * 1. `createAuditPresentationObserver` 把每次呈现的结构化指标写入 audit_events
 *    （不含正文），失败静默，绝不影响发送。
 * 2. `createDeliveryLedger` 复用同一条 audit 表做短窗口去重：发送前按
 *    `deliveryKey` 查最近记录，成功后记一条 `presentation.sent`，避免重试
 *    造成重复推送。
 */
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
export const PRESENTATION_SENT_ACTION = "presentation.sent"
/** 通知类去重窗口：同一条完成/失败通知在 10 分钟内只投递一次。 */
export const DELIVERY_DEDUPE_WINDOW_MS = 10 * 60_000

const DELIVERY_SCAN_LIMIT = 200

export interface DeliveryLedger {
  /** 最近窗口内是否已投递过同一 `deliveryKey`。 */
  hasDelivered(deliveryKey: string): Promise<boolean>
  /** 记录一次成功投递；失败静默（宁可重试也不漏发）。 */
  markDelivered(deliveryKey: string, event?: PresentationEvent): Promise<void>
}

function auditId(): string {
  return crypto.randomUUID()
}

export function createDeliveryLedger(
  store?: PresentationAuditStore | null,
): DeliveryLedger | null {
  if (store === undefined || store === null) return null
  return {
    async hasDelivered(deliveryKey) {
      const key = deliveryKey.trim()
      if (key.length === 0) return false
      try {
        const rows = await store.listRecentAuditEvents({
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
    },
    async markDelivered(deliveryKey, event) {
      const key = deliveryKey.trim()
      if (key.length === 0) return
      try {
        await store.appendAuditEvent({
          auditId: auditId(),
          runId: null,
          conversationId: null,
          action: PRESENTATION_SENT_ACTION,
          subject: "presentation",
          actor: "presentation",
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

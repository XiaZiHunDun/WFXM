/**
 * Reminder worker — pushes due reminders as plain WeChat text.
 *
 * 默认开启；BUTLER_V5_REMINDERS_ENABLED=0 可关闭。它从不运行工具、
 * 从不调用 LLM，并复用既有 outbox / ChannelPort 发送路径。
 */
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ReminderRecord } from "@butler/persistence"
import type { ChannelKind, ChannelPort } from "@butler/ports/core/channel.js"
import { parseReminderConfig, type ReminderConfig } from "./reminder-config.js"
import { formatReminderTime, nextReminderFireAtMs } from "./reminder-time.js"
import { sendWechatText } from "../wechat/run-notify.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { presentAsync } from "@butler/runtime/butler/presentation-pipeline.js"
import { createPresentationObserver } from "./presentation-observer.js"
import {
  combinePresentationObservers,
  createAuditPresentationObserver,
} from "./presentation-audit.js"
import { createLlmOutboundSummarizer } from "./outbound-summarizer.js"

const presentationObserver = createPresentationObserver()

const RETRY_COOLDOWN_MS = 60_000
const LATE_THRESHOLD_MS = 5 * 60_000

export type ReminderWorkerLogger = {
  readonly info: (msg: string, ...args: unknown[]) => void
  readonly warn: (msg: string, ...args: unknown[]) => void
  readonly error: (msg: string, ...args: unknown[]) => void
}

const defaultLogger: ReminderWorkerLogger = {
  info: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.info(msg, ...args)
  },
  warn: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.warn(msg, ...args)
  },
  error: (msg, ...args) => {
    // eslint-disable-next-line no-console -- operator log
    console.error(msg, ...args)
  },
}

export type ReminderSendResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string }

export type ReminderSender = (args: {
  readonly to: string
  readonly text: string
  readonly env: NodeJS.ProcessEnv
  readonly channels?: ReadonlyMap<ChannelKind, ChannelPort>
}) => Promise<ReminderSendResult>

/** `【提醒】交周报`; late sends carry the original scheduled time. */
export function formatReminderMessage(reminder: ReminderRecord, nowMs: number): string {
  const prefix = reminder.repeat === "daily" ? "【提醒】每天提醒" : "【提醒】"
  const late = nowMs - reminder.fireAtMs > LATE_THRESHOLD_MS
  const head = `${prefix}${reminder.content}`
  return late ? `${head}\n（原定 ${formatReminderTime(reminder.fireAtMs)}，补发）` : head
}

function auditMissed(args: {
  readonly runtimeStore?: RuntimeStore | null
  readonly reminder: ReminderRecord
  readonly nowMs: number
  readonly reason: string
}): void {
  const store = args.runtimeStore
  if (!store) return
  void store
    .appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: args.reminder.conversationId,
      correlationId: args.reminder.conversationId,
      action: "reminder.missed",
      actor: "owner-direct",
      subject: args.reminder.subject,
      detail: {
        reminderId: args.reminder.id,
        fireAt: new Date(args.reminder.fireAtMs).toISOString(),
        lateMs: args.nowMs - args.reminder.fireAtMs,
        reason: args.reason,
      },
      createdAt: new Date(args.nowMs),
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console -- operator log
      console.error("[reminder-worker] reminder.missed audit failed:", err)
    })
}

function auditDeferred(args: {
  readonly runtimeStore?: RuntimeStore | null
  readonly reminder: ReminderRecord
  readonly nowMs: number
  readonly nextFireAtMs: number
  readonly delayMinutes: number
  readonly conflictEventIds: readonly string[]
}): void {
  const store = args.runtimeStore
  if (!store) return
  void store
    .appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: args.reminder.conversationId,
      correlationId: args.reminder.conversationId,
      action: "reminder.deferred",
      actor: "owner-direct",
      subject: args.reminder.subject,
      detail: {
        reminderId: args.reminder.id,
        fromFireAt: new Date(args.reminder.fireAtMs).toISOString(),
        nextFireAt: new Date(args.nextFireAtMs).toISOString(),
        delayMinutes: args.delayMinutes,
        reason: "calendar_busy",
        conflictEventIds: [...args.conflictEventIds],
      },
      createdAt: new Date(args.nowMs),
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console -- operator log
      console.error("[reminder-worker] reminder.deferred audit failed:", err)
    })
}

function auditFired(args: {
  readonly runtimeStore?: RuntimeStore | null
  readonly reminder: ReminderRecord
  readonly nowMs: number
}): void {
  const store = args.runtimeStore
  if (!store) return
  void store
    .appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: null,
      conversationId: args.reminder.conversationId,
      correlationId: args.reminder.conversationId,
      action: "reminder.fired",
      actor: "owner-direct",
      subject: args.reminder.subject,
      detail: {
        reminderId: args.reminder.id,
        repeat: args.reminder.repeat,
        fireAt: new Date(args.reminder.fireAtMs).toISOString(),
        lateMs: Math.max(0, args.nowMs - args.reminder.fireAtMs),
      },
      createdAt: new Date(args.nowMs),
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console -- operator log
      console.error("[reminder-worker] reminder.fired audit failed:", err)
    })
}

export interface ReminderTickStats {
  readonly fired: number
  readonly failed: number
}

/** Deliver every due reminder once. Exported for tests. */
export async function runReminderTick(args: {
  readonly wiring: Wiring
  readonly env?: NodeJS.ProcessEnv
  readonly nowMs?: () => number
  readonly send?: ReminderSender
  readonly logger?: ReminderWorkerLogger
}): Promise<ReminderTickStats> {
  const store = args.wiring.reminderStore
  if (!store) return { fired: 0, failed: 0 }
  const env = args.env ?? process.env
  const logger = args.logger ?? defaultLogger
  const send = args.send ?? sendWechatText
  const nowMs = args.nowMs?.() ?? Date.now()
  const summarizer = createLlmOutboundSummarizer({ env })

  const due = await store.listDue({
    nowMs,
    retryCooldownMs: RETRY_COOLDOWN_MS,
    limit: 20,
  })

  let fired = 0
  let failed = 0
  for (const reminder of due) {
    // 条件触发本地子集：触发时若本地日历有冲突日程，按设定分钟数顺延。
    const delayMinutes = reminder.delayIfBusyMinutes
    const calendarStore = args.wiring.calendarStore
    if (
      delayMinutes !== null &&
      delayMinutes > 0 &&
      calendarStore !== null &&
      calendarStore !== undefined
    ) {
      const conflicts = await calendarStore.listOverlapping({
        subject: reminder.subject,
        fromMs: nowMs,
        toMs: nowMs + 1,
      })
      if (conflicts.length > 0) {
        // 以原定触发时刻为基准顺延（如 9:00 → 9:30）；若触发本身已晚到超过顺延窗口，则从当前时刻重新顺延。
        const plannedNext = reminder.fireAtMs + delayMinutes * 60_000
        const nextFireAtMs = plannedNext > nowMs ? plannedNext : nowMs + delayMinutes * 60_000
        await store.reschedule({ id: reminder.id, fireAtMs: nextFireAtMs, updatedAtMs: nowMs })
        auditDeferred({
          runtimeStore: args.wiring.runtimeStore,
          reminder,
          nowMs,
          nextFireAtMs,
          delayMinutes,
          conflictEventIds: conflicts.map((event) => event.id),
        })
        logger.info(
          `[reminder] deferred id=${reminder.id} busy delayMinutes=${delayMinutes} next=${new Date(nextFireAtMs).toISOString()}`,
        )
        continue
      }
    }
    // P3：提醒走统一呈现出口；短消息文案与历史一致，超 300 字会压缩。
    const audit = createAuditPresentationObserver({
      store: args.wiring.runtimeStore,
      conversationId: reminder.conversationId,
    })
    const observer =
      combinePresentationObservers(presentationObserver, audit) ?? presentationObserver
    const presented = await presentAsync(
      {
        kind: "reminder",
        body: formatReminderMessage(reminder, nowMs),
        correlationId: reminder.id,
      },
      {
        observer,
        ...(summarizer === undefined ? {} : { summarizer }),
      },
    )
    // P4：写库若与 tick/close 竞争会拖垮 PGlite，返回前等 audit 落地。
    await audit?.flush()
    const text = presented.parts.join("\n")
    const result = await send({
      to: reminder.wechatUserId,
      text,
      env,
      ...(args.wiring.channels.size === 0 ? {} : { channels: args.wiring.channels }),
    })
    if (!result.ok) {
      failed += 1
      await store.markAttemptFailed({
        id: reminder.id,
        error: result.reason,
        attemptedAtMs: nowMs,
      })
      logger.warn(`[reminder] send failed id=${reminder.id}: ${result.reason}`)
      continue
    }
    let next = nextReminderFireAtMs(
      reminder.fireAtMs,
      reminder.repeat,
      reminder.dayOfMonth,
      reminder.monthOfYear,
      reminder.advanceDays,
      reminder.intervalMinutes,
    )
    // 固定间隔提醒若错过多次，从当前时刻重新计时，避免积压后连续补发。
    if (reminder.repeat === "interval" && next !== undefined && next <= nowMs) {
      next = nowMs + Math.max(1, reminder.intervalMinutes ?? 60) * 60_000
    }
    await store.markFired({
      id: reminder.id,
      ...(next === undefined ? {} : { nextFireAtMs: next }),
      firedAtMs: nowMs,
    })
    fired += 1
    if (nowMs - reminder.fireAtMs > LATE_THRESHOLD_MS) {
      auditMissed({
        runtimeStore: args.wiring.runtimeStore,
        reminder,
        nowMs,
        reason: "late_delivery",
      })
    }
    auditFired({ runtimeStore: args.wiring.runtimeStore, reminder, nowMs })
    logger.info(`[reminder] fired id=${reminder.id} repeat=${reminder.repeat}`)
  }
  return { fired, failed }
}

export interface ReminderWorkerHandle {
  readonly stop: () => void
}

/** Start the opt-in reminder poller. No-op when disabled or no store. */
export function startReminderWorkerIfEnabled(args: {
  readonly wiring: Wiring
  readonly env?: NodeJS.ProcessEnv
  readonly config?: ReminderConfig
  readonly logger?: ReminderWorkerLogger
}): ReminderWorkerHandle | null {
  const env = args.env ?? process.env
  const config = args.config ?? parseReminderConfig(env)
  const logger = args.logger ?? defaultLogger
  if (!config.enabled) return null
  if (!args.wiring.reminderStore) {
    logger.warn("[reminder] enabled but reminder store is unavailable; worker not started")
    return null
  }

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      await runReminderTick({ wiring: args.wiring, env, logger })
    } catch (err) {
      logger.error("[reminder] tick failed:", err instanceof Error ? err.message : String(err))
    }
    if (stopped) return
    timer = setTimeout(() => {
      void tick()
    }, config.tickMs)
  }

  logger.info(`[reminder] worker started tickMs=${config.tickMs}`)
  void tick()

  return {
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

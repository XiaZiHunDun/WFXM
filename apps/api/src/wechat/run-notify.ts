import { DEFAULT_ILINK_BASE_URL, ilinkSendMessage, type ILinkClientConfig } from "@butler/adapters"
import { envTruthy } from "../bootstrap/env-util.js"
import { appendFileSync } from "node:fs"
import type { EventBridge } from "@butler/persistence/event-bridge.js"
import type { ChannelKind, ChannelPort } from "@butler/ports/core/channel.js"
// D65 T4 (owner-jargon revert): restore formatDecision + formatSubagentRoleForOwner
// imports. D63 audit removed them after closing the prior pass, but the
// owner-facing reply strings in this file still leak the raw enums.
// formatDecision: maps run-decision enums to Chinese (e.g. "Respond" → "已回复").
// formatSubagentRoleForOwner: maps subagent role enums (e.g. "developer" → "开发").
import { formatDecision, formatSubagentRoleForOwner } from "../http/owner-jargon.js"
import { present, presentAsync } from "@butler/runtime/butler/presentation-pipeline.js"
import type { PresentOptions, RawOutbound } from "@butler/runtime/butler/presentation-pipeline.js"
import { createPresentationObserver } from "../butler/presentation-observer.js"
import { createLlmOutboundSummarizer } from "../butler/outbound-summarizer.js"
import {
  combinePresentationObservers,
  createAuditPresentationObserver,
  createDeliveryLedger,
  type DeliveryLedger,
} from "../butler/presentation-audit.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { PresentationObserver } from "@butler/runtime/butler/presentation-pipeline.js"
import { safeOwnerError } from "../http/safe-owner-error.js"

/** P2: 通知正文交给 present 按预算压缩，不再在调用方做盲截断。 */
const presentationObserver = createPresentationObserver()

/** P4: 通知路径同时写 stderr 指标与 audit 事件（无 store 时只写 stderr）。 */
export interface NotifyObservation {
  readonly observer: PresentationObserver
  /** 等 audit 写入落地；发送/响应前调用，避免与关闭中的存储竞争。 */
  flush(): Promise<void>
}

export function createNotifyObservation(
  store?: RuntimeStore | null,
  conversationId?: string | null,
): NotifyObservation {
  const audit = createAuditPresentationObserver({
    store: store ?? null,
    conversationId: conversationId ?? null,
  })
  return {
    observer: combinePresentationObservers(presentationObserver, audit) ?? presentationObserver,
    flush: async () => {
      await audit?.flush()
    },
  }
}

/** 任务完成通知的去重键；`revision` 用任务的 updatedAt 区分多次运行。 */
export function taskRunDeliveryKey(input: {
  readonly taskId: string
  readonly ok: boolean
  readonly revision?: number
}): string {
  return `${input.taskId}:${input.ok ? "result" : "failure"}:${input.revision ?? 0}`
}

/** 子代理完成通知的去重键；优先 runId，其次任务文本。 */
export function subagentDeliveryKey(input: {
  readonly role: string
  readonly task: string
  readonly ok: boolean
  readonly runId?: string
}): string {
  const base = input.runId?.trim() || input.task.trim() || input.role
  return `${base}:${input.ok ? "result" : "failure"}:0`
}

/** Proactive WeChat push when long runs / subagents finish (BUTLER_V5_RUN_NOTIFY_ENABLED). */
export function isRunNotifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envTruthy(env["BUTLER_V5_RUN_NOTIFY_ENABLED"])
}

function taskRunRaw(input: {
  readonly taskId: string
  readonly title: string
  readonly decision: string
  readonly reply: string
  readonly ok: boolean
}): RawOutbound {
  const waiting = input.ok && input.decision === "WaitForApproval"
  const status = waiting ? "待确认" : input.ok ? "完成" : "失败"
  const short = input.taskId.slice(0, 8)
  const reply = input.reply.trim()
  return {
    kind: waiting ? "confirm" : input.ok ? "result" : "failure",
    title: `【待办${status}】${short} ${input.title.slice(0, 60)}`,
    body: waiting
      ? [reply || "下一步操作需要确认。", "回复「确认」继续，或「拒绝」取消。"]
          .filter((line) => line.length > 0)
          .join("\n")
      : [`决策：${formatDecision(input.decision)}`, reply ? `回复：${reply}` : ""]
          .filter((line) => line.length > 0)
          .join("\n"),
    correlationId: input.taskId,
    detailRef: short,
  }
}

export function formatTaskRunCompletionNotify(input: {
  readonly taskId: string
  readonly title: string
  readonly decision: string
  readonly reply: string
  readonly ok: boolean
}): string {
  return present(taskRunRaw(input), { observer: presentationObserver }).parts.join("\n")
}

/** P3：发送链版本，通知超预算时可用可选 LLM 摘要。 */
export async function formatTaskRunCompletionNotifyAsync(
  input: {
    readonly taskId: string
    readonly title: string
    readonly decision: string
    readonly reply: string
    readonly ok: boolean
  },
  options: PresentOptions = {},
): Promise<string> {
  const { parts } = await presentAsync(taskRunRaw(input), {
    observer: presentationObserver,
    ...options,
  })
  return parts.join("\n")
}

function subagentRaw(input: {
  readonly role: string
  readonly task: string
  readonly reply: string
  readonly ok: boolean
  readonly runId?: string
}): RawOutbound {
  const status = input.ok ? "完成" : "失败"
  const reply = input.reply.trim()
  const runId = input.runId?.trim() ?? ""
  // `exec` is the default delegation role and its only label is "代理";
  // appending it would read "【执行代理失败】代理". The header already names
  // the agent, so keep the role suffix for the specific job roles only.
  const roleLabel = input.role === "exec" ? "" : formatSubagentRoleForOwner(input.role)
  return {
    kind: input.ok ? "result" : "failure",
    title: roleLabel ? `【子代理${status}】${roleLabel}` : `【子代理${status}】`,
    body: [`任务：${input.task.slice(0, 120)}`, reply ? `回复：${reply}` : ""]
      .filter((line) => line.length > 0)
      .join("\n"),
    correlationId: runId || input.task.trim() || input.role,
    ...(runId.length === 0 ? {} : { detailRef: runId }),
  }
}

export function formatSubagentCompletionNotify(input: {
  readonly role: string
  readonly task: string
  readonly reply: string
  readonly ok: boolean
  /** 子代理 run id；有值时压缩消息会附 `/详情 <runId>`。 */
  readonly runId?: string
}): string {
  return present(subagentRaw(input), { observer: presentationObserver }).parts.join("\n")
}

/** P3：发送链版本，通知超预算时可用可选 LLM 摘要。 */
export async function formatSubagentCompletionNotifyAsync(
  input: {
    readonly role: string
    readonly task: string
    readonly reply: string
    readonly ok: boolean
    readonly runId?: string
  },
  options: PresentOptions = {},
): Promise<string> {
  const { parts } = await presentAsync(subagentRaw(input), {
    observer: presentationObserver,
    ...options,
  })
  return parts.join("\n")
}

export async function resolveWechatUserFromConversation(
  bridge: EventBridge,
  conversationId: string,
): Promise<string | null> {
  try {
    const events = await bridge.loadStream(conversationId)
    for (const row of events) {
      if (row.eventType !== "ConversationStarted") continue
      const ev = row.payload as { fromUserId?: unknown }
      if (typeof ev.fromUserId === "string" && ev.fromUserId.trim()) {
        return ev.fromUserId.trim()
      }
    }
  } catch {
    // best-effort
  }
  return null
}

function ilinkClientFromEnv(env: NodeJS.ProcessEnv): ILinkClientConfig | null {
  if (!envTruthy(env["BUTLER_V5_ILINK_ENABLED"])) return null
  const token = (env["WECHAT_TOKEN"] ?? "").trim()
  if (!token) return null
  const baseUrl = (env["WECHAT_BASE_URL"] ?? env["ILINK_BASE_URL"] ?? DEFAULT_ILINK_BASE_URL).trim()
  return { baseUrl, token }
}

export async function sendWechatProactiveNotify(args: {
  readonly to: string
  readonly text: string
  readonly env?: NodeJS.ProcessEnv
  /** D2.4: prefer the WeChat ChannelPort from wiring when present. */
  readonly channels?: ReadonlyMap<ChannelKind, ChannelPort>
  /** P4: 投递幂等键；与 `ledger` 同时提供才启用去重。 */
  readonly deliveryKey?: string
  readonly ledger?: DeliveryLedger | null
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const env = args.env ?? process.env
  // D59 T5 (audit #3 F-07): push notify had 3 silent failure modes the
  // owner (and operator) couldn't diagnose. Log a structured stderr
  // line for each so the failure mode is recoverable from logs alone.
  if (!isRunNotifyEnabled(env)) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error(
      `[wechat-run-notify] skipped reason=run_notify_disabled to=${args.to} hint=set BUTLER_V5_RUN_NOTIFY_ENABLED=1`,
    )
    return { ok: false, reason: "run notify disabled" }
  }
  const key = args.deliveryKey?.trim() ?? ""
  const ledger = args.ledger ?? null
  if (key.length > 0 && ledger !== null) {
    // P4：先原子抢锁再发送，避免并发两路都看到「未投递」而重复推送。
    const claim = await ledger.claim(key)
    if (claim !== "claimed") {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error(`[wechat-run-notify] skipped reason=${claim} deliveryKey=${key}`)
      return claim === "delivered"
        ? { ok: true }
        : { ok: false, reason: "duplicate delivery in flight" }
    }
    const result = await sendWechatText(args)
    if (result.ok) await ledger.markDelivered(key)
    return result
  }
  return sendWechatText(args)
}

/**
 * Ungated WeChat text delivery: port → mock outbox → iLink.
 *
 * Reminders use this directly (their own BUTLER_V5_REMINDERS_ENABLED switch
 * governs them); run/task notifications stay behind sendWechatProactiveNotify.
 */
export async function sendWechatText(args: {
  readonly to: string
  readonly text: string
  readonly env?: NodeJS.ProcessEnv
  readonly channels?: ReadonlyMap<ChannelKind, ChannelPort>
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const env = args.env ?? process.env
  const to = args.to.trim()
  const rawText = args.text.trim()
  if (!to || !rawText) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error(
      `[wechat-run-notify] skipped reason=empty_recipient_or_message toLen=${args.to.length} textLen=${args.text.length}`,
    )
    return { ok: false, reason: "empty recipient or message" }
  }
  // Every outbox push (task completion, subagent completion, sweepers) leaves
  // here, so this is the one place that guarantees the owner never sees
  // markdown, raw tool names or internal vocabulary in a push.
  // B1: route the raw text through the single presentation exit as well.
  const text = present({
    kind: "chat",
    body: rawText,
    correlationId: "wechat-text",
  }).parts.join("\n")
  // D2.4 step 1: when Composition Root registers a WeChat ChannelPort, prefer the
  // port path; fall back to direct ilinkSendMessage when not present so tests /
  // existing call sites continue to work without DI changes.
  const port = args.channels?.get("wechat")
  if (port) {
    try {
      const result = await port.sendText({
        recipient: { address: to, channelKind: "wechat" },
        content: text,
      })
      if (!result.ok) {
        // eslint-disable-next-line no-console -- operator log when no logger injected
        console.error(`[wechat-run-notify] port-send-failed reason=${result.reason} to=${to}`)
        return { ok: false, reason: result.reason }
      }
      return { ok: true }
    } catch (err) {
      // D70 T3 (audit #11 SO-014): safeOwnerError wraps the raw message.
      // Operator log via console.error + safeOwnerError structured log
      // both fire; owner-facing reply is the Chinese fallback only.
      const reason = safeOwnerError(err, "通知发送失败，请稍后重试", {
        operation: "wechat-run-notify:port-send",
        to,
      })
      return {
        ok: false,
        reason,
      }
    }
  }
  const mockOutbox = (env["BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX"] ?? "").trim()
  if (mockOutbox) {
    try {
      appendFileSync(mockOutbox, `${JSON.stringify({ to, text, ts: new Date().toISOString() })}\n`)
      return { ok: true }
    } catch (err) {
      const reason = safeOwnerError(err, "无法写入测试日志，请稍后重试", {
        operation: "wechat-run-notify:mock-outbox-write",
        path: mockOutbox,
      })
      return {
        ok: false,
        reason,
      }
    }
  }
  const client = ilinkClientFromEnv(env)
  if (!client) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error(
      `[wechat-run-notify] skipped reason=ilink_not_configured to=${to} hint=set WECHAT_TOKEN+WECHAT_BASE_URL or BUTLER_V5_ILINK_ENABLED=1`,
    )
    return { ok: false, reason: "iLink not configured" }
  }
  try {
    const result = await ilinkSendMessage(client, { to, text })
    if (!result.ok) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error(
        `[wechat-run-notify] ilink-send-failed reason=${result.reason ?? "ilink send failed"} to=${to}`,
      )
      return { ok: false, reason: result.reason ?? "ilink send failed" }
    }
    return { ok: true }
  } catch (err) {
    const reason = safeOwnerError(err, "iLink 调用失败，请稍后重试", {
      operation: "wechat-run-notify:ilink-send",
      to,
    })
    return {
      ok: false,
      reason,
    }
  }
}

export async function notifySubagentCompletion(args: {
  readonly bridge: EventBridge
  readonly parentConversationId: string
  readonly notifySubject?: string
  readonly role: string
  readonly task: string
  readonly reply: string
  readonly ok: boolean
  /** 子代理 run id：让压缩后的通知能通过 /详情 回查全文。 */
  readonly runId?: string
  readonly env?: NodeJS.ProcessEnv
  /** P4：存在时写呈现 audit 并启用投递去重。 */
  readonly runtimeStore?: RuntimeStore | null
}): Promise<void> {
  const env = args.env ?? process.env
  if (!isRunNotifyEnabled(env)) return
  const explicit = args.notifySubject?.trim() ?? ""
  const to =
    explicit || (await resolveWechatUserFromConversation(args.bridge, args.parentConversationId))
  if (!to) return
  const summarizer = createLlmOutboundSummarizer({ env })
  const observation = createNotifyObservation(args.runtimeStore, args.parentConversationId)
  const ledger = createDeliveryLedger(args.runtimeStore)
  const deliveryKey = subagentDeliveryKey({
    role: args.role,
    task: args.task,
    ok: args.ok,
    ...(args.runId === undefined ? {} : { runId: args.runId }),
  })
  try {
    await sendWechatProactiveNotify({
      to,
      text: await formatSubagentCompletionNotifyAsync(
        {
          role: args.role,
          task: args.task,
          reply: args.reply,
          ok: args.ok,
          ...(args.runId === undefined || args.runId.trim().length === 0
            ? {}
            : { runId: args.runId }),
        },
        { observer: observation.observer, ...(summarizer === undefined ? {} : { summarizer }) },
      ),
      env,
      deliveryKey,
      ...(ledger === null ? {} : { ledger }),
    })
  } finally {
    await observation.flush()
  }
}

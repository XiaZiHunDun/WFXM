/**
 * P20 P2：邮件发送的两阶段确认通道（草稿预览 → 用户显式确认 → SMTP 发送）。
 *
 * 模型调用 `email_send` 只能暂存待发内容并拿到预览，不能直接发信；
 * 只有用户在下一轮明确回复「确认发送」时，由 `beforeTurn` hook 在进入模型
 * 之前做确定性匹配、校验 10 分钟有效期并调用 `send` action。回复「取消发送」
 * 丢弃待发内容。待发状态保存在进程内（单 owner 单实例），重启即失效，宁可
 * 让用户重新发起，也不冒重复发送的风险。
 */
import type { ButlerHook } from "@butler/runtime/butler/hooks.js"
import { isMailToolsEnabled, readMailAccount, type MailAccount } from "./mail-config.js"
import {
  createMailQueryRunner,
  formatMailError,
  type MailQueryRunner,
  type MailQueryResponse,
} from "./mail-query.js"

export const MAIL_SEND_TTL_MS = 10 * 60 * 1000

export interface MailSendRequest {
  readonly to: string
  readonly cc?: string
  readonly subject: string
  readonly body: string
}

export interface MailSendAuditEvent {
  readonly conversationId: string
  readonly userId: string
  readonly outcome: "sent" | "failed"
  readonly to: string
  readonly cc?: string
  readonly subject: string
  readonly messageId?: string
  readonly reason?: string
}

export type MailSendConfirmResult =
  | { readonly kind: "none" }
  | { readonly kind: "expired" }
  | {
      readonly kind: "sent"
      readonly request: MailSendRequest
      readonly messageId: string
    }
  | { readonly kind: "failed"; readonly request: MailSendRequest; readonly reason: string }

export interface MailSendOwnerInput {
  readonly conversationId: string
  readonly userId: string
}

export interface MailSendCoordinator {
  stage(input: MailSendOwnerInput & { readonly request: MailSendRequest }): {
    readonly expiresAtMs: number
  }
  cancel(input: MailSendOwnerInput): boolean
  confirm(input: MailSendOwnerInput): Promise<MailSendConfirmResult>
}

export interface MailSendCoordinatorOptions {
  readonly env?: NodeJS.ProcessEnv
  /** 测试注入：替换真实 Python 邮件桥。 */
  readonly runner?: MailQueryRunner
  /** 测试注入：跳过配置读取；生产不传。 */
  readonly account?: MailAccount
  readonly now?: () => number
  readonly ttlMs?: number
  readonly audit?: (event: MailSendAuditEvent) => Promise<void> | void
}

interface PendingMailSend {
  readonly request: MailSendRequest
  readonly expiresAtMs: number
}

function sendKey(input: MailSendOwnerInput): string {
  return `${input.userId}\u0000${input.conversationId}`
}

export function createMailSendCoordinator(
  options: MailSendCoordinatorOptions = {},
): MailSendCoordinator {
  const env = options.env ?? process.env
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? MAIL_SEND_TTL_MS
  const pending = new Map<string, PendingMailSend>()

  const recordAudit = async (event: MailSendAuditEvent): Promise<void> => {
    if (options.audit === undefined) return
    try {
      await options.audit(event)
    } catch {
      // 审计写失败不改变发送结果，也不能把已发送的邮件伪装成失败。
    }
  }

  return {
    stage(input) {
      const expiresAtMs = now() + ttlMs
      pending.set(sendKey(input), { request: { ...input.request }, expiresAtMs })
      return { expiresAtMs }
    },

    cancel(input) {
      return pending.delete(sendKey(input))
    },

    async confirm(input) {
      const key = sendKey(input)
      const staged = pending.get(key)
      if (staged === undefined) return { kind: "none" }
      if (now() > staged.expiresAtMs) {
        pending.delete(key)
        return { kind: "expired" }
      }
      // 先消费再发送：重复「确认发送」或并发确认不会二次发信。
      pending.delete(key)
      const request = staged.request
      const base = {
        conversationId: input.conversationId,
        userId: input.userId,
        to: request.to,
        ...(request.cc === undefined ? {} : { cc: request.cc }),
        subject: request.subject,
      }
      if (options.account === undefined && !isMailToolsEnabled(env)) {
        const reason = "邮件工具已关闭（BUTLER_V5_MAIL_ENABLED=0）。"
        await recordAudit({ ...base, outcome: "failed", reason })
        return { kind: "failed", request, reason }
      }
      const resolved =
        options.account === undefined
          ? readMailAccount({ env })
          : ({ ok: true, account: options.account } as const)
      if (!resolved.ok) {
        await recordAudit({ ...base, outcome: "failed", reason: resolved.message })
        return { kind: "failed", request, reason: resolved.message }
      }
      const runner = options.runner ?? createMailQueryRunner({ env })
      let response: MailQueryResponse
      try {
        response = await runner.run("send", resolved.account, { ...request })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        await recordAudit({ ...base, outcome: "failed", reason })
        return { kind: "failed", request, reason }
      }
      if (!response.ok) {
        const reason = formatMailError(response)
        await recordAudit({ ...base, outcome: "failed", reason })
        return { kind: "failed", request, reason }
      }
      const messageId = typeof response["messageId"] === "string" ? response["messageId"] : ""
      await recordAudit({
        ...base,
        outcome: "sent",
        ...(messageId === "" ? {} : { messageId }),
      })
      return { kind: "sent", request, messageId }
    },
  }
}

const CONFIRM_SEND_RE = /^确认发送[。.!！]?$/u
const CANCEL_SEND_RE = /^取消发送[。.!！]?$/u

/** 确定性确认入口：必须在模型之前拦截，避免模型自行确认或重复发送。 */
export function createMailConfirmHook(args: {
  readonly coordinator: MailSendCoordinator
}): ButlerHook {
  return {
    name: "mail-send-confirm",
    timeoutMs: 35_000,
    async beforeTurn(ctx) {
      const text = ctx.content.trim()
      const isConfirm = CONFIRM_SEND_RE.test(text)
      const isCancel = CANCEL_SEND_RE.test(text)
      if (!isConfirm && !isCancel) return null
      const owner = { conversationId: ctx.conversationId, userId: ctx.userId }
      if (isCancel) {
        if (!args.coordinator.cancel(owner)) return null
        return {
          reply: "已取消待发送邮件。",
          traces: ["mail-confirm: cancelled"],
          rule: "mail-confirm",
        }
      }
      const result = await args.coordinator.confirm(owner)
      if (result.kind === "none") return null
      if (result.kind === "expired") {
        return {
          reply: "待发送邮件已过期（超过 10 分钟），请重新发起发送。",
          traces: ["mail-confirm: expired"],
          rule: "mail-confirm",
        }
      }
      if (result.kind === "failed") {
        return {
          reply: `邮件发送失败：${result.reason}。请检查内容后重新发起。`,
          traces: ["mail-confirm: failed"],
          rule: "mail-confirm",
        }
      }
      const cc = result.request.cc === undefined ? "" : `\n抄送：${result.request.cc}`
      const id = result.messageId === "" ? "" : `\n邮件编号：${result.messageId}`
      return {
        reply: `已发送邮件：\n收件人：${result.request.to}${cc}\n主题：${result.request.subject}${id}`,
        traces: ["mail-confirm: sent"],
        rule: "mail-confirm",
      }
    },
  }
}

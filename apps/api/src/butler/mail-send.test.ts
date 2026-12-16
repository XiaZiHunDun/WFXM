import { describe, expect, it } from "vitest"
import type { ButlerHookContext } from "@butler/runtime/butler/hooks.js"
import type { MailAccount } from "./mail-config.js"
import type { MailAction, MailQueryResponse, MailQueryRunner } from "./mail-query.js"
import {
  createMailConfirmHook,
  createMailSendCoordinator,
  type MailSendAuditEvent,
} from "./mail-send.js"

const ACCOUNT: MailAccount = {
  host: "imap.163.com",
  port: 993,
  secure: true,
  user: "me@163.com",
  password: "auth-code",
}

interface FakeMailRunner extends MailQueryRunner {
  readonly calls: { readonly action: MailAction; readonly request: Record<string, unknown> }[]
}

function fakeRunner(
  handler?: (action: MailAction, request: Readonly<Record<string, unknown>>) => MailQueryResponse,
): FakeMailRunner {
  const calls: { readonly action: MailAction; readonly request: Record<string, unknown> }[] = []
  return {
    calls,
    async run(action, _account, request) {
      calls.push({ action, request: { ...request } })
      return (
        handler?.(action, request) ?? {
          ok: true,
          to: request["to"],
          subject: request["subject"],
          messageId: "<sent@163.com>",
        }
      )
    },
  }
}

function hookContext(
  content: string,
  overrides: Partial<ButlerHookContext> = {},
): ButlerHookContext {
  return {
    conversationId: "conv-1",
    userId: "owner-1",
    content,
    traces: [],
    ...overrides,
  }
}

const REQUEST = {
  to: "wang@example.com",
  cc: "li@example.com",
  subject: "周会改期",
  body: "周会改到周四下午。",
}

describe("mail send coordinator hook（两阶段确认）", () => {
  it("stage 后必须由用户回复「确认发送」才调用 send，并写审计", async () => {
    const runner = fakeRunner()
    const audits: MailSendAuditEvent[] = []
    const coordinator = createMailSendCoordinator({
      env: {},
      account: ACCOUNT,
      runner,
      audit: (event) => {
        audits.push(event)
      },
    })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    expect(runner.calls).toHaveLength(0)

    const ctx = hookContext("确认发送")
    const veto = await hook.beforeTurn?.(ctx)
    expect(veto).toBeTruthy()
    expect(veto?.reply).toContain("已发送邮件")
    expect(veto?.reply).toContain("收件人：wang@example.com")
    expect(veto?.reply).toContain("抄送：li@example.com")
    expect(veto?.reply).toContain("主题：周会改期")
    expect(veto?.traces).toContain("mail-confirm: sent")
    expect(runner.calls).toEqual([{ action: "send", request: { ...REQUEST } }])
    expect(audits).toEqual([
      {
        conversationId: "conv-1",
        userId: "owner-1",
        outcome: "sent",
        to: "wang@example.com",
        cc: "li@example.com",
        subject: "周会改期",
        messageId: "<sent@163.com>",
      },
    ])

    // 一次性消费：再次确认不重复发信，也不拦截普通对话。
    expect(await hook.beforeTurn?.(hookContext("确认发送"))).toBeNull()
    expect(runner.calls).toHaveLength(1)
  })

  it("「取消发送」丢弃待发内容；无待发送时不拦截消息", async () => {
    const runner = fakeRunner()
    const coordinator = createMailSendCoordinator({ env: {}, account: ACCOUNT, runner })
    const hook = createMailConfirmHook({ coordinator })
    expect(await hook.beforeTurn?.(hookContext("确认发送"))).toBeNull()
    expect(await hook.beforeTurn?.(hookContext("取消发送"))).toBeNull()
    expect(await hook.beforeTurn?.(hookContext("今天天气怎么样"))).toBeNull()

    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    const cancelled = await hook.beforeTurn?.(hookContext("取消发送"))
    expect(cancelled?.reply).toContain("已取消待发送邮件")
    expect(cancelled?.traces).toContain("mail-confirm: cancelled")
    expect(await hook.beforeTurn?.(hookContext("确认发送"))).toBeNull()
    expect(runner.calls).toHaveLength(0)
  })

  it("超过 10 分钟有效期后确认给出过期提示且不发送", async () => {
    let now = 1_000
    const runner = fakeRunner()
    const coordinator = createMailSendCoordinator({
      env: {},
      account: ACCOUNT,
      runner,
      now: () => now,
      ttlMs: 10_000,
    })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    now += 10_001
    const veto = await hook.beforeTurn?.(hookContext("确认发送"))
    expect(veto?.reply).toContain("已过期")
    expect(veto?.traces).toContain("mail-confirm: expired")
    expect(runner.calls).toHaveLength(0)
    expect(await hook.beforeTurn?.(hookContext("确认发送"))).toBeNull()
  })

  it("只对同一用户与会话的待发送生效，新预览覆盖旧预览", async () => {
    const runner = fakeRunner()
    const coordinator = createMailSendCoordinator({ env: {}, account: ACCOUNT, runner })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    expect(
      await hook.beforeTurn?.(hookContext("确认发送", { conversationId: "conv-2" })),
    ).toBeNull()
    expect(await hook.beforeTurn?.(hookContext("确认发送", { userId: "other-owner" }))).toBeNull()

    const newer = { ...REQUEST, subject: "新主题" }
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: newer })
    const veto = await hook.beforeTurn?.(hookContext("确认发送。"))
    expect(veto?.reply).toContain("新主题")
    expect(runner.calls).toHaveLength(1)
    expect(runner.calls[0]?.request["subject"]).toBe("新主题")
  })

  it("发送失败时回报可读原因、消费待发送并写失败审计", async () => {
    const runner = fakeRunner(() => ({
      ok: false,
      code: "auth",
      message: "login failed: bad auth code",
    }))
    const audits: MailSendAuditEvent[] = []
    const coordinator = createMailSendCoordinator({
      env: {},
      account: ACCOUNT,
      runner,
      audit: (event) => {
        audits.push(event)
      },
    })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    const veto = await hook.beforeTurn?.(hookContext("确认发送"))
    expect(veto?.reply).toContain("邮件发送失败")
    expect(veto?.reply).toContain("邮箱登录失败")
    expect(veto?.reply).toContain("授权码")
    expect(veto?.traces).toContain("mail-confirm: failed")
    expect(audits[0]).toMatchObject({
      outcome: "failed",
      to: "wang@example.com",
      subject: "周会改期",
    })
    expect(audits[0]?.reason).toContain("login failed")
    expect(await hook.beforeTurn?.(hookContext("确认发送"))).toBeNull()
    expect(runner.calls).toHaveLength(1)
  })

  it("并发确认只发送一次", async () => {
    let release: (() => void) | undefined
    const calls: MailAction[] = []
    const slowRunner: MailQueryRunner = {
      async run(action, _account, request) {
        calls.push(action)
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { ok: true, messageId: "<slow@163.com>", to: request["to"] }
      },
    }
    const coordinator = createMailSendCoordinator({
      env: {},
      account: ACCOUNT,
      runner: slowRunner,
    })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    const first = hook.beforeTurn?.(hookContext("确认发送"))
    const second = await hook.beforeTurn?.(hookContext("确认发送"))
    expect(second).toBeNull()
    release?.()
    const veto = await first
    expect(veto?.reply).toContain("已发送邮件")
    expect(calls).toEqual(["send"])
  })

  it("邮件工具关闭时确认返回失败且不调用 runner", async () => {
    const runner = fakeRunner()
    const coordinator = createMailSendCoordinator({
      env: { BUTLER_V5_MAIL_ENABLED: "0" },
      runner,
    })
    const hook = createMailConfirmHook({ coordinator })
    coordinator.stage({ conversationId: "conv-1", userId: "owner-1", request: REQUEST })
    const veto = await hook.beforeTurn?.(hookContext("确认发送"))
    expect(veto?.reply).toContain("邮件发送失败")
    expect(veto?.reply).toContain("已关闭")
    expect(runner.calls).toHaveLength(0)
  })
})

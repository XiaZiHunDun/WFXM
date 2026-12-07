import { afterEach, describe, expect, it } from "vitest"
import { incidents, supportTickets } from "@butler/persistence"
import { createTaskSettledNotifier } from "../../apps/api/src/butler/inbound.js"
import { createTaskFailureRecorder } from "../../apps/api/src/butler/task-failure.js"
import { makeAcceptanceApp, sendWechatMessageC, type AcceptanceApp } from "./harness.js"

/**
 * Phase 1–3 手机端异常定位的验收：
 * LLM 失败 → `IN-` 编号 → 上次怎么了 → 反馈复用 → `/诊断 <编号>` → `/诊断` 汇总。
 *
 * 用 fixture LLM 的 `error` 注入确定性失败，不依赖真实模型或微信。
 */
describe("incident diagnostics acceptance", () => {
  let app: AcceptanceApp | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it("records an LLM failure and supports lookup, feedback reuse and diagnostics", async () => {
    app = await makeAcceptanceApp({ incidents: true })
    app.setFixtures({
      plan: [{ error: "simulated LLM outage" }],
      exec: [{ error: "simulated LLM outage" }],
      intake: [{ error: "simulated LLM outage" }],
    })

    const failed = await sendWechatMessageC(app, {
      content: "你好",
      messageId: "m-incident-1",
    })
    expect(failed.status).toBe(201)
    expect(failed.reply).toMatch(/问题编号：IN-[0-9A-Z]{6}（E-LLM-01）/)

    const incidentId = /IN-[0-9A-Z]{6}/.exec(failed.reply ?? "")?.[0]
    expect(incidentId).toBeDefined()

    const rows = await app.db.select().from(incidents)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      incidentId,
      stage: "llm",
      errorCode: "E-LLM-01",
      subject: "u-owner",
      status: "open",
    })

    const last = await sendWechatMessageC(app, {
      content: "上次怎么了",
      conversationId: failed.conversationId,
    })
    expect(last.reply).toContain(incidentId)

    const firstFeedback = await sendWechatMessageC(app, {
      content: "反馈问题",
      conversationId: failed.conversationId,
    })
    const ticketId = /FB-[0-9A-Z]{6}/.exec(firstFeedback.reply ?? "")?.[0]
    expect(ticketId).toBeDefined()

    const secondFeedback = await sendWechatMessageC(app, {
      content: "反馈问题",
      conversationId: failed.conversationId,
    })
    expect(secondFeedback.reply).toContain(ticketId)

    const tickets = await app.db.select().from(supportTickets)
    expect(tickets).toHaveLength(1)
    expect(tickets[0]).toMatchObject({
      ticketId,
      incidentId,
      subject: "u-owner",
      status: "open",
    })

    const detail = await sendWechatMessageC(app, {
      content: `/诊断 ${incidentId}`,
      conversationId: failed.conversationId,
    })
    expect(detail.reply).toContain(`【问题 ${incidentId}】`)
    expect(detail.reply).toContain("E-LLM-01")

    const summary = await sendWechatMessageC(app, {
      content: "/诊断",
      conversationId: failed.conversationId,
    })
    expect(summary.reply).toContain("问题（近 24 小时）：1 次")
    expect(summary.reply).toContain("E-LLM-01")
  }, 120_000)

  it("puts a task-failure incident number in the proactive notice", async () => {
    app = await makeAcceptanceApp({ incidents: true })
    const recordTaskFailure = createTaskFailureRecorder({
      incidentService: app.wiring.incidentService,
      resolveSubject: (userId) => userId ?? "u-owner",
    })
    const pushes: string[] = []
    const notify = createTaskSettledNotifier({
      approvalNotice: async () => null,
      resolveOwner: () => ({ channelKind: "wechat", address: "u-owner" }),
      push: async ({ text }) => {
        pushes.push(text)
        return { ok: true }
      },
      runtimeStore: app.wiring.runtimeStore,
      recordFailure: ({ ref, owner }) =>
        recordTaskFailure({ ref, userId: ref.userId ?? owner.address }),
    })

    await notify({
      taskId: "task-failed-acceptance",
      projectId: "wechat",
      conversationId: "c-task-failed",
      userId: "u-owner",
      status: "failed",
      outcome: "failed",
      summary: "写入文件",
      error: '429: {"type":"rate_limit_error","message":"Token Plan 用量上限"}',
    })

    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatch(/问题编号：IN-[0-9A-Z]{6}/)
    expect(pushes[0]).not.toContain("rate_limit_error")
    expect(pushes[0]).not.toContain("429")

    const rows = await app.db.select().from(incidents)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      stage: "task",
      errorCode: "E-LLM-01",
      taskId: "task-failed-acceptance",
      subject: "u-owner",
    })
  }, 120_000)
})

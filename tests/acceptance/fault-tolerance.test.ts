/**
 * 微信消息模拟验收 — 容错 / 降级路径。
 *
 * 覆盖：入站校验失败不返 500、fixture 耗尽降级。
 * 任务等待审批时普通入站不能绕过审批的覆盖见 tests/acceptance/task-approval.test.ts。
 * 全部基于真实 /v1/wechat/inbound + 脚本化 LLM fixture。
 */
import { describe, expect, it, afterAll, beforeAll } from "vitest"
import { makeAcceptanceApp, sendWechatMessage, type AcceptanceApp } from "./harness.js"

describe("acceptance/fault-tolerance (微信容错 / 降级路径)", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })
  afterAll(async () => {
    await app.close()
  })

  it("入站校验失败（缺 apiVersion）返回 400 文本而非 500/丢消息", async () => {
    // 故意违反 schema：缺 apiVersion，确保 /v1/wechat/inbound 的 c.req.json()
    // 路径走校验分支。Hono 4xx/5xx 行为差异可被显式断言。
    const res = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // D63 T4 (audit #9 F-03) post-fix: must include the inbound
        // shared secret so the FAIL-CLOSED auth check passes and the
        // body-validation branch (which is what this test exercises)
        // is reached.
        "x-inbound-secret": "test-inbound-secret-9c2f",
      },
      body: JSON.stringify({ fromUserId: "u-owner", content: "hi" }),
    })
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toContain("invalid body")
  }, 30_000)

  // P19-C 退役：入站不再产生 waiting_approval 的 Run 行；等待审批期间普通入站
  // 不得绕过审批的整链覆盖见 tests/acceptance/task-approval.test.ts。
  it("fixture 耗尽时 LLM 返回降级文本（不抛 500）", async () => {
    // plan 列表为空 → 第 N 次调用会走 fixture 兜底（[fixture exhausted: plan#N]）。
    // 用独立 conversationId 隔离，避免跨用例状态污染。
    app.setFixtures({ plan: [] })
    const res = await sendWechatMessage(app, {
      content: "fixture 应该被耗尽",
      conversationId: "c-fixture-exhausted-isolation",
    })
    expect(res.status).toBe(201)
    expect(res.reply).toContain("[fixture exhausted: plan#")
    // 不应是 500/HTML 错误页
    expect(res.text).not.toMatch(/<html/i)
    expect(res.text).not.toContain("Internal Server Error")
  }, 30_000)
})

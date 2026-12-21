/**
 * 微信消息模拟验收 — 核心命令 + 审批流。
 *
 * 脚本化 LLM(fixture) 驱动真实 `/v1/wechat/inbound`，不调真模型/真微信/真服务。
 * 覆盖：/记住 命令捷径（LLM-free）、普通回复（Respond）。
 * 写文件审批/拒绝整链已迁到任务层，覆盖见 tests/acceptance/task-approval.test.ts。
 */
import { describe, expect, it, afterAll, beforeAll } from "vitest"
import { makeAcceptanceApp, sendWechatMessage, type AcceptanceApp } from "./harness.js"

describe("acceptance/commands-approval (微信核心命令 + 审批流)", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })
  afterAll(async () => {
    await app.close()
  })

  it("/记住 命令捷径在 LLM-free 下返回「已记录候选记忆」", async () => {
    app.setFixtures({ plan: [] })
    const res = await sendWechatMessage(app, { content: "/记住 accept: butler 验收标记" })
    expect(res.status).toBe(201)
    expect(res.reply).toContain("已记录候选记忆")
  }, 30_000)

  it("脚本化 LLM 以文本 Respond 返回普通答复", async () => {
    app.setFixtures({ plan: [textResponse("我已收到，稍后处理。")] })
    const res = await sendWechatMessage(app, { content: "帮我处理一下这件事" })
    expect(res.status).toBe(201)
    expect(res.reply).toContain("我已收到")
    expect(res.finalDecision).toBe("Respond")
  }, 30_000)

  // P19-C 退役：入口不再直接执行 write_file。当前任务层审批整链（暂停 → 确认 →
  // 落盘 → 终态）见 tests/acceptance/task-approval.test.ts 与 audit-state.test.ts。
})

function textResponse(content: string) {
  return { content, toolCalls: [], stopReason: "end_turn" as const }
}

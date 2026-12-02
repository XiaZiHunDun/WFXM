/**
 * M5: `/v1/wechat/inbound` is the C entry. Smoke-level acceptance: a
 * deterministic rule reply must return the legacy-compatible 201 shape.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeAcceptanceApp, sendWechatMessageC, type AcceptanceApp } from "./harness.js"

let app: AcceptanceApp

beforeAll(async () => {
  app = await makeAcceptanceApp()
})

afterAll(async () => {
  await app.close()
})

describe("acceptance: C entry (/v1/wechat/inbound)", () => {
  it("answers a rule turn with 201 + reply + meta", async () => {
    const result = await sendWechatMessageC(app, { content: "你好" })
    expect(result.status).toBe(201)
    expect(result.reply?.trim().length ?? 0).toBeGreaterThan(0)
    expect(result.finalDecision).toBeDefined()
    expect(result.conversationId).toMatch(/^c-wechat-u-owner/)
  })

  it("/记住 走 durable candidate，确认后可被 /记忆 召回", async () => {
    const marker = `c-entry-memory-${Date.now()}`
    const remember = await sendWechatMessageC(app, { content: `/记住 ${marker}` })
    expect(remember.status).toBe(201)
    expect(remember.reply).toContain("已记录候选记忆")

    const confirm = await sendWechatMessageC(app, { content: "/确认记忆" })
    expect(confirm.status).toBe(201)
    expect(confirm.reply).toContain("已确认记忆")

    const list = await sendWechatMessageC(app, { content: "/记忆" })
    expect(list.status).toBe(201)
    expect(list.reply).toContain(marker)
  })
})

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
})

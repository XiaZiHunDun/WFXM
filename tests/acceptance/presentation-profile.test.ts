/**
 * Phase 9 P3 验收：微信 / demo 呈现 profile 分离。
 *
 * 同一入站回复，带 `x-presentation-profile: demo` 时保留 Markdown，
 * 默认（微信）则清掉 Markdown 标记。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  makeAcceptanceApp,
  sendWechatMessage,
  textEntry,
  type AcceptanceApp,
} from "./harness.js"

describe("acceptance/presentation-profile (P3)", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })
  afterAll(async () => {
    await app.close()
  })

  it("默认微信 profile 去掉 Markdown，demo profile 保留", async () => {
    const reply = "## 完成\n\n**要点**：看 `login.ts`"
    app.setFixtures({ plan: [textEntry(reply), textEntry(reply)] })

    const wechat = await sendWechatMessage(app, { content: "你好" })
    expect(wechat.status).toBe(201)
    expect(wechat.reply).toBe("完成\n\n要点：看 login.ts")

    const demo = await sendWechatMessage(app, {
      content: "你好",
      presentationProfile: "demo",
    })
    expect(demo.status).toBe(201)
    expect(demo.reply).toBe(reply)
  })
})

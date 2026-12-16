/**
 * 集成：生产 C 入口（`/v1/wechat/inbound`）端到端。
 *
 * 覆盖 M2b 之后的唯一入站链路：规则/命令、只读工具、任务派发都经过同一个
 * `ButlerRuntime`，且转录落在管家会话表里（跨轮可续）。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DrizzleButlerSessionStore } from "@butler/persistence"
import {
  makeAcceptanceApp,
  sendWechatMessage,
  textEntry,
  toolCallEntry,
  type AcceptanceApp,
} from "../acceptance/harness.js"

describe("integration: Butler C entry", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp()
  })

  afterAll(async () => {
    await app.close()
  })

  it("同一条入口承载 命令 / 只读工具 / 任务派发", async () => {
    // 1) 渠道命令：不调模型，直接 rule 收口。
    app.setFixtures({ plan: [] })
    const help = await sendWechatMessage(app, {
      content: "/help",
      conversationId: "c-int-c-entry-rule",
    })
    expect(help.status).toBe(201)
    expect(help.finalDecision).toBe("Finish")
    expect(help.toolCalls).toBe(0)

    // 2) 只读工具：agent 轨调用 read_file 后收口。
    app.setFixtures({
      plan: [
        toolCallEntry("read_file", { path: "README.md" }),
        textEntry("README 已读：v5 是微信侧编码管家。"),
      ],
    })
    const read = await sendWechatMessage(app, {
      content: "帮我读 README.md",
      conversationId: "c-int-c-entry-agent",
    })
    expect(read.status).toBe(201)
    expect(read.finalDecision).toBe("Respond")
    expect(read.toolCalls).toBe(1)

    // 3) 任务派发：入口只负责 start_task，执行由任务层承接。
    app.setFixtures({
      plan: [
        toolCallEntry("start_task", { goal: "把登录页的文案改成中文" }),
        textEntry("已交给任务层处理。"),
      ],
    })
    const dispatched = await sendWechatMessage(app, {
      content: "把登录页的文案改成中文",
      conversationId: "c-int-c-entry-task",
    })
    expect(dispatched.status).toBe(201)
    expect(dispatched.reply).toContain("任务层")
    expect(dispatched.toolCalls).toBe(1)
  }, 60_000)

  it("转录写入管家会话表：同一会话两轮后仍能读到历史", async () => {
    const conversationId = "c-int-c-entry-session"
    app.setFixtures({ plan: [textEntry("第一轮回复"), textEntry("第二轮回复")] })

    const first = await sendWechatMessage(app, {
      content: "第一轮问题",
      conversationId,
    })
    const second = await sendWechatMessage(app, {
      content: "第二轮问题",
      conversationId,
    })
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)

    const record = await new DrizzleButlerSessionStore(app.wiring.db).load(conversationId)
    expect(record).not.toBeNull()
    const contents = (record?.messages ?? []).map((message) => message.content)
    expect(contents).toContain("第一轮问题")
    expect(contents).toContain("第一轮回复")
    expect(contents).toContain("第二轮问题")
    expect(contents).toContain("第二轮回复")
  }, 60_000)
})

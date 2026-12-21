/**
 * 验收：真实入站路径下的 `/能力` 对话命令。
 *
 * 走 `/v1/wechat/inbound` → ButlerRuntime preTurn → CapabilityManager，
 * 验证模板提示、待确认请求、`/确认能力` 生效、列表回显与 `--global` 拒绝。
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeAcceptanceApp, sendWechatMessage, type AcceptanceApp } from "./harness.js"

const SKILL = `---\nname: demo\ndescription: demo skill\n---\n\n# demo\n\n执行步骤。`

describe("acceptance/capability-center（真实入站 /能力 命令）", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp({ capabilityCenter: true })
    writeFileSync(join(app.workspaceRoot, "SKILL.md"), SKILL)
  })

  afterAll(async () => {
    await app.close()
  })

  it("returns the MCP manifest template when /能力 安装 mcp has no path", async () => {
    const result = await sendWechatMessage(app, { content: "/能力 安装 mcp" })
    expect(result.status).toBe(201)
    expect(result.reply).toContain("请提供 MCP manifest 路径")
    expect(result.reply).toContain('"schemaVersion":1')
  })

  it("installs a skill through /能力 and /确认能力 via real inbound", async () => {
    const requested = await sendWechatMessage(app, { content: "/能力 安装 skill SKILL.md" })
    expect(requested.status).toBe(201)
    expect(requested.reply).toContain("已创建安装请求")
    const requestId = /请求 (\S+)；/.exec(requested.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()
    expect(app.wiring.capabilities.get("skill:demo")).toBeNull()

    const approved = await sendWechatMessage(app, {
      content: `/确认能力 ${requestId}`,
    })
    expect(approved.status).toBe(201)
    expect(approved.reply).toContain("skill:demo")
    expect(app.wiring.capabilities.get("skill:demo")?.status).toBe("enabled")

    const listed = await sendWechatMessage(app, { content: "/能力" })
    expect(listed.reply).toContain("skill:demo")
    expect(listed.reply).toContain("enabled")
  })

  it("denies non-owner global installs through chat", async () => {
    const result = await sendWechatMessage(app, {
      content: "/能力 安装 skill SKILL.md --global",
    })
    expect(result.status).toBe(201)
    expect(result.reply).toContain("全局能力只能由 Owner 通过控制台安装")
  })
})

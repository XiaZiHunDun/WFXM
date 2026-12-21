import { describe, expect, it } from "vitest"
import { INBOUND_COMMANDS } from "./inbound-command-registry.js"
import { CHANNEL_HELP, composeButlerHelp } from "./command-help.js"

describe("inbound command registry", () => {
  it("handler id 唯一，priority 与迁移前的数组顺序一致", () => {
    const ids = new Set(INBOUND_COMMANDS.map((spec) => spec.id))
    expect(ids.size).toBe(INBOUND_COMMANDS.length)
    expect(INBOUND_COMMANDS.map((spec) => spec.priority)).toEqual([
      10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130,
    ])
  })

  it("渠道帮助只登记已存在的命令，并与 rule 帮助合成 /help", () => {
    const ids = new Set(INBOUND_COMMANDS.map((spec) => spec.id))
    expect(Object.keys(CHANNEL_HELP).filter((id) => !ids.has(id))).toEqual([])
    const help = composeButlerHelp()
    expect(help).toContain("/new <目标>")
    expect(help).toContain("/config")
    expect(help).toContain("/详情")
    expect(help).toContain("/确认记忆")
    expect(help).toContain("/能力")
    expect(help).toContain("/mcp 列表")
  })
})

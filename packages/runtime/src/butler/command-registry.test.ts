import { describe, expect, it } from "vitest"
import { createCommandRegistry } from "./command-registry.js"
import { BUTLER_RULE_COMMANDS, RULE_HELP, matchButlerRule } from "./rule-router.js"

describe("command registry", () => {
  const registry = createCommandRegistry<{ text: string }, string>([
    { id: "late", priority: 20, match: ({ text }) => (text.includes("x") ? "late" : null) },
    { id: "early", priority: 10, match: ({ text }) => (text.includes("x") ? "early" : null) },
    { id: "miss", priority: 5, match: () => null },
  ])

  it("按 priority 取第一条命中，而不是声明顺序", () => {
    expect(registry.resolve({ text: "x" })).toEqual({ id: "early", outcome: "early" })
  })

  it("没有命中时返回 null", () => {
    expect(registry.resolve({ text: "y" })).toBeNull()
  })

  it("重复 id 在构造时直接拒绝", () => {
    expect(() =>
      createCommandRegistry([
        { id: "dup", priority: 10, match: () => "a" },
        { id: "dup", priority: 20, match: () => "b" },
      ]),
    ).toThrow(/duplicate command id/)
  })
})

describe("rule registry", () => {
  it("命令 id 唯一且 priority 升序，保证迁移不改变判定顺序", () => {
    const ids = new Set(BUTLER_RULE_COMMANDS.map((spec) => spec.id))
    expect(ids.size).toBe(BUTLER_RULE_COMMANDS.length)
    const priorities = BUTLER_RULE_COMMANDS.map((spec) => spec.priority)
    expect(priorities).toEqual([...priorities].sort((left, right) => left - right))
  })

  it("help 仍返回完整文案，且由注册表命中", () => {
    const action = matchButlerRule({ content: "/help" })
    expect(action?.kind).toBe("reply")
    expect(action?.kind === "reply" ? action.reply : "").toContain("/new <目标>")
  })

  it("帮助元数据与命令表一一对应，新增命令不会漏文档", () => {
    const specIds = BUTLER_RULE_COMMANDS.map((spec) => spec.id).sort()
    expect(Object.keys(RULE_HELP).sort()).toEqual(specIds)
  })
})

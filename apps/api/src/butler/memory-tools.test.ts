import { describe, expect, it, vi } from "vitest"
import { makeRememberTool } from "./memory-tools.js"

async function run(
  tool: { run: (args: Record<string, unknown>) => Promise<unknown> },
  args: Record<string, unknown> = {},
) {
  return (await tool.run(args)) as { ok: boolean; output?: string; reason?: string }
}

describe("remember tool（P20 P0 记忆写入）", () => {
  it("写候选记忆并回执编号，提示需要确认", async () => {
    const stageMemory = vi.fn(async () => ({ id: "1234abcd-0000-0000-0000-000000000000" }))
    const tool = makeRememberTool({ userId: "u-owner", stageMemory })
    const result = await run(tool, { text: "项目规范：分支命名、测试命令、代码风格" })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("1234abcd")
    expect(result.output).toContain("/确认记忆")
    expect(stageMemory).toHaveBeenCalledWith({
      userId: "u-owner",
      text: "项目规范：分支命名、测试命令、代码风格",
    })
  })

  it("命中相似记忆时回显原记忆，不重复写入", async () => {
    const tool = makeRememberTool({
      userId: "u-owner",
      stageMemory: async () => ({ duplicate: "已有相似记忆（abcd1234，相似度 92%）" }),
    })
    const result = await run(tool, { text: "我偏好先结论后细节" })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("相似")
    expect(result.output).toContain("abcd1234")
  })

  it("缺少内容或未接入候选队列时给出可读原因", async () => {
    const tool = makeRememberTool({ userId: "u-owner", stageMemory: async () => ({ id: "x" }) })
    const empty = await run(tool, { text: "  " })
    expect(empty.ok).toBe(false)
    expect(empty.reason).toContain("记住的内容")

    const missing = await run(makeRememberTool({ userId: "u-owner" }), { text: "记一条" })
    expect(missing.ok).toBe(false)
    expect(missing.reason).toContain("候选队列")
  })
})

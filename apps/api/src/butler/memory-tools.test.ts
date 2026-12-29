import { describe, expect, it, vi } from "vitest"
import { makeMemoryReviewTool, makeRememberTool } from "./memory-tools.js"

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

describe("memory review tools（自然拒绝/确认）", () => {
  it("rejects a candidate by id and reports the discarded short id", async () => {
    const reviewMemory = vi.fn(async () => ({
      ok: true as const,
      id: "1234abcd-0000-0000-0000-000000000000",
    }))
    const tool = makeMemoryReviewTool({ userId: "u-owner", reviewMemory }, "reject")
    const result = await run(tool, { id: "1234abcd" })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("已丢弃候选记忆（1234abcd）")
    expect(reviewMemory).toHaveBeenCalledWith({
      userId: "u-owner",
      id: "1234abcd",
      action: "reject",
    })
  })

  it("confirms a candidate by id and surfaces supersede info", async () => {
    const tool = makeMemoryReviewTool(
      {
        userId: "u-owner",
        reviewMemory: async () => ({
          ok: true,
          id: "5678efgh-0000-0000-0000-000000000000",
          supersededId: "1111aaaa-0000-0000-0000-000000000000",
        }),
      },
      "confirm",
    )
    const result = await run(tool, { id: "5678efgh" })

    expect(result.ok).toBe(true)
    expect(result.output).toContain("已确认记忆（5678efgh）")
    expect(result.output).toContain("1111aaaa")
  })

  it("requires an explicit candidate id and reports review failures", async () => {
    const missingId = await run(
      makeMemoryReviewTool({ userId: "u-owner", reviewMemory: async () => null }, "reject"),
      { id: " " },
    )
    expect(missingId.ok).toBe(false)
    expect(missingId.reason).toContain("短编号")

    const notFound = await run(
      makeMemoryReviewTool(
        {
          userId: "u-owner",
          reviewMemory: async () => ({ ok: false, reason: "没有找到对应的待审记忆。" }),
        },
        "reject",
      ),
      { id: "deadbeef" },
    )
    expect(notFound.ok).toBe(false)
    expect(notFound.reason).toContain("没有找到")
  })
})

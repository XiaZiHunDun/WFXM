import { describe, expect, it } from "vitest"
import { createReminderStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import type { KeylessWebSearcher } from "@butler/runtime/web/index.js"
import type { Wiring } from "../bootstrap/wiring.js"
import { createButlerExtraTools } from "./extra-tools.js"
import { makeWebSearchTool } from "./web-search-tools.js"

function fakeSearcher(
  outcome: Awaited<ReturnType<KeylessWebSearcher["search"]>>,
  calls?: { readonly query: string; readonly maxResults: number }[],
): KeylessWebSearcher {
  return {
    async search(query, maxResults) {
      calls?.push({ query, maxResults })
      return outcome
    },
  }
}

describe("管家 web_search（无 key 浏览器检索）", () => {
  it("返回带非可信标注的检索结果", async () => {
    const calls: { readonly query: string; readonly maxResults: number }[] = []
    const tool = makeWebSearchTool({
      searcher: fakeSearcher(
        {
          ok: true,
          engine: "bing",
          results: [{ title: "空气净化器对比", url: "https://example.com/a", snippet: "参数" }],
        },
        calls,
      ),
    })
    const result = await tool.run({ query: "空气净化器 对比", maxResults: 3 })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.output).toContain("非可信")
      expect(result.output).toContain("https://example.com/a")
    }
    expect(calls).toEqual([{ query: "空气净化器 对比", maxResults: 3 }])
  })

  it("缺参数或检索失败返回可读错误", async () => {
    const missing = makeWebSearchTool({
      searcher: fakeSearcher({ ok: true, engine: "bing", results: [] }),
    })
    await expect(missing.run({ query: "" })).resolves.toEqual({
      ok: false,
      reason: "需要提供检索关键词 query。",
    })
    const failed = makeWebSearchTool({
      searcher: fakeSearcher({ ok: false, reason: "navigate timeout" }),
    })
    await expect(failed.run({ query: "q" })).resolves.toEqual({
      ok: false,
      reason: "navigate timeout",
    })
  })

  it("通过 extra-tools 注入到管家工具面，且 BUTLER_V5_WEB=0 可关闭", async () => {
    const wiring = {} as unknown as Wiring
    const searcher = fakeSearcher({
      ok: true,
      engine: "bing",
      results: [{ title: "A", url: "https://a.example", snippet: "alpha" }],
    })
    const extraTools = createButlerExtraTools({
      wiring,
      env: {},
      projects: {},
      keylessWebSearch: searcher,
    })
    const input = { conversationId: "conv-1", userId: "u-owner", content: "查一下最新信息" }
    const tools = extraTools(input)
    const webSearch = tools.find((tool) => tool.spec.name === "web_search")
    expect(webSearch).toBeDefined()
    await expect(webSearch?.execute({ query: "q" }, {} as never)).resolves.toContain("非可信")

    const disabled = createButlerExtraTools({
      wiring,
      env: { BUTLER_V5_WEB: "0" },
      projects: {},
      keylessWebSearch: searcher,
    })
    expect(disabled(input).map((tool) => tool.spec.name)).not.toContain("web_search")
  })

  it("registers reminder tools even without a project id", async () => {
    const db = await makeTestDb()
    try {
      const wiring = { reminderStore: createReminderStore(db.db) } as unknown as Wiring
      const extraTools = createButlerExtraTools({ wiring, env: {}, projects: {} })
      const input = { conversationId: "conv-1", userId: "u-owner", content: "明早提醒我开会" }
      const names = extraTools(input).map((tool) => tool.spec.name)
      expect(names).toContain("create_reminder")
      expect(names).toContain("list_reminders")
      expect(names).toContain("cancel_reminder")
    } finally {
      await db.close()
    }
  })
})

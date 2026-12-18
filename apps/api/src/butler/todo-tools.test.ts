import { describe, expect, it } from "vitest"
import { createTodoStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import {
  TODO_LLM_TOOLS,
  makeTodoCompleteTool,
  makeTodoCreateTool,
  makeTodoDeleteTool,
  makeTodoListTool,
  makeTodoUpdateTool,
} from "./todo-tools.js"

const NOW_MS = Date.UTC(2026, 11, 16, 2, 0)

async function run(
  tool: { run: (args: Record<string, unknown>) => Promise<unknown> },
  args: Record<string, unknown> = {},
) {
  return (await tool.run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("todo tools（P20 P0 待办）", () => {
  it("describes dueAt faithfully so models do not invent times", () => {
    const create = TODO_LLM_TOOLS.find((tool) => tool.name === "todo_create")
    expect(create?.description).toContain("不要自行编造具体时刻")
    expect(create?.description).toContain("不同截止时间的事项请分别创建")
  })

  it("一次性添加多条并按紧急程度列出", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const ctx = {
        conversationId: "c1",
        wechatUserId: "u-owner",
        todoStore: store,
        nowMs: () => NOW_MS,
      }

      const created = await run(makeTodoCreateTool(ctx), {
        titles: ["买牛奶", "交房租", "预约体检"],
      })
      expect(created.ok).toBe(true)
      expect(created.output).toContain("已加入待办（3 条）")
      expect(created.meta?.["todoIds"]).toHaveLength(3)

      await run(makeTodoCreateTool(ctx), {
        titles: ["写季度总结"],
        priority: "high",
        dueAt: "2026-12-18 18:00",
      })
      const listed = await run(makeTodoListTool(ctx), {})
      expect(listed.ok).toBe(true)
      expect(listed.output?.indexOf("写季度总结")).toBeLessThan(
        listed.output?.indexOf("买牛奶") ?? -1,
      )
      expect(listed.output).toContain("优先级高")
      expect(listed.output).toContain("截止 2026-12-18 18:00")
    } finally {
      await db.close()
    }
  })

  it("按清单分组，支持修改截止时间与备注", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const ctx = {
        conversationId: "c1",
        wechatUserId: "u-owner",
        todoStore: store,
        nowMs: () => NOW_MS,
      }

      await run(makeTodoCreateTool(ctx), {
        titles: ["找房", "打包", "改地址", "退租"],
        listName: "搬家",
      })
      const moved = await run(makeTodoUpdateTool(ctx), {
        query: "打包",
        dueAt: "2026-12-20 20:00",
        notes: "先装箱子",
      })
      expect(moved.ok).toBe(true)
      expect(moved.output).toContain("清单 搬家")
      expect(moved.output).toContain("备注 先装箱子")

      const listed = await run(makeTodoListTool(ctx), { listName: "搬家" })
      expect(listed.output).toContain("待办（4 条）")
    } finally {
      await db.close()
    }
  })

  it("完成与删除按关键词定位，多条命中时回候选", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const ctx = {
        conversationId: "c1",
        wechatUserId: "u-owner",
        todoStore: store,
        nowMs: () => NOW_MS,
      }

      await run(makeTodoCreateTool(ctx), { titles: ["买牛奶", "买鸡蛋"] })
      const ambiguous = await run(makeTodoCompleteTool(ctx), { query: "买" })
      expect(ambiguous.ok).toBe(true)
      expect(ambiguous.output).toContain("找到多条匹配的待办")
      expect(ambiguous.output).toContain("（id=")

      const completed = await run(makeTodoCompleteTool(ctx), { query: "牛奶" })
      expect(completed.ok).toBe(true)
      expect(completed.output).toContain("已完成：买牛奶")

      const deleted = await run(makeTodoDeleteTool(ctx), { query: "鸡蛋" })
      expect(deleted.ok).toBe(true)
      expect(deleted.output).toContain("已删除待办：买鸡蛋")
    } finally {
      await db.close()
    }
  })

  it("长期未完成筛选与参数校验", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const ctx = {
        conversationId: "c1",
        wechatUserId: "u-owner",
        todoStore: store,
        nowMs: () => NOW_MS,
      }
      const old = NOW_MS - 40 * 24 * 60 * 60 * 1000
      await store.create({
        id: crypto.randomUUID(),
        subject: "u-owner",
        listName: "",
        title: "旧待办",
        notes: "",
        status: "open",
        priority: "normal",
        dueAtMs: null,
        completedAtMs: null,
        createdAtMs: old,
        updatedAtMs: old,
      })

      const stale = await run(makeTodoListTool(ctx), { staleDays: 30 })
      expect(stale.output).toContain("创建超过 30 天仍未完成")
      expect(stale.output).toContain("旧待办")

      const invalid = await run(makeTodoCreateTool(ctx), { titles: [] })
      expect(invalid.ok).toBe(false)
      expect(invalid.reason).toContain("至少一条")

      const badTime = await run(makeTodoCreateTool(ctx), { titles: ["x"], dueAt: "明天" })
      expect(badTime.ok).toBe(false)

      const noStore = await run(makeTodoListTool({ conversationId: "c1" }), {})
      expect(noStore.ok).toBe(false)
      expect(noStore.reason).toContain("暂不可用")
    } finally {
      await db.close()
    }
  })
})

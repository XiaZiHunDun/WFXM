import { describe, expect, it } from "vitest"
import { createInventoryStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeInventoryTools, type InventoryToolContext } from "./inventory-tools.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function context(store: ReturnType<typeof createInventoryStore>): InventoryToolContext {
  return {
    conversationId: "c1",
    wechatUserId: "u-owner",
    inventoryStore: store,
    nowMs: () => NOW,
  }
}

function tool(store: ReturnType<typeof createInventoryStore>, name: string) {
  const found = makeInventoryTools(context(store)).find((item) => item.name === name)
  if (!found) throw new Error(`tool not found: ${name}`)
  return found
}

async function run(
  store: ReturnType<typeof createInventoryStore>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; output?: string; reason?: string; meta?: Record<string, unknown> }> {
  return (await tool(store, name).run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("inventory tools", () => {
  it("adds items and labels expiry state", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      const added = await run(store, "inventory_add", {
        name: "牛奶",
        quantity: 2,
        unit: "盒",
        category: "乳制品",
        expiresAt: "2026-12-18",
      })
      expect(added.ok).toBe(true)
      expect(added.output).toContain("已加入库存")
      expect(added.output).toContain("牛奶 2盒")
      expect(added.output).toContain("还剩 2 天")
      expect(added.output).toContain("2026-12-18 23:59")

      await run(store, "inventory_add", { name: "酸奶", expiresAt: "2026-12-15" })
      await run(store, "inventory_add", { name: "鸡蛋", expiresAt: "2026-12-16 08:00" })
      await run(store, "inventory_add", { name: "大米" })

      const list = await run(store, "inventory_list")
      expect(list.ok).toBe(true)
      expect(list.output).toContain("已过期 1 天")
      expect(list.output).toContain("今天到期")
      expect(list.output).toContain("未设过期")
      expect(list.output).toContain("酸奶 1份")

      const soon = await run(store, "inventory_list", { withinDays: 0 })
      expect(soon.output).toContain("酸奶")
      expect(soon.output).toContain("鸡蛋")
      expect(soon.output).not.toContain("牛奶")
      expect(soon.output).not.toContain("大米")

      const keyword = await run(store, "inventory_list", { keyword: "乳制品" })
      expect(keyword.output).toContain("牛奶")
      expect(keyword.output).not.toContain("酸奶")
    } finally {
      await db.close()
    }
  })

  it("updates and clears expiry, then deletes by query", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      await run(store, "inventory_add", { name: "牛奶", quantity: 2, expiresAt: "2026-12-18" })

      const updated = await run(store, "inventory_update", {
        query: "牛奶",
        quantity: 1,
        expiresAt: "",
      })
      expect(updated.ok).toBe(true)
      expect(updated.output).toContain("已更新库存")
      expect(updated.output).toContain("牛奶 1份")
      expect(updated.output).toContain("未设过期")

      const removed = await run(store, "inventory_delete", { query: "牛奶" })
      expect(removed.ok).toBe(true)
      expect(removed.output).toContain("已删除库存")
      expect(await store.listBySubject({ subject: "u-owner" })).toHaveLength(0)
    } finally {
      await db.close()
    }
  })

  it("asks for a specific item when query matches several", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      await run(store, "inventory_add", { name: "牛奶" })
      await run(store, "inventory_add", { name: "牛奶饼干" })

      const ambiguous = await run(store, "inventory_update", { query: "牛奶", quantity: 3 })
      expect(ambiguous.ok).toBe(true)
      expect(ambiguous.output).toContain("多条")
      expect(ambiguous.output).toContain("（id=")
      const ids = ambiguous.meta?.itemIds as string[]
      expect(ids).toHaveLength(2)

      const deleteCandidates = await run(store, "inventory_delete", { query: "牛奶" })
      expect(deleteCandidates.ok).toBe(true)
      expect(deleteCandidates.output).toContain("多条")
      expect(deleteCandidates.output).toContain("（id=")

      const updated = await run(store, "inventory_update", { id: ids[0], quantity: 3 })
      expect(updated.ok).toBe(true)
      const removed = await run(store, "inventory_delete", { id: ids[1] })
      expect(removed.ok).toBe(true)
      expect(await store.listBySubject({ subject: "u-owner" })).toHaveLength(1)
    } finally {
      await db.close()
    }
  })

  it("列表超过 200 条时提示截断", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      for (let i = 1; i <= 201; i++) {
        await store.create({
          id: crypto.randomUUID(),
          subject: "u-owner",
          name: `物品${i}`,
          quantity: 1,
          unit: "件",
          category: "",
          expiresAtMs: null,
          note: "",
          createdAtMs: NOW,
          updatedAtMs: NOW,
        })
      }
      const result = await run(store, "inventory_list")
      expect(result.ok).toBe(true)
      expect(result.output).toContain("（仅显示最近 200 条）")
      expect(result.meta?.itemIds).toHaveLength(200)
    } finally {
      await db.close()
    }
  })

  it("rejects invalid input and missing targets", async () => {
    const db = await makeTestDb()
    try {
      const store = createInventoryStore(db.db)
      expect((await run(store, "inventory_add", { name: "" })).ok).toBe(false)
      expect((await run(store, "inventory_add", { name: "牛奶", quantity: 0 })).ok).toBe(false)
      expect(
        (await run(store, "inventory_add", { name: "牛奶", expiresAt: "2026-02-30" })).ok,
      ).toBe(false)
      expect((await run(store, "inventory_list")).output).toContain("没有匹配")
      expect((await run(store, "inventory_delete", { query: "不存在" })).ok).toBe(false)
      expect((await run(store, "inventory_update", { query: "不存在", quantity: 2 })).ok).toBe(
        false,
      )
    } finally {
      await db.close()
    }
  })
})

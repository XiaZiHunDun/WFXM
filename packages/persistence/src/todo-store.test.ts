import { describe, expect, it } from "vitest"
import { makeTestDb } from "./testing.js"
import { createTodoStore, type TodoRecord } from "./todo-store.js"

function record(overrides: Partial<TodoRecord> = {}): TodoRecord {
  const nowMs = Date.UTC(2026, 11, 16, 2, 0)
  return {
    id: crypto.randomUUID(),
    subject: "u-owner",
    listName: "",
    title: "买牛奶",
    notes: "",
    status: "open",
    priority: "normal",
    dueAtMs: null,
    completedAtMs: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    ...overrides,
  }
}

describe("todo store", () => {
  it("creates, lists and filters by status and list", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const milk = await store.create(record())
      await store.create(record({ title: "找房", listName: "搬家", priority: "high" }))

      const open = await store.listBySubject({ subject: "u-owner", status: "open" })
      expect(open.map((row) => row.title)).toEqual(["买牛奶", "找房"])

      const moving = await store.listBySubject({ subject: "u-owner", listName: "搬家" })
      expect(moving).toHaveLength(1)
      expect(moving[0]?.priority).toBe("high")

      await store.update({ id: milk.id, subject: "u-owner", patch: { status: "done" } })
      expect(await store.countOpenBySubject("u-owner")).toBe(1)
    } finally {
      await db.close()
    }
  })

  it("updates due time, clears it, and enforces subject ownership", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const todo = await store.create(record({ dueAtMs: Date.UTC(2026, 11, 18, 10, 0) }))

      const updated = await store.update({
        id: todo.id,
        subject: "u-owner",
        patch: { dueAtMs: null, notes: "空腹" },
      })
      expect(updated?.dueAtMs).toBeNull()
      expect(updated?.notes).toBe("空腹")

      expect(
        await store.update({ id: todo.id, subject: "other", patch: { title: "x" } }),
      ).toBeNull()
      expect(await store.remove({ id: todo.id, subject: "other" })).toBe(false)
      expect(await store.remove({ id: todo.id, subject: "u-owner" })).toBe(true)
      expect(await store.get(todo.id)).toBeNull()
    } finally {
      await db.close()
    }
  })

  it("lists stale open todos by creation time", async () => {
    const db = await makeTestDb()
    try {
      const store = createTodoStore(db.db)
      const nowMs = Date.UTC(2026, 11, 16, 2, 0)
      const oldMs = nowMs - 40 * 24 * 60 * 60 * 1000
      await store.create(record({ title: "旧待办", createdAtMs: oldMs, updatedAtMs: oldMs }))
      await store.create(record({ title: "新待办" }))

      const stale = await store.listStale({
        subject: "u-owner",
        createdBeforeMs: nowMs - 30 * 24 * 60 * 60 * 1000,
      })
      expect(stale.map((row) => row.title)).toEqual(["旧待办"])
    } finally {
      await db.close()
    }
  })
})

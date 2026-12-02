import { sql } from "drizzle-orm"
import { describe, expect, it } from "vitest"
import type { ButlerSessionRecord } from "@butler/ports/core/butler-session.js"
import { DrizzleButlerSessionStore } from "./butler-session-store.js"
import { makeTestDb } from "./testing.js"

function record(overrides: Partial<ButlerSessionRecord> = {}): ButlerSessionRecord {
  return {
    conversationId: "conv-1",
    userId: "user-1",
    projectId: "proj-1",
    messages: [
      { role: "user", content: "帮我看看登录超时" },
      { role: "assistant", content: "先看网关日志。" },
    ],
    createdAt: "2026-11-17T00:00:00.000Z",
    updatedAt: "2026-11-17T00:01:00.000Z",
    ...overrides,
  }
}

describe("DrizzleButlerSessionStore", () => {
  it("round-trips a session transcript", async () => {
    const db = await makeTestDb()
    try {
      const store = new DrizzleButlerSessionStore(db)
      await store.save(record())

      const loaded = await store.load("conv-1")
      expect(loaded).toEqual(record())
    } finally {
      await db.close()
    }
  })

  it("round-trips an optional summary and a missing project", async () => {
    const db = await makeTestDb()
    try {
      const store = new DrizzleButlerSessionStore(db)
      const input: ButlerSessionRecord = {
        conversationId: "conv-2",
        userId: "user-1",
        messages: [{ role: "user", content: "hi" }],
        summary: "用户打了招呼。",
        createdAt: "2026-11-17T00:00:00.000Z",
        updatedAt: "2026-11-17T00:00:00.000Z",
      }
      await store.save(input)

      const loaded = await store.load("conv-2")
      expect(loaded).toEqual(input)
      expect(loaded?.projectId).toBeUndefined()
    } finally {
      await db.close()
    }
  })

  it("updates an existing session without resetting createdAt", async () => {
    const db = await makeTestDb()
    try {
      const store = new DrizzleButlerSessionStore(db)
      await store.save(record())
      await store.save(
        record({
          messages: [
            { role: "user", content: "帮我看看登录超时" },
            { role: "assistant", content: "先看网关日志。" },
            { role: "user", content: "好" },
          ],
          summary: "已给出排查方向。",
          updatedAt: "2026-11-17T00:05:00.000Z",
        }),
      )

      const loaded = await store.load("conv-1")
      expect(loaded?.messages).toHaveLength(3)
      expect(loaded?.summary).toBe("已给出排查方向。")
      expect(loaded?.createdAt).toBe("2026-11-17T00:00:00.000Z")
      expect(loaded?.updatedAt).toBe("2026-11-17T00:05:00.000Z")
    } finally {
      await db.close()
    }
  })

  it("deletes a session and returns null for unknown ids", async () => {
    const db = await makeTestDb()
    try {
      const store = new DrizzleButlerSessionStore(db)
      await store.save(record())
      await store.delete("conv-1")

      expect(await store.load("conv-1")).toBeNull()
      expect(await store.load("missing")).toBeNull()
    } finally {
      await db.close()
    }
  })

  describe("search", () => {
    it("finds cross-session hits for the same owner", async () => {
      const db = await makeTestDb()
      try {
        const store = new DrizzleButlerSessionStore(db)
        await store.save(record())
        await store.save(
          record({
            conversationId: "conv-2",
            projectId: "proj-2",
            messages: [{ role: "user", content: "部署脚本报错了" }],
            updatedAt: "2026-11-18T00:00:00.000Z",
          }),
        )

        const hits = await store.search({ userId: "user-1", query: "登录" })
        expect(hits).toHaveLength(1)
        expect(hits[0]?.conversationId).toBe("conv-1")
        expect(hits[0]?.snippet).toContain("登录")
      } finally {
        await db.close()
      }
    })

    it("never returns another owner's sessions", async () => {
      const db = await makeTestDb()
      try {
        const store = new DrizzleButlerSessionStore(db)
        await store.save(record())
        await store.save(
          record({
            conversationId: "conv-other",
            userId: "user-2",
            messages: [{ role: "user", content: "登录也超时" }],
          }),
        )

        const hits = await store.search({ userId: "user-1", query: "登录" })
        expect(hits.map((hit) => hit.conversationId)).toEqual(["conv-1"])
      } finally {
        await db.close()
      }
    })

    it("narrows by projectId", async () => {
      const db = await makeTestDb()
      try {
        const store = new DrizzleButlerSessionStore(db)
        await store.save(record())
        await store.save(
          record({
            conversationId: "conv-2",
            projectId: "proj-2",
            messages: [{ role: "user", content: "登录也超时" }],
          }),
        )

        const hits = await store.search({ userId: "user-1", query: "登录", projectId: "proj-2" })
        expect(hits.map((hit) => hit.conversationId)).toEqual(["conv-2"])
      } finally {
        await db.close()
      }
    })

    it("respects the result limit", async () => {
      const db = await makeTestDb()
      try {
        const store = new DrizzleButlerSessionStore(db)
        for (let index = 0; index < 3; index += 1) {
          await store.save(
            record({
              conversationId: `conv-${index}`,
              messages: [{ role: "user", content: "登录问题" }],
            }),
          )
        }

        const hits = await store.search({ userId: "user-1", query: "登录", limit: 2 })
        expect(hits).toHaveLength(2)
      } finally {
        await db.close()
      }
    })

    it("falls back to ILIKE when the FTS column is unavailable", async () => {
      const db = await makeTestDb()
      try {
        const store = new DrizzleButlerSessionStore(db)
        await store.save(record())
        await db.execute(sql`ALTER TABLE butler_sessions DROP COLUMN search_vector`)

        const hits = await store.search({ userId: "user-1", query: "登录" })
        expect(hits).toHaveLength(1)
        expect(hits[0]?.snippet).toContain("登录")
      } finally {
        await db.close()
      }
    })
  })
})

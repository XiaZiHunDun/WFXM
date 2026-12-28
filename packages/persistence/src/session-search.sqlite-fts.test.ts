import { describe, expect, it } from "vitest"
import { isSqliteNativeAvailable } from "./sqlite/probe-sqlite-native.js"
import { openSqliteSessionStore } from "./sqlite/butler-session-sqlite-store.js"

const sqliteIt = isSqliteNativeAvailable() ? it : it.skip

describe("sqlite FTS session_search", () => {
  sqliteIt("openSqliteSessionStore and FTS+LIKE parity with like-only on same corpus", async () => {
    const opened = openSqliteSessionStore({ NODE_ENV: "test", VITEST: "true" })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const { store, close } = opened.value
    try {
      await store.save({
        conversationId: "c1",
        userId: "u1",
        projectId: "p1",
        messages: [{ role: "user", content: "登录超时需要看网关" }],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      })
      await store.save({
        conversationId: "c2",
        userId: "u1",
        projectId: "p2",
        messages: [{ role: "user", content: "部署失败" }],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
      })

      const query = { userId: "u1", query: "登录", limit: 5 }
      const ftsHits = await store.search(query)
      const likeHits = await store.searchLikeOnly(query)
      expect(new Set(ftsHits.map((h) => h.conversationId))).toEqual(
        new Set(likeHits.map((h) => h.conversationId)),
      )
      expect(ftsHits[0]?.conversationId).toBe("c1")
    } finally {
      close()
    }
  })
})

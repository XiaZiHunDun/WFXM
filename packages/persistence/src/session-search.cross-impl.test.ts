import { describe, expect, it } from "vitest"
import type { ButlerSessionRecord } from "@butler/ports/core/butler-session.js"
import { createButlerSessionStore } from "./butler-session-store.js"
import { isSqliteNativeAvailable } from "./sqlite/probe-sqlite-native.js"
import { makeTestDb, makeTestSqliteDb } from "./testing.js"

function seed(
  userId: string,
  conversationId: string,
  content: string,
  projectId = "p1",
): ButlerSessionRecord {
  return {
    conversationId,
    userId,
    projectId,
    messages: [{ role: "user", content }],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  }
}

describe("session_search cross-impl (postgres-fts vs like-only)", () => {
  it("returns the same conversationId set for Chinese substring queries", async () => {
    const db = await makeTestDb()
    try {
      const fts = createButlerSessionStore(db, { sessionSearch: "postgres-fts" })
      const like = createButlerSessionStore(db, { sessionSearch: "like-only" })
      await fts.save(seed("u1", "c1", "登录超时需要排查网关"))
      await fts.save(seed("u1", "c2", "部署脚本执行失败", "p2"))
      await fts.save(seed("u2", "c3", "登录也失败"))

      const query = { userId: "u1", query: "登录", limit: 5 }
      const ftsHits = await fts.search(query)
      const likeHits = await like.search(query)
      const ftsIds = new Set(ftsHits.map((h) => h.conversationId))
      const likeIds = new Set(likeHits.map((h) => h.conversationId))
      expect(likeIds).toEqual(ftsIds)
    } finally {
      await db.close()
    }
  })
})

const sqliteCrossIt = isSqliteNativeAvailable() ? it : it.skip

describe("session_search cross-impl (pglite vs sqlite embedded)", () => {
  sqliteCrossIt("returns the same conversationId set for Chinese substring queries", async () => {
    const pg = await makeTestDb()
    const sq = makeTestSqliteDb()
    try {
      const pgStore = createButlerSessionStore(pg, { sessionSearch: "postgres-fts" })
      const sqStore = createButlerSessionStore(sq.db)
      const records = [
        seed("u1", "c1", "登录超时需要排查网关"),
        seed("u1", "c2", "部署脚本执行失败", "p2"),
        seed("u2", "c3", "登录也失败"),
      ]
      for (const record of records) {
        await pgStore.save(record)
        await sqStore.save(record)
      }
      const query = { userId: "u1", query: "登录", limit: 5 }
      const pgIds = new Set((await pgStore.search(query)).map((h) => h.conversationId))
      const sqIds = new Set((await sqStore.search(query)).map((h) => h.conversationId))
      expect(sqIds).toEqual(pgIds)
    } finally {
      await pg.close()
      await sq.close()
    }
  })
})

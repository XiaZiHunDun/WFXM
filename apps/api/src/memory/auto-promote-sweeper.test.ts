import { describe, expect, it, vi } from "vitest"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { runAutoPromoteTick } from "./auto-promote-sweeper.js"

describe("auto-promote sweeper G4 eligibility", () => {
  it("does not promote session-summary message candidates", async () => {
    const db = await makeTestDb()
    const store = createDurableMemoryStore(db.db)
    const oldMs = Date.now() - 4 * 24 * 3600 * 1000
    const session = createDurableMemoryRecord({
      subject: "owner",
      content: "摘要事实",
      sourceKind: "message",
      status: "candidate",
      provenance: { messageId: "s1", note: "intake:session-summary" },
      nowMs: oldMs,
    })
    const owner = createDurableMemoryRecord({
      subject: "owner",
      content: "显式记住",
      sourceKind: "owner",
      status: "candidate",
      provenance: { note: "intake:explicit-remember project:WFXM" },
      nowMs: oldMs,
    })
    if (!session.ok || !owner.ok) throw new Error("seed")
    await store.create(session.value)
    await store.create(owner.value)

    const logger = { info: vi.fn(), error: vi.fn() }
    const result = await runAutoPromoteTick({
      wiring: { durableMemoryStore: store },
      config: { enabled: true, windowMs: 3 * 24 * 3600 * 1000, sweepLimit: 10 },
      logger,
    })
    expect(result.promoted).toBe(1)
    const confirmed = await store.listBySubject({ subject: "owner", status: "confirmed" })
    expect(confirmed).toHaveLength(1)
    expect(confirmed[0]?.provenance.note).toContain("explicit-remember")
    await db.close()
  })
})

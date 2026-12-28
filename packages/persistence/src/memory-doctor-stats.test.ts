import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import { createDurableMemoryStore } from "./durable-memory-store.js"
import { collectMemoryDoctorStats } from "./memory-doctor-stats.js"
import { openButlerDatabase } from "./db-open.js"

describe("collectMemoryDoctorStats", () => {
  it("counts durable memory rows by status", async () => {
    const opened = await openButlerDatabase({
      BUTLER_V5_DB: "pglite",
      VITEST: "true",
      NODE_ENV: "test",
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const store = createDurableMemoryStore(opened.value.db)
    const subject = `doctor-stats-${crypto.randomUUID()}`
    try {
      const c1 = createDurableMemoryRecord({
        subject,
        content: "candidate one",
        sourceKind: "owner",
        status: "candidate",
        nowMs: Date.now() - 2 * 24 * 3_600_000,
      })
      const c2 = createDurableMemoryRecord({
        subject,
        content: "confirmed",
        sourceKind: "owner",
        status: "confirmed",
      })
      if (!c1.ok || !c2.ok) throw new Error("fixture")
      await store.create(c1.value)
      await store.create(c2.value)

      const stats = await collectMemoryDoctorStats(opened.value.db, subject)
      expect(stats.candidatesPending).toBe(1)
      expect(stats.confirmedActive).toBe(1)
      expect(stats.oldestCandidateAgeMs).not.toBeNull()
    } finally {
      await opened.value.close()
    }
  })
})

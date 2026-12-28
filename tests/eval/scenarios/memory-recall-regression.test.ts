import { describe, expect, it } from "vitest"
import {
  DEFAULT_RETRIEVAL_PLAN,
  createDurableMemoryRecord,
  evaluateBuiltinMemoryRecallInvariants,
  rejectDurableMemory,
  selectDurableForOrchestrator,
} from "@butler/domain"
import { loadDurableMemorySystemPrefix } from "../../../apps/api/src/memory/durable-memory-inject.js"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { evaluateEvalGate } from "../gate.js"

describe("memory recall regression (M8 eval)", () => {
  it("eval-gate stays green when only builtin memory invariants are attached", () => {
    const memory = evaluateBuiltinMemoryRecallInvariants(1_700_000_000_000)
    const gate = evaluateEvalGate({
      toolSelection: {
        cases: 0,
        recallFull: 0,
        exactFull: 0,
        strictExactFull: 0,
        recall: 1,
        precision: 1,
        exactRate: 1,
        strictExactRate: 1,
      },
      experiences: [],
      memoryInvariants: memory,
    })
    expect(memory.pass).toBe(true)
    expect(gate.pass).toBe(true)
  })

  it("forget (reject) removes fact from orchestrated recall", async () => {
    const db = await makeTestDb()
    try {
      const store = createDurableMemoryStore(db.db)
      const subject = "owner-forget-eval"
      const made = createDurableMemoryRecord({
        subject,
        content: "secret-eval-fact-xyz",
        sourceKind: "owner",
        status: "confirmed",
      })
      if (!made.ok) throw new Error(made.reason)
      await store.create(made.value)
      const rejected = rejectDurableMemory(made.value, Date.now())
      await store.update(rejected)

      const rows = await store.listBySubject({ subject, status: "confirmed", limit: 20 })
      const selected = selectDurableForOrchestrator({
        records: rows,
        query: "secret-eval",
        nowMs: Date.now(),
        plan: DEFAULT_RETRIEVAL_PLAN,
      })
      expect(selected).toHaveLength(0)

      const prefix = await loadDurableMemorySystemPrefix({
        store,
        subject,
        query: "secret-eval",
        env: { BUTLER_V5_DURABLE_MEMORY: "1" },
      })
      expect(prefix).toBeNull()
    } finally {
      await db.close()
    }
  })
})

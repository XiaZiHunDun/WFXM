import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import { runMemoryConsolidationTick } from "./memory-consolidation-sweeper.js"
import { parseMemoryConsolidationConfig } from "./memory-consolidation-config.js"
import type { DurableMemoryStore } from "@butler/persistence"
import type { Wiring } from "../bootstrap/wiring.js"

function wiringWithStore(store: DurableMemoryStore): Wiring {
  return {
    version: "v5",
    workerId: "test",
    eventBridge: {} as Wiring["eventBridge"],
    runtimeStore: {} as Wiring["runtimeStore"],
    runEngine: {} as Wiring["runEngine"],
    db: {} as Wiring["db"],
    backfillConversation: async () => undefined,
    mcp: {
      runtimeTools: [],
      llmTools: [],
      mode: "off",
      discovered: [],
      servers: [],
      serverIdByCapability: {},
    },
    capabilities: {} as Wiring["capabilities"],
    durableMemoryStore: store,
    documentStore: null,
    attachmentStore: null,
    attachmentService: null,
    artifactService: null,
    projectKnowledgeStore: null,
    procedureStore: null,
    taskStore: null,
    reminderStore: null,
    todoStore: null,
    calendarStore: null,
    ledgerStore: null,
    birthdayStore: null,
    inventoryStore: null,
    healthStore: null,
    traceStore: null,
    inboundReceiptStore: {} as Wiring["inboundReceiptStore"],
    incidentService: null,
    channels: new Map(),
  }
}

describe("memory consolidation sweeper", () => {
  it("merges similar confirmed rows into a new candidate", async () => {
    const rows = new Map<
      string,
      ReturnType<typeof createDurableMemoryRecord> extends { ok: true; value: infer V } ? V : never
    >()
    const store: DurableMemoryStore = {
      async create(record) {
        rows.set(record.id, record)
        return record
      },
      async get(id) {
        return rows.get(id) ?? null
      },
      async update(record) {
        rows.set(record.id, record)
        return record
      },
      async delete(id) {
        return rows.delete(id)
      },
      async listBySubject(input) {
        return [...rows.values()].filter(
          (r) => r.subject === input.subject && (!input.status || r.status === input.status),
        )
      },
      async countBySubject() {
        return 0
      },
      async listExpiredCandidates() {
        return []
      },
      async markExpired() {
        return []
      },
      async findCandidatesForDedup() {
        return []
      },
      async findAutoPromoteCandidates() {
        return []
      },
      async markAutoPromoted() {
        return 0
      },
      async rollbackAutoPromoted() {
        return null
      },
      async deleteBySourceMessageId() {
        return 0
      },
      async deleteBySourceDocumentId() {
        return 0
      },
      async listConsolidationSubjects() {
        return ["owner-z"]
      },
      async applyConsolidation(input) {
        rows.set(input.proposal.id, input.proposal)
        let archived = 0
        for (const id of input.archiveIds) {
          const row = rows.get(id)
          if (row?.status === "confirmed") {
            rows.set(id, {
              ...row,
              status: "consolidated",
              consolidatedIntoMemoryId: input.proposal.id,
            })
            archived += 1
          }
        }
        return { archived }
      },
    }

    const a = createDurableMemoryRecord({
      id: "c1",
      subject: "owner-z",
      content: "喜欢简洁回复",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: 100,
    })
    const b = createDurableMemoryRecord({
      id: "c2",
      subject: "owner-z",
      content: "喜欢简洁回复。",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: 200,
    })
    if (!a.ok || !b.ok) throw new Error("fixture")
    await store.create(a.value)
    await store.create(b.value)

    const config = parseMemoryConsolidationConfig({
      BUTLER_V5_MEMORY_CONSOLIDATION: "1",
    })
    const result = await runMemoryConsolidationTick({
      wiring: wiringWithStore(store),
      config: { ...config, minAgeMs: 0, threshold: 0.5 },
      now: () => new Date(10_000),
    })
    expect(result.merged).toBe(2)
    expect(result.candidates).toBe(1)
    const candidate = [...rows.values()].find((r) => r.status === "candidate")
    expect(candidate?.provenance.note).toContain("consolidation:")
    expect(rows.get("c1")?.status).toBe("consolidated")
  })

  it("extracts profile_slot from a single confirmed preference when profile flag is on", async () => {
    const rows = new Map<
      string,
      ReturnType<typeof createDurableMemoryRecord> extends { ok: true; value: infer V } ? V : never
    >()
    const store: DurableMemoryStore = {
      async create(record) {
        rows.set(record.id, record)
        return record
      },
      async get(id) {
        return rows.get(id) ?? null
      },
      async update(record) {
        rows.set(record.id, record)
        return record
      },
      async delete(id) {
        return rows.delete(id)
      },
      async listBySubject(input) {
        return [...rows.values()].filter(
          (r) => r.subject === input.subject && (!input.status || r.status === input.status),
        )
      },
      async countBySubject() {
        return 0
      },
      async listExpiredCandidates() {
        return []
      },
      async markExpired() {
        return []
      },
      async findCandidatesForDedup() {
        return []
      },
      async findAutoPromoteCandidates() {
        return []
      },
      async markAutoPromoted() {
        return 0
      },
      async rollbackAutoPromoted() {
        return null
      },
      async deleteBySourceMessageId() {
        return 0
      },
      async deleteBySourceDocumentId() {
        return 0
      },
      async listConsolidationSubjects() {
        return ["owner-p"]
      },
      async applyConsolidation() {
        return { archived: 0 }
      },
    }

    const pref = createDurableMemoryRecord({
      id: "pref1",
      subject: "owner-p",
      content: "偏好只接收要点列表",
      sourceKind: "owner",
      status: "confirmed",
      memoryKind: "preference",
      nowMs: 100,
    })
    if (!pref.ok) throw new Error("fixture")
    await store.create(pref.value)

    const config = parseMemoryConsolidationConfig({
      BUTLER_V5_MEMORY_CONSOLIDATION: "1",
      BUTLER_V5_MEMORY_CONSOLIDATION_PROFILE: "1",
    })
    const result = await runMemoryConsolidationTick({
      wiring: wiringWithStore(store),
      config: { ...config, minAgeMs: 0, threshold: 0.99 },
      now: () => new Date(10_000),
    })
    expect(result.profileSlots).toBe(1)
    const slot = [...rows.values()].find(
      (r) => r.memoryKind === "profile_slot" && r.status === "candidate",
    )
    expect(slot?.canonicalKey).toBe("profile:preferences")
    expect(slot?.provenance.note).toContain("profile-extract:")
  })
})

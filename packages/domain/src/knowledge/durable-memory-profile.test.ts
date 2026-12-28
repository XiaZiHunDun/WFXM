import { describe, expect, it } from "vitest"
import { confirmDurableMemory, createDurableMemoryRecord } from "./durable-memory.js"
import {
  buildOwnerProfileAggregate,
  profileSlotRowsFromSnapshot,
} from "./durable-memory-profile.js"

describe("durable memory profile", () => {
  it("maps snapshot to profile_slot intake rows", () => {
    const rows = profileSlotRowsFromSnapshot({
      displayName: "主人",
      communicationStyle: "简洁",
      preferences: ["中文"],
    })
    expect(rows.map((r) => r.canonicalKey)).toEqual([
      "profile:displayName",
      "profile:communicationStyle",
      "profile:preferences",
    ])
  })

  it("builds aggregate from confirmed profile_slot rows", () => {
    const made = createDurableMemoryRecord({
      subject: "owner",
      content: "称呼：主人",
      sourceKind: "message",
      status: "candidate",
      memoryKind: "profile_slot",
      canonicalKey: "profile:displayName",
      provenance: { messageId: "s1" },
      payload: { slot: "displayName", value: "主人" },
      nowMs: 1,
    })
    expect(made.ok).toBe(true)
    if (!made.ok) return
    const confirmed = confirmDurableMemory(made.value, 2)
    const agg = buildOwnerProfileAggregate([confirmed], 3)
    expect(agg.displayName).toBe("主人")
  })
})

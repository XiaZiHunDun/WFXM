import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord } from "./durable-memory.js"
import {
  buildProfileSlotExtractionCandidate,
  isEligibleForProfileSlotExtraction,
  planProfileSlotExtractions,
  resolveProfileSlotTarget,
} from "./profile-slot-extraction.js"

function confirmed(
  content: string,
  id: string,
  extra: Parameters<typeof createDurableMemoryRecord>[0] = {},
) {
  const made = createDurableMemoryRecord({
    id,
    subject: "owner-a",
    content,
    sourceKind: "owner",
    status: "confirmed",
    memoryKind: "preference",
    nowMs: 100,
    ...extra,
  })
  if (!made.ok) throw new Error(made.reason)
  return made.value
}

describe("profile slot extraction (M7 续)", () => {
  it("maps displayName phrasing to profile:displayName", () => {
    const row = confirmed("称呼：小明", "d1")
    expect(resolveProfileSlotTarget(row)?.canonicalKey).toBe("profile:displayName")
  })

  it("rolls up multiple preferences into one plan", () => {
    const now = 50_000
    const records = [
      confirmed("偏好简洁回复", "p1", { nowMs: 1_000 }),
      confirmed("偏好深色主题", "p2", { nowMs: 2_000 }),
    ]
    const plans = planProfileSlotExtractions({
      subject: "owner-a",
      records,
      existingProfileSlots: [],
      nowMs: now,
      minAgeMs: 0,
    })
    expect(plans).toHaveLength(1)
    expect(plans[0]?.canonicalKey).toBe("profile:preferences")
    expect(plans[0]?.mergedValue).toContain("简洁回复")
    expect(plans[0]?.sourceIds.sort()).toEqual(["p1", "p2"])
  })

  it("skips when active profile_slot already matches", () => {
    const slotMade = createDurableMemoryRecord({
      id: "slot1",
      subject: "owner-a",
      content: "偏好：简洁回复",
      sourceKind: "owner",
      status: "confirmed",
      memoryKind: "profile_slot",
      canonicalKey: "profile:preferences",
      payload: { slot: "preferences", value: "简洁回复" },
      nowMs: 5_000,
    })
    if (!slotMade.ok) throw new Error(slotMade.reason)
    const plans = planProfileSlotExtractions({
      subject: "owner-a",
      records: [confirmed("偏好简洁回复", "p1", { nowMs: 1_000 })],
      existingProfileSlots: [slotMade.value],
      nowMs: 50_000,
      minAgeMs: 0,
    })
    expect(plans).toHaveLength(0)
  })

  it("builds profile_slot candidate rows", () => {
    const plans = planProfileSlotExtractions({
      subject: "owner-a",
      records: [confirmed("称呼：阿明", "n1", { nowMs: 1 })],
      existingProfileSlots: [],
      nowMs: 10_000,
      minAgeMs: 0,
    })
    expect(plans).toHaveLength(1)
    const plan = plans[0]
    if (!plan) throw new Error("expected one plan")
    const input = buildProfileSlotExtractionCandidate({ plan, nowMs: 10_000 })
    expect(input.memoryKind).toBe("profile_slot")
    expect(input.status).toBe("candidate")
    expect(input.provenance.note).toContain("profile-extract:")
  })

  it("respects min age gate", () => {
    const row = confirmed("偏好茶", "p1", { nowMs: 9_000 })
    expect(isEligibleForProfileSlotExtraction(row, 10_000, 2_000)).toBe(false)
    expect(isEligibleForProfileSlotExtraction(row, 20_000, 2_000)).toBe(true)
  })
})

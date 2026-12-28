import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord } from "./durable-memory.js"
import {
  buildConsolidationCandidateInput,
  buildConsolidationProfileSlotCandidate,
  isEligibleForConsolidation,
  markMemoryConsolidated,
  planConsolidationClusters,
} from "./memory-consolidation.js"

function confirmed(subject: string, content: string, id: string, confirmedAt: number) {
  const made = createDurableMemoryRecord({
    id,
    subject,
    content,
    sourceKind: "owner",
    status: "confirmed",
    nowMs: confirmedAt,
  })
  if (!made.ok) throw new Error(made.reason)
  return made.value
}

describe("memory consolidation (M7)", () => {
  it("plans a cluster when two confirmed rows are similar", () => {
    const now = 10_000
    const minAge = 1
    const records = [
      confirmed("owner-a", "偏好深色主题与紧凑布局", "m1", 100),
      confirmed("owner-a", "偏好深色主题与紧凑布局。", "m2", 200),
      confirmed("owner-a", "完全不同的偏好", "m3", 300),
    ]
    const plans = planConsolidationClusters({
      records,
      threshold: 0.6,
      nowMs: now,
      minAgeMs: minAge,
    })
    expect(plans).toHaveLength(1)
    expect(plans[0]?.sourceIds.sort()).toEqual(["m1", "m2"])
    expect(plans[0]?.mergedContent).toContain("深色主题")
  })

  it("builds consolidation output as candidate only", () => {
    const input = buildConsolidationCandidateInput({
      subject: "owner-a",
      mergedContent: "合并后的内容",
      sourceIds: ["a", "b"],
      nowMs: 1,
    })
    expect(input.status).toBe("candidate")
    const made = createDurableMemoryRecord(input)
    expect(made.ok).toBe(true)
  })

  it("can emit profile_slot candidate for preference-like merge text", () => {
    const input = buildConsolidationProfileSlotCandidate({
      subject: "owner",
      mergedContent: "偏好深色主题与简洁回复",
      sourceIds: ["a", "b"],
      nowMs: 1,
    })
    expect(input?.memoryKind).toBe("profile_slot")
    expect(input?.canonicalKey).toBe("profile:consolidated-preferences")
  })

  it("marks sources consolidated and inactive for recall", () => {
    const row = confirmed("s", "x", "id1", 1)
    const archived = markMemoryConsolidated(row, "new-candidate", 5)
    expect(archived.status).toBe("consolidated")
    expect(archived.consolidatedIntoMemoryId).toBe("new-candidate")
    expect(isEligibleForConsolidation(archived, 10, 0)).toBe(false)
  })
})

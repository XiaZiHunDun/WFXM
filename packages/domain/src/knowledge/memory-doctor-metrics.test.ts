import { describe, expect, it } from "vitest"
import { formatMemoryDoctorLines, memoryDoctorWorstSeverity } from "./memory-doctor-metrics.js"

describe("memory doctor metrics", () => {
  it("warns on large candidate backlog", () => {
    const lines = formatMemoryDoctorLines({
      subject: "owner",
      candidatesPending: 60,
      confirmedActive: 10,
      supersededCount: 2,
      consolidatedCount: 1,
      rejectedCount: 0,
      oldestCandidateAgeMs: 5 * 24 * 3_600_000,
    })
    expect(lines.find((l) => l.key === "memory.candidates_pending")?.severity).toBe("warn")
    expect(
      memoryDoctorWorstSeverity({
        subject: "owner",
        candidatesPending: 60,
        confirmedActive: 10,
        supersededCount: 0,
        consolidatedCount: 0,
        rejectedCount: 0,
        oldestCandidateAgeMs: null,
      }),
    ).toBe("warn")
  })
})

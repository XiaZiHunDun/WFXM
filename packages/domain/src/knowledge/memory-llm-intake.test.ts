import { describe, expect, it } from "vitest"
import { createDurableMemoryFromProposal } from "./memory-proposal.js"
import {
  MEMORY_LLM_INTAKE_SYSTEM_PROMPT,
  durableMemoryKindFromButlerFactKind,
  memoryProposalsFromIntakeRows,
  parseMemoryIntakeLlmJson,
} from "./memory-llm-intake.js"

describe("memory llm intake", () => {
  it("forbids inferring user preferences from assistant reply style", () => {
    expect(MEMORY_LLM_INTAKE_SYSTEM_PROMPT).toContain("不要根据助手的回答格式")
    expect(MEMORY_LLM_INTAKE_SYSTEM_PROMPT).toContain("profile_slot")
  })
  it("parses proposals with memoryKind", () => {
    const parsed = parseMemoryIntakeLlmJson(`{
      "summary": "讨论了回复风格",
      "proposals": [
        {"memoryKind":"preference","content":"偏好简短列表回复","title":"回复风格"}
      ]
    }`)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.proposals).toHaveLength(1)
    expect(parsed.value.proposals[0]?.memoryKind).toBe("preference")
  })

  it("maps intake rows to session summary proposals", () => {
    const rows = memoryProposalsFromIntakeRows({
      subject: "owner-1",
      rows: [
        {
          memoryKind: "profile_slot",
          content: "称呼：小李",
          canonicalKey: "profile:displayName",
          payload: { slot: "displayName", value: "小李" },
        },
      ],
      evidence: { sessionId: "sess-1" },
    })
    expect(rows).toHaveLength(1)
    const firstRow = rows[0]
    if (!firstRow) throw new Error("expected one row")
    const created = createDurableMemoryFromProposal(firstRow)
    expect(created.ok).toBe(true)
    if (created.ok) {
      expect(created.value.memoryKind).toBe("profile_slot")
      expect(created.value.status).toBe("candidate")
    }
  })

  it("maps butler fact kinds", () => {
    expect(durableMemoryKindFromButlerFactKind("preference")).toBe("preference")
    expect(durableMemoryKindFromButlerFactKind("note")).toBe("fact")
  })
})

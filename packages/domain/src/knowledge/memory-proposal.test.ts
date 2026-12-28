import { describe, expect, it } from "vitest"
import { createDurableMemoryFromProposal } from "./memory-proposal.js"

describe("createDurableMemoryFromProposal", () => {
  it("explicit remember is always candidate with preference kind and evidence note", () => {
    const created = createDurableMemoryFromProposal(
      {
        _tag: "ExplicitRemember",
        subject: "owner",
        content: "喜欢简短回复",
        evidence: { messageId: "m1", conversationId: "c1" },
      },
      { nowMs: 1 },
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.status).toBe("candidate")
    expect(created.value.memoryKind).toBe("preference")
    expect(created.value.provenance.messageId).toBe("m1")
    expect(created.value.provenance.note).toContain("explicit-remember")
  })

  it("session summary requires session or message id", () => {
    const bad = createDurableMemoryFromProposal({
      _tag: "SessionSummaryFact",
      subject: "owner",
      content: "用户偏好暗色主题",
      evidence: {},
    })
    expect(bad.ok).toBe(false)

    const ok = createDurableMemoryFromProposal({
      _tag: "SessionSummaryFact",
      subject: "owner",
      content: "用户偏好暗色主题",
      evidence: { sessionId: "sess-1" },
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.value.sourceKind).toBe("message")
    expect(ok.value.provenance.messageId).toBe("sess-1")
    expect(ok.value.provenance.note).toContain("session-summary")
  })

  it("document promote requires documentId", () => {
    const created = createDurableMemoryFromProposal({
      _tag: "DocumentPromote",
      subject: "owner",
      content: "架构：三层记忆",
      evidence: { documentId: "doc-1" },
      payload: { section: "architecture" },
      canonicalKey: "doc:arch",
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.value.canonicalKey).toBe("doc:arch")
    expect(created.value.payload?.section).toBe("architecture")
  })
})

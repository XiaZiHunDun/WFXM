import { describe, expect, it } from "vitest"
import { stubReply } from "./stub-reply.js"

describe("stubReply", () => {
  // D60 T2.1 (audit #3 F-02): owner-facing reply must omit raw fromUserId +
  // raw projectId + 'MVP stub reply' jargon (3x D48 §4 violation).
  it("omits fromUserId, projectId, and MVP jargon", () => {
    const reply = stubReply("hi", "u-1", "proj-1")
    expect(reply).not.toContain("u-1")
    expect(reply).not.toContain("proj-1")
    expect(reply).not.toMatch(/MVP stub/)
    expect(reply).not.toMatch(/v5 received/)
    // Owner still gets confirmation the message was received.
    expect(reply).toContain("已收到")
  })
})

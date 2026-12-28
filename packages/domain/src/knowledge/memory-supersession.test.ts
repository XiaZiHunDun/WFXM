import { describe, expect, it } from "vitest"
import { createDurableMemoryRecord, isDurableMemoryActive } from "./durable-memory.js"
import {
  inferSupersedesMemoryId,
  prepareMemoryConfirm,
  supersedeDurableMemory,
} from "./memory-supersession.js"

describe("memory supersession", () => {
  it("supersedes confirmed memory and excludes from active recall", () => {
    const old = createDurableMemoryRecord({
      id: "11111111-1111-1111-1111-111111111111",
      subject: "owner",
      content: "旧偏好",
      sourceKind: "owner",
      status: "confirmed",
      canonicalKey: "pref:style",
      nowMs: 1,
    })
    expect(old.ok).toBe(true)
    if (!old.ok) return
    const superseded = supersedeDurableMemory(old.value, 2)
    expect(superseded.status).toBe("superseded")
    expect(isDurableMemoryActive(superseded, 3)).toBe(false)
  })

  it("infers supersede target from canonicalKey when unique", () => {
    const prior = createDurableMemoryRecord({
      id: "22222222-2222-2222-2222-222222222222",
      subject: "owner",
      content: "旧",
      sourceKind: "owner",
      status: "confirmed",
      canonicalKey: "pref:x",
      nowMs: 1,
    })
    const cand = createDurableMemoryRecord({
      subject: "owner",
      content: "新",
      sourceKind: "owner",
      status: "candidate",
      canonicalKey: "pref:x",
      nowMs: 2,
    })
    expect(prior.ok && cand.ok).toBe(true)
    if (!prior.ok || !cand.ok) return
    expect(inferSupersedesMemoryId(cand.value, [prior.value], 3)).toBe(prior.value.id)
  })

  it("confirm with supersedesMemoryId marks prior superseded", () => {
    const prior = createDurableMemoryRecord({
      id: "22222222-2222-2222-2222-222222222222",
      subject: "owner",
      content: "喜欢长回复",
      sourceKind: "owner",
      status: "confirmed",
      canonicalKey: "pref:reply",
      nowMs: 1,
    })
    const cand = createDurableMemoryRecord({
      id: "33333333-3333-3333-3333-333333333333",
      subject: "owner",
      content: "喜欢简短回复",
      sourceKind: "owner",
      status: "candidate",
      canonicalKey: "pref:reply",
      nowMs: 2,
    })
    expect(prior.ok && cand.ok).toBe(true)
    if (!prior.ok || !cand.ok) return
    const prepared = prepareMemoryConfirm(cand.value, prior.value, {
      nowMs: 10,
      supersedesMemoryId: prior.value.id,
      activeConfirmedForHints: [prior.value],
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.superseded?.status).toBe("superseded")
    expect(prepared.confirmed.status).toBe("confirmed")
    expect(prepared.confirmed.supersedesMemoryId).toBe(prior.value.id)
    expect(prepared.warnings.length).toBeGreaterThan(0)
  })
})

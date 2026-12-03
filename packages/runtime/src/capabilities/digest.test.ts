import { describe, expect, it } from "vitest"
import { capabilityDigest, canonicalJson } from "./digest.js"

describe("capabilityDigest", () => {
  it("is stable across key order", () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }))
    expect(capabilityDigest({ b: 1, a: 2 })).toBe(capabilityDigest({ a: 2, b: 1 }))
  })

  it("changes when payload changes", () => {
    expect(capabilityDigest({ a: 1 }, "one")).not.toBe(capabilityDigest({ a: 1 }, "two"))
  })
})

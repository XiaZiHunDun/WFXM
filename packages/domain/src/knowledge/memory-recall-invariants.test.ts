import { describe, expect, it } from "vitest"
import { evaluateBuiltinMemoryRecallInvariants } from "./memory-recall-invariants.js"

describe("memory recall invariants (eval)", () => {
  it("builtin fixtures pass at fixed now", () => {
    const verdict = evaluateBuiltinMemoryRecallInvariants(1_700_000_000_000)
    expect(verdict.pass).toBe(true)
    expect(verdict.violations).toEqual([])
  })
})

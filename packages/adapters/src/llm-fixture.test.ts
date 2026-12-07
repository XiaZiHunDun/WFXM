import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeFixtureLLMAdapter, resetFixtureLLMCounters, fixtureLLMPath } from "./llm-fixture.js"

describe("llm-fixture", () => {
  const fixtureDir = join(process.cwd(), "config/llm-fixtures/wechat")

  it("reads plan fixture responses in order", async () => {
    resetFixtureLLMCounters()
    const adapter = makeFixtureLLMAdapter({ fixtureDir, role: "plan" })
    const first = await Effect.runPromise(adapter.complete([]))
    expect(first.content).toContain("Respond")
    const second = await Effect.runPromise(adapter.complete([]))
    expect(second.content).toBe("")
    expect(second.toolCalls?.[0]).toMatchObject({ name: "start_task" })
  })

  it("fixtureLLMPath resolves role file", () => {
    expect(fixtureLLMPath(fixtureDir, "exec")).toContain("exec.json")
  })

  it("fails deterministically when an entry declares an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-fixture-error-"))
    try {
      writeFileSync(
        join(dir, "plan.json"),
        JSON.stringify({ responses: [{ error: "simulated LLM outage" }] }),
        "utf8",
      )
      resetFixtureLLMCounters()
      const adapter = makeFixtureLLMAdapter({ fixtureDir: dir, role: "plan" })
      await expect(Effect.runPromise(adapter.complete([]))).rejects.toThrow("simulated LLM outage")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

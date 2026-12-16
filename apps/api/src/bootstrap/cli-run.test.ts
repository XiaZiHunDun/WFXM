import { describe, expect, it } from "vitest"
import { ButlerRuntime } from "@butler/runtime/butler/index.js"
import type { ButlerAssembly } from "../butler/assembly.js"
import type { ButlerRuntimeProvider } from "../butler/runtime-provider.js"
import { defaultCliConversationId, runCliGoal } from "./cli-run.js"
import type { Wiring } from "./wiring.js"

function fakeProvider(
  butler: ButlerRuntime,
  seen: { conversationId?: string; projectId?: string; content?: string }[],
): ButlerRuntimeProvider {
  const original = butler.handle.bind(butler)
  butler.handle = async (input) => {
    seen.push({
      conversationId: input.conversationId,
      projectId: input.projectId,
      content: input.content,
    })
    return original(input)
  }
  return {
    async assembly() {
      return { butler } as unknown as ButlerAssembly
    },
    rememberOwner() {},
  }
}

describe("runCliGoal (P19-F2)", () => {
  it("builds stable cli conversation ids from goal text", () => {
    expect(defaultCliConversationId("owner-1", "hello")).toMatch(/^cli-owner-1-/)
  })

  it("routes the cli goal through ButlerRuntime.handle", async () => {
    const seen: { conversationId?: string; projectId?: string; content?: string }[] = []
    const butler = new ButlerRuntime({
      model: {
        async complete() {
          return { content: "已收到" }
        },
      },
      clock: () => "2026-12-16T02:00:00.000Z",
    })
    const provider = fakeProvider(butler, seen)

    const result = await runCliGoal({
      wiring: {} as Wiring,
      goal: "what time is it",
      subject: "cli-owner",
      conversationId: "cli-c1",
      env: {},
      provider,
    })

    expect(result.reply).toBe("已收到")
    expect(result.finalDecision).toBe("Respond")
    expect(seen).toEqual([
      { conversationId: "cli-c1", projectId: "cli", content: "what time is it" },
    ])
  })
})

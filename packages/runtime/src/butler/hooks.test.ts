import { describe, expect, it } from "vitest"
import {
  HookRunner,
  isGateHook,
  resolveFailPolicy,
  type ButlerHook,
  type ButlerHookContext,
} from "./hooks.js"

function context(): ButlerHookContext {
  return { conversationId: "c1", userId: "u1", content: "hi", traces: [] }
}

const CALL = { id: "call-1", name: "send_wechat_file", args: {} }

describe("hook runner (P19-C)", () => {
  it("runs beforeTurn hooks in order and stops at the first veto", async () => {
    const order: string[] = []
    const hooks: ButlerHook[] = [
      {
        name: "first",
        async beforeTurn() {
          order.push("first")
          return null
        },
      },
      {
        name: "second",
        async beforeTurn() {
          order.push("second")
          return { reply: "已拦截", rule: "second" }
        },
      },
      {
        name: "third",
        async beforeTurn() {
          order.push("third")
        },
      },
    ]

    const veto = await new HookRunner(hooks).runBeforeTurn(context())

    expect(veto).toEqual({ reply: "已拦截", rule: "second" })
    expect(order).toEqual(["first", "second"])
  })

  it("keeps going when a hook throws under the default open policy", async () => {
    const ctx = context()
    const hooks: ButlerHook[] = [
      {
        name: "flaky",
        beforeTurn() {
          throw new Error("boom")
        },
      },
      {
        name: "later",
        async beforeTurn() {
          return { reply: "后面的 hook 生效" }
        },
      },
    ]

    const veto = await new HookRunner(hooks, { timeoutMs: 50 }).runBeforeTurn(ctx)

    expect(veto?.reply).toBe("后面的 hook 生效")
    expect(ctx.traces).toContain("hook:flaky:error")
  })

  it("blocks a write/external tool when its gate hook fails", async () => {
    const ctx = context()
    const hooks: ButlerHook[] = [
      {
        name: "gate",
        beforeTool() {
          throw new Error("audit down")
        },
      },
    ]

    const veto = await new HookRunner(hooks, { timeoutMs: 50 }).runBeforeTool(ctx, {
      ...CALL,
      sideEffect: "external",
    })

    expect(veto?.reason).toContain("已阻止操作 send_wechat_file")
    expect(ctx.traces).toContain("hook:gate:closed")
  })

  it("keeps a failed read-only gate hook open", async () => {
    const hooks: ButlerHook[] = [
      {
        name: "gate",
        beforeTool() {
          throw new Error("boom")
        },
      },
    ]

    const veto = await new HookRunner(hooks, { timeoutMs: 50 }).runBeforeTool(context(), {
      ...CALL,
      sideEffect: "read",
    })

    expect(veto).toBeNull()
  })

  it("times out a slow hook and honours an explicit failPolicy", async () => {
    const ctx = context()
    const hooks: ButlerHook[] = [
      {
        name: "slow",
        failPolicy: "closed",
        timeoutMs: 10,
        async beforeTurn() {
          await new Promise((resolve) => setTimeout(resolve, 50))
        },
      },
    ]

    const veto = await new HookRunner(hooks).runBeforeTurn(ctx)

    expect(veto?.reply).toContain("安全策略拦截")
    expect(ctx.traces).toContain("hook:slow:timeout")
    expect(ctx.traces).toContain("hook:slow:closed")
  })

  it("applies afterTool rewrites in declaration order", async () => {
    const hooks: ButlerHook[] = [
      {
        name: "redact",
        async afterTool(_ctx, _call, result) {
          return { ...result, output: result.output.replace("secret", "***") }
        },
      },
    ]

    const result = await new HookRunner(hooks).runAfterTool(
      context(),
      { id: "call-1", name: "read_file", args: {} },
      { output: "token=secret" },
    )

    expect(result.output).toBe("token=***")
  })
})

describe("hook fail policy (P19-C / Q2)", () => {
  it("treats beforeTool on write/external as a gate by default", () => {
    expect(isGateHook("beforeTool", { ...CALL, sideEffect: "write" })).toBe(true)
    expect(isGateHook("beforeTool", { ...CALL, sideEffect: "external" })).toBe(true)
    expect(isGateHook("beforeTool", { ...CALL, sideEffect: "read" })).toBe(false)
    expect(isGateHook("beforeTurn")).toBe(false)
  })

  it("lets a hook override the default policy", () => {
    expect(resolveFailPolicy({ name: "h" }, "beforeTool", { ...CALL, sideEffect: "write" })).toBe(
      "closed",
    )
    expect(
      resolveFailPolicy({ name: "h", failPolicy: "open" }, "beforeTool", {
        ...CALL,
        sideEffect: "write",
      }),
    ).toBe("open")
  })
})

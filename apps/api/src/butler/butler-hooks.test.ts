import { afterEach, describe, expect, it, vi } from "vitest"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ButlerHookContext } from "@butler/runtime/butler/hooks.js"
import { createFatigueHook, createSpamGuardHook } from "./butler-hooks.js"

function context(): ButlerHookContext {
  return { conversationId: "c1", userId: "u1", content: "", traces: [] }
}

function fakeStore(recentCount: number): RuntimeStore {
  const events = Array.from({ length: recentCount }, (_, index) => ({
    auditId: `audit-${index}`,
    runId: null,
    conversationId: "c1",
    action: "tool.execute",
    actor: "owner",
    subject: "list_tasks",
    detail: {},
    createdAt: new Date("2026-12-16T09:59:00.000Z"),
    correlationId: null,
  }))
  return {
    async listRecentAuditEvents() {
      return events
    },
    async appendAuditEvent() {},
  } as unknown as RuntimeStore
}

afterEach(() => {
  vi.useRealTimers()
})

describe("approval fatigue hook (P19-C4)", () => {
  it("allows a hook budget larger than the legacy cooldown sleep", () => {
    // 回归：hook 默认 2s 超时会在 3s cooldown 中途误杀并 fail-closed 拦工具。
    expect(createFatigueHook({ runtimeStore: fakeStore(0) }).timeoutMs).toBeGreaterThanOrEqual(
      10_000,
    )
  })

  it("sleeps through a cooldown then allows the tool", async () => {
    vi.useFakeTimers()
    const hook = createFatigueHook({ runtimeStore: fakeStore(3) })
    const ctx = context()

    const pending = hook.beforeTool?.(ctx, { id: "1", name: "start_task", args: {} })
    await vi.advanceTimersByTimeAsync(3_000)

    await expect(pending).resolves.toBeNull()
    expect(ctx.traces).toContain("fatigue cooldown start_task 3000ms")
  })

  it("vetoes a high-sensitivity tool with a checklist below the threshold", async () => {
    const hook = createFatigueHook({ runtimeStore: fakeStore(0) })

    const veto = await hook.beforeTool?.(context(), {
      id: "1",
      name: "send_wechat_file",
      args: {},
    })

    expect(veto?.reason).toContain("不可撤销")
    expect(veto?.reason).toContain("send_wechat_file")
  })
})

describe("spam guard hook (P19-C4)", () => {
  it("short-circuits an obvious spam message", async () => {
    const veto = await createSpamGuardHook({}).beforeTurn?.({
      ...context(),
      content: "啊".repeat(500),
    })

    expect(veto?.rule).toBe("spam-guard")
    expect(veto?.traces).toContain("spam-guard:short-circuit")
  })

  it("passes a normal message through", async () => {
    const veto = await createSpamGuardHook({}).beforeTurn?.({
      ...context(),
      content: "帮我看下登录超时的问题",
    })

    expect(veto).toBeNull()
  })
})

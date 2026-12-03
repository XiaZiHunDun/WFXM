import { describe, expect, it, vi, type Mock } from "vitest"
import type {
  ButlerSessionSummaryEvent,
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryEvent } from "@butler/ports/core/task-memory.js"
import type { SharedMemoryPorts } from "../butler/memory-http.js"
import { createMemoryChain, type MemoryAdapterId, type MemoryAdapter } from "./memory-runtime.js"

interface FakeAdapter extends MemoryAdapter {
  readonly calls: {
    readonly recall: Mock
    readonly session: Mock
    readonly remember: Mock
    readonly task: Mock
  }
}

function fakeAdapter(
  id: MemoryAdapterId,
  overrides: {
    readonly recall?: (query: string) => Promise<readonly RecalledUserMemory[]>
    readonly session?: (event: ButlerSessionSummaryEvent) => Promise<void>
    readonly remember?: () => Promise<void>
    readonly task?: (event: TaskMemoryEvent) => Promise<void>
  } = {},
): FakeAdapter {
  const recall = vi.fn(overrides.recall ?? (async () => []))
  const session = vi.fn(overrides.session ?? (async () => {}))
  const remember = vi.fn(overrides.remember ?? (async () => {}))
  const task = vi.fn(overrides.task ?? (async () => {}))
  const ports: SharedMemoryPorts = {
    butler: {
      recordSessionSummary: session,
      recallUserMemory: recall,
      rememberUserMemory: remember,
    },
    task: { recordTaskOutcome: task },
  }
  return { id, ports, calls: { recall, session, remember, task } }
}

const sessionEvent: ButlerSessionSummaryEvent = {
  userId: "u-1",
  sessionId: "s-1",
  summary: "会话摘要",
  occurredAt: "2026-11-30T10:00:00.000Z",
}

const taskEvent: TaskMemoryEvent = {
  taskId: "t-1",
  projectId: "p-1",
  goal: "目标",
  summary: "结论",
  status: "completed",
  occurredAt: "2026-11-30T10:00:00.000Z",
}

describe("memory chain", () => {
  it("uses the primary adapter when it has hits", async () => {
    const primary = fakeAdapter("http", {
      recall: async () => [{ title: "共享", text: "来自 agent-rag" }],
    })
    const fallback = fakeAdapter("durable")
    const chain = createMemoryChain({ primary, fallback })

    expect(await chain.ports.butler.recallUserMemory("q")).toEqual([
      { title: "共享", text: "来自 agent-rag" },
    ])
    expect(fallback.calls.recall).not.toHaveBeenCalled()
    expect(chain.state().chain).toBe("http>durable")
  })

  it("forwards userId through the chain so owners cannot share recall", async () => {
    const primary = fakeAdapter("http")
    const fallback = fakeAdapter("durable")
    const chain = createMemoryChain({ primary, fallback })

    await chain.ports.butler.recallUserMemory("q", 3, "u-2")
    expect(primary.calls.recall).toHaveBeenCalledWith("q", 3, "u-2")
    expect(fallback.calls.recall).toHaveBeenCalledWith("q", 3, "u-2")
  })

  it("falls back to durable memory when the primary is empty", async () => {
    const primary = fakeAdapter("http")
    const fallback = fakeAdapter("durable", {
      recall: async () => [{ title: "本地", text: "durable hit" }],
    })
    const chain = createMemoryChain({ primary, fallback })

    expect(await chain.ports.butler.recallUserMemory("q")).toEqual([
      { title: "本地", text: "durable hit" },
    ])
    expect(fallback.calls.recall).toHaveBeenCalledTimes(1)
  })

  it("falls back when the primary throws", async () => {
    const primary = fakeAdapter("http", {
      recall: async () => {
        throw new Error("connection refused")
      },
    })
    const fallback = fakeAdapter("durable", {
      recall: async () => [{ title: "本地", text: "durable hit" }],
    })
    const chain = createMemoryChain({ primary, fallback })

    expect(await chain.ports.butler.recallUserMemory("q")).toHaveLength(1)
    expect(chain.state().lastError).toContain("connection refused")
  })

  it("falls back when the primary times out", async () => {
    const primary = fakeAdapter("http", {
      recall: () => new Promise<readonly RecalledUserMemory[]>(() => {}),
    })
    const fallback = fakeAdapter("durable", {
      recall: async () => [{ title: "本地", text: "durable hit" }],
    })
    const chain = createMemoryChain({ primary, fallback, readTimeoutMs: 10 })

    expect(await chain.ports.butler.recallUserMemory("q")).toHaveLength(1)
    expect(chain.state().lastError).toContain("timed out")
  })

  it("returns an empty list when both adapters are empty", async () => {
    const chain = createMemoryChain({
      primary: fakeAdapter("http"),
      fallback: fakeAdapter("durable"),
    })
    expect(await chain.ports.butler.recallUserMemory("q")).toEqual([])
  })

  it("writes to the fallback when the primary write fails", async () => {
    const primary = fakeAdapter("http", {
      task: async () => {
        throw new Error("upstream 503")
      },
    })
    const fallback = fakeAdapter("durable")
    const chain = createMemoryChain({ primary, fallback })

    await chain.ports.task.recordTaskOutcome(taskEvent)
    expect(fallback.calls.task).toHaveBeenCalledWith(taskEvent)
    expect(chain.state().lastError).toContain("upstream 503")
  })

  it("falls back when the primary swallows the error and reports it", async () => {
    const listeners: ((operation: string, error: unknown) => void)[] = []
    const primary: MemoryAdapter = {
      id: "http",
      subscribeFailure: (listener) => listeners.push(listener),
      ports: {
        butler: {
          recordSessionSummary: async () => {},
          recallUserMemory: async () => [],
          rememberUserMemory: async () => {},
        },
        task: {
          recordTaskOutcome: async () => {
            for (const listener of listeners) {
              listener("recordTaskOutcome", new Error("upstream 503"))
            }
          },
        },
      },
    }
    const fallback = fakeAdapter("durable")
    const chain = createMemoryChain({ primary, fallback })

    await chain.ports.task.recordTaskOutcome(taskEvent)
    expect(fallback.calls.task).toHaveBeenCalledWith(taskEvent)
    expect(chain.state().lastError).toContain("upstream 503")
  })

  it("never throws when both writes fail", async () => {
    const primary = fakeAdapter("http", {
      session: async () => {
        throw new Error("primary down")
      },
    })
    const fallback = fakeAdapter("durable", {
      session: async () => {
        throw new Error("durable down")
      },
    })
    const chain = createMemoryChain({ primary, fallback })

    await expect(chain.ports.butler.recordSessionSummary(sessionEvent)).resolves.toBeUndefined()
    expect(chain.state().lastError).toContain("durable down")
  })

  it("never throws when the primary is the only adapter", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const primary = fakeAdapter("http", {
        task: async () => {
          throw new Error("http only down")
        },
      })
      const chain = createMemoryChain({ primary })

      await expect(chain.ports.task.recordTaskOutcome(taskEvent)).resolves.toBeUndefined()
      expect(chain.state().lastError).toContain("http only down")
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("opens the breaker and probes again after the cooldown", async () => {
    let clock = 0
    const primary = fakeAdapter("http", {
      recall: async () => {
        throw new Error("offline")
      },
    })
    const fallback = fakeAdapter("durable")
    const chain = createMemoryChain({
      primary,
      fallback,
      failureThreshold: 2,
      cooldownMs: 1000,
      now: () => clock,
    })

    await chain.ports.butler.recallUserMemory("q")
    await chain.ports.butler.recallUserMemory("q")
    expect(chain.state().breakerOpen).toBe(true)

    await chain.ports.butler.recallUserMemory("q")
    expect(primary.calls.recall).toHaveBeenCalledTimes(2)

    clock = 1500
    await chain.ports.butler.recallUserMemory("q")
    expect(primary.calls.recall).toHaveBeenCalledTimes(3)
    // Probe ran; one failure is below the threshold again.
    expect(chain.state().breakerOpen).toBe(false)
    expect(chain.state().consecutiveFailures).toBe(1)
  })

  it("resets failures after a successful call", async () => {
    let fail = true
    const primary = fakeAdapter("http", {
      recall: async () => {
        if (fail) throw new Error("offline")
        return [{ title: "共享", text: "恢复" }]
      },
    })
    const chain = createMemoryChain({ primary, fallback: fakeAdapter("durable") })

    await chain.ports.butler.recallUserMemory("q")
    expect(chain.state().consecutiveFailures).toBe(1)

    fail = false
    await chain.ports.butler.recallUserMemory("q")
    expect(chain.state().consecutiveFailures).toBe(0)
  })

  it("reports a primary-only chain", () => {
    const chain = createMemoryChain({ primary: fakeAdapter("http") })
    expect(chain.state().chain).toBe("http")
  })
})

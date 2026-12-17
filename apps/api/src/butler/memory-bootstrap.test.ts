import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createButlerMemoryFromEnv } from "./memory-bootstrap.js"
import type { AgentRagClientLike } from "./memory-http.js"

function fakeAgentRagClient(resolveInputs?: unknown[]): AgentRagClientLike {
  return {
    async reportSession() {
      return {}
    },
    async reportTask() {
      return {}
    },
    async remember() {
      return {}
    },
    async recall() {
      return []
    },
    async resolveProject(input) {
      resolveInputs?.push(input)
      return { projectId: "prj_x" }
    },
  }
}

let root: string
let file: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "butler-memory-"))
  file = join(root, "nested", "memory.json")
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("createButlerMemoryFromEnv", () => {
  it("defaults to bundled local memory without agent-rag config", async () => {
    const boot = await createButlerMemoryFromEnv({ BUTLER_V5_MEMORY_PATH: file })
    expect(boot?.mode).toBe("local")
    expect(boot?.chain).toBe("local")
    expect(boot?.ownerId).toBe("owner")
    expect(boot?.target).toBe(file)
    // 只有真正写入时才创建文件。
    expect(existsSync(file)).toBe(false)
    expect(await createButlerMemoryFromEnv({ BUTLER_V5_MEMORY_MODE: "off" })).toBeNull()
  })

  it("defaults to local memory even when a shared URL is present", async () => {
    const boot = await createButlerMemoryFromEnv({
      BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
      BUTLER_V5_OWNER_ID: "user-1",
      BUTLER_V5_MEMORY_PATH: file,
    })
    expect(boot?.mode).toBe("local")
    expect(boot?.chain).toBe("local")
    expect(boot?.target).toBe(file)
  })

  it("falls back to bundled local memory when agent-rag is unavailable", async () => {
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "auto",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
        BUTLER_V5_MEMORY_PATH: file,
      },
      { agentRagClient: null },
    )
    expect(boot?.mode).toBe("local")
    expect(boot?.chain).toBe("local")
    expect(boot?.ownerId).toBe("user-1")
    expect(boot?.target).toBe(file)
  })

  it("strict http mode stays off when agent-rag is unavailable", async () => {
    expect(
      await createButlerMemoryFromEnv(
        {
          BUTLER_V5_MEMORY_MODE: "http",
          BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
          BUTLER_V5_OWNER_ID: "user-1",
        },
        { agentRagClient: null },
      ),
    ).toBeNull()
  })

  it("persists user memory across restarts", async () => {
    const env = { BUTLER_V5_MEMORY_PATH: file, BUTLER_V5_OWNER_ID: "user-1" }
    const first = await createButlerMemoryFromEnv(env)
    expect(first?.ownerId).toBe("user-1")

    await first?.ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s1",
      summary: "用户偏好中文回复，部署前要先跑测试。",
      profile: { preferences: ["中文回复", "部署前跑测试"] },
      occurredAt: "2026-11-17T10:00:00.000Z",
    })
    expect(existsSync(file)).toBe(true)
    const recalled = await first?.ports.butler.recallUserMemory("中文")
    expect(recalled && recalled.length > 0).toBe(true)

    const second = await createButlerMemoryFromEnv(env)
    const afterRestart = await second?.ports.butler.recallUserMemory("部署")
    expect(afterRestart && afterRestart.length > 0).toBe(true)
  })
})

describe("createButlerMemoryFromEnv modes", () => {
  let db: TestDb
  let store: ReturnType<typeof createDurableMemoryStore>

  beforeEach(async () => {
    db = await makeTestDb()
    store = createDurableMemoryStore(db)
  })

  afterEach(async () => {
    await db.close()
  })

  it("disables memory when mode=off even with a URL", async () => {
    expect(
      await createButlerMemoryFromEnv({
        BUTLER_V5_MEMORY_MODE: "off",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
      }),
    ).toBeNull()
  })

  it("requires a URL in strict http mode", async () => {
    expect(
      await createButlerMemoryFromEnv({
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_OWNER_ID: "user-1",
      }),
    ).toBeNull()
  })

  it("local mode ignores the shared URL", async () => {
    const boot = await createButlerMemoryFromEnv({
      BUTLER_V5_MEMORY_MODE: "local",
      BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
      BUTLER_V5_MEMORY_PATH: file,
      BUTLER_V5_OWNER_ID: "user-1",
    })
    expect(boot?.mode).toBe("local")
    expect(boot?.chain).toBe("local")
    expect(boot?.target).toBe(file)
  })

  it("auto without a store keeps http-only", async () => {
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "auto",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
      },
      { agentRagClient: fakeAgentRagClient() },
    )
    expect(boot?.mode).toBe("http")
    expect(boot?.chain).toBe("http")
    expect(boot?.fallback).toBeUndefined()
  })

  it("auto chains the durable fallback when a store is provided", async () => {
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "auto",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
      },
      { durableMemoryStore: store, agentRagClient: fakeAgentRagClient() },
    )
    expect(boot?.mode).toBe("http+durable")
    expect(boot?.chain).toBe("http>durable")
    expect(boot?.fallback).toBe("durable")
  })

  it("prefers the explicit project locator over the workspace env", async () => {
    const resolveInputs: unknown[] = []
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
        BUTLER_V5_WORKSPACE_ROOT: "/tmp/wb-accept-ws-deadbeef",
      },
      {
        agentRagClient: fakeAgentRagClient(resolveInputs),
        project: { localPath: "/home/ailearn/projects/LingWen" },
      },
    )
    expect(boot?.projectId).toBe("prj_x")
    expect(resolveInputs[0]).toEqual({ localPath: "/home/ailearn/projects/LingWen" })
  })

  it("routes task outcomes to the explicit project instead of the pinned workspace", async () => {
    const resolveInputs: unknown[] = []
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
        BUTLER_V5_WORKSPACE_ROOT: "/tmp/wb-pinned-ws",
      },
      {
        agentRagClient: fakeAgentRagClient(resolveInputs),
        project: { localPath: "/home/ailearn/projects/LingWen" },
      },
    )
    await boot?.ports.task.recordTaskOutcome({
      taskId: "t1",
      projectId: "task",
      goal: "g",
      summary: "s",
      status: "completed",
      occurredAt: "2026-12-16T00:00:00.000Z",
    })
    // task/wechat/schedule 都应回落到显式 project，而不是钉住的临时工作区。
    expect(resolveInputs).toEqual([{ localPath: "/home/ailearn/projects/LingWen" }])
  })

  it("strict http mode never adds the durable fallback", async () => {
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
      },
      { durableMemoryStore: store, agentRagClient: fakeAgentRagClient() },
    )
    expect(boot?.mode).toBe("http")
    expect(boot?.fallback).toBeUndefined()
  })
})

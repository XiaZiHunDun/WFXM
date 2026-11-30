import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createButlerMemoryFromEnv } from "./butler-memory-bootstrap.js"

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
  it("stays disabled without a path and owner", async () => {
    expect(await createButlerMemoryFromEnv({})).toBeNull()
    expect(await createButlerMemoryFromEnv({ BUTLER_V5_MEMORY_PATH: file })).toBeNull()
    expect(
      await createButlerMemoryFromEnv({
        BUTLER_V5_MEMORY_PATH: file,
        BUTLER_V5_OWNER_ID: "  ",
      }),
    ).toBeNull()
    expect(existsSync(file)).toBe(false)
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
      {},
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
      { durableMemoryStore: store },
    )
    expect(boot?.mode).toBe("http+durable")
    expect(boot?.chain).toBe("http>durable")
    expect(boot?.fallback).toBe("durable")
  })

  it("prefers the explicit project locator over the workspace env", async () => {
    const resolveBodies: unknown[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
      if (path === "/v1/projects/resolve") {
        resolveBodies.push(body)
        return new Response(
          JSON.stringify({ project: { projectId: "prj_x", key: "k", aliases: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
        BUTLER_V5_WORKSPACE_ROOT: "/tmp/wb-accept-ws-deadbeef",
      },
      { fetchImpl, project: { localPath: "/home/ailearn/projects/LingWen" } },
    )
    expect(boot?.projectId).toBe("prj_x")
    expect(resolveBodies[0]).toEqual({ localPath: "/home/ailearn/projects/LingWen" })
  })

  it("strict http mode never adds the durable fallback", async () => {
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_MEMORY_URL: "http://127.0.0.1:8791",
        BUTLER_V5_OWNER_ID: "user-1",
      },
      { durableMemoryStore: store },
    )
    expect(boot?.mode).toBe("http")
    expect(boot?.fallback).toBeUndefined()
  })
})

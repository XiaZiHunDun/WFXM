import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createDurableMemoryAdapter } from "./local-memory.js"

let db: TestDb
let store: ReturnType<typeof createDurableMemoryStore>

beforeEach(async () => {
  db = await makeTestDb()
  store = createDurableMemoryStore(db)
})

afterEach(async () => {
  await db.close()
})

const RECALL_ON = { BUTLER_V5_DURABLE_MEMORY: "1" }

describe("durable memory adapter", () => {
  it("stores an owner memory and recalls it", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.rememberUserMemory?.({
      userId: "user-1",
      fact: { title: "部署门禁", text: "提交前跑 pnpm typecheck" },
    })

    const hits = await ports.butler.recallUserMemory("typecheck")
    expect(hits).toHaveLength(1)
    expect(hits[0]?.title).toBe("部署门禁")
    expect(hits[0]?.text).toContain("pnpm typecheck")
  })

  it("does not duplicate an identical owner memory", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    const input = { userId: "user-1", fact: { title: "语气", text: "回复保持简洁" } }
    await ports.butler.rememberUserMemory?.(input)
    await ports.butler.rememberUserMemory?.(input)

    const rows = await store.listBySubject({ subject: "user-1" })
    expect(rows).toHaveLength(1)
  })

  it("stores session facts as candidates so they are not recalled", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-1",
      summary: "用户询问了部署流程。",
      facts: [{ title: "偏好", text: "偏好中文回复", kind: "preference" }],
      occurredAt: "2026-11-30T10:00:00.000Z",
    })

    const candidates = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(candidates).toHaveLength(2)
    expect(await ports.butler.recallUserMemory("部署")).toEqual([])
  })

  it("stores a task outcome once per task id and recalls it", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    const event = {
      taskId: "task-1",
      projectId: "prj-1",
      goal: "给人物卡加编辑面板",
      summary: "新增编辑表单并通过 pnpm typecheck",
      status: "completed" as const,
      changedFiles: ["src/app/books/[id]/page.tsx"],
      tests: { command: "pnpm test", passed: true, summary: "268 passed" },
      occurredAt: "2026-11-30T10:00:00.000Z",
    }
    await ports.task.recordTaskOutcome(event)
    await ports.task.recordTaskOutcome(event)

    const rows = await store.listBySubject({ subject: "user-1", status: "confirmed" })
    expect(rows).toHaveLength(1)
    const hits = await ports.butler.recallUserMemory("编辑面板")
    expect(hits[0]?.text).toContain("人物卡加编辑面板")
    expect(hits[0]?.text).toContain("src/app/books/[id]/page.tsx")
  })

  it("stays silent on recall when durable injection is disabled", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: {} })
    await ports.butler.rememberUserMemory?.({
      userId: "user-1",
      fact: { title: "门禁", text: "提交前跑 typecheck" },
    })
    expect(await ports.butler.recallUserMemory("typecheck")).toEqual([])
  })

  it("truncates oversized content instead of throwing", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    const remember = ports.butler.rememberUserMemory
    if (remember === undefined) throw new Error("rememberUserMemory is required in tests")
    await expect(
      remember({
        userId: "user-1",
        fact: { title: "长文", text: "x".repeat(5000) },
      }),
    ).resolves.toBeUndefined()

    const rows = await store.listBySubject({ subject: "user-1" })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content.length).toBeLessThanOrEqual(4000)
  })
})

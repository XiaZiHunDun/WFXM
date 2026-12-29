import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { confirmDurableMemory } from "@butler/domain/knowledge/durable-memory.js"
import { createDurableMemoryStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createDurableMemoryAdapter } from "./local-memory.js"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"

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
  it("stores owner memory as candidate; recall after confirm", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.rememberUserMemory?.({
      userId: "user-1",
      fact: { title: "部署门禁", text: "提交前跑 pnpm typecheck" },
    })

    expect(await ports.butler.recallUserMemory("typecheck")).toEqual([])
    const [row] = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(row?.content).toContain("pnpm typecheck")
    if (!row) throw new Error("expected candidate row")
    await store.update(confirmDurableMemory(row, Date.now()))

    const hits = await ports.butler.recallUserMemory("typecheck")
    expect(hits).toHaveLength(1)
    expect(hits[0]?.title).toBe("部署门禁")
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
    expect(candidates.every((row) => row.status === "candidate")).toBe(true)
    expect(candidates.some((row) => row.provenance.note?.includes("session-summary"))).toBe(true)
    expect(await ports.butler.recallUserMemory("部署")).toEqual([])
  })

  it("stores structured LLM intake proposals with memoryKind", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm",
      projectId: "wechat",
      summary: "摘要",
      structuredProposals: [
        {
          memoryKind: "preference",
          content: "偏好邮件用要点列表",
          title: "邮件格式",
        },
      ],
      occurredAt: "2026-12-25T00:00:00.000Z",
    })
    const rows = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(rows).toHaveLength(1)
    const preferences = rows.filter((row) => row.memoryKind === "preference")
    expect(preferences).toHaveLength(1)
    expect(preferences[0]?.content).toContain("要点列表")
    expect(preferences[0]?.provenance.note).toContain("project:wechat")
  })

  it("filters durable recall by active project scope", async () => {
    const created = createDurableMemoryRecord({
      subject: "user-scope",
      content: "WFXM 项目部署路径在 /home/ailearn/wfxm-zero-rc15",
      sourceKind: "owner",
      status: "confirmed",
      provenance: { note: "project:wechat" },
    })
    if (!created.ok) throw new Error(created.reason)
    await store.create(created.value)
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-scope", env: RECALL_ON })

    const inWechat = await ports.butler.recallUserMemory("WFXM 部署路径", 8, "u", "wechat")
    expect(inWechat).toHaveLength(1)
    const inLingWen = await ports.butler.recallUserMemory("WFXM 部署路径", 8, "u", "LingWen1")
    expect(inLingWen).toHaveLength(0)
  })

  it("skips redundant summary/profile and near-duplicate intake proposals", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-dup",
      projectId: "wechat",
      summary: "周报用表格发，别写长篇",
      profile: { communicationStyle: "简洁直接" },
      structuredProposals: [
        { memoryKind: "preference", content: "周报用表格发，别写长篇" },
        { memoryKind: "preference", content: "周报用表格发，别写长篇！" },
      ],
      occurredAt: "2026-12-25T00:00:00.000Z",
    })
    const rows = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.content).toContain("周报")
  })

  it("does not turn an empty intake summary into a candidate", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-empty",
      projectId: "wechat",
      summary: "用户查看了记忆候选并结束会话。",
      structuredProposals: [],
      occurredAt: "2026-12-29T00:00:00.000Z",
    })
    expect(await store.listBySubject({ subject: "user-1" })).toHaveLength(0)
  })

  it("filters command receipts and near-duplicates against same-project confirmed memory", async () => {
    const existing = createDurableMemoryRecord({
      subject: "user-1",
      content: "验收记忆猫薄荷项目代号是青柠-Z9。",
      sourceKind: "owner",
      status: "confirmed",
      provenance: { note: "project:wechat" },
    })
    if (!existing.ok) throw new Error(existing.reason)
    await store.create(existing.value)
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-noise",
      projectId: "wechat",
      summary: "用户确认了验收记忆并查看了候选。",
      structuredProposals: [
        {
          memoryKind: "fact",
          title: "验收记忆猫薄荷项目代号",
          content: "验收记忆猫薄荷项目的代号是青柠-Z9（候选记忆 28ae7989，尚未确认）。",
        },
        { memoryKind: "fact", content: "回复「/确认记忆」后生效。" },
        { memoryKind: "fact", content: "已记录候选记忆（12345678）：验收记忆猫薄荷项目代号" },
      ],
      occurredAt: "2026-12-29T00:00:00.000Z",
    })
    expect(await store.listBySubject({ subject: "user-1", status: "candidate" })).toHaveLength(0)
  })

  it("lists existing memories for intake digest scoped to the project", async () => {
    for (const input of [
      { content: "WFXM 偏好结论先行", status: "confirmed" as const, note: "project:WFXM" },
      { content: "灵文旧偏好", status: "rejected" as const, note: "project:LingWen1" },
    ]) {
      const made = createDurableMemoryRecord({
        subject: "user-1",
        content: input.content,
        memoryKind: "preference",
        sourceKind: "owner",
        status: input.status,
        provenance: { note: input.note },
      })
      if (!made.ok) throw new Error(made.reason)
      await store.create(made.value)
    }
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    const rows = await ports.butler.listExistingMemories({
      userId: "user-1",
      projectId: "WFXM",
    })
    expect(rows).toEqual([
      { content: "WFXM 偏好结论先行", memoryKind: "preference", status: "confirmed" },
    ])
  })

  it("dedupes paraphrased intake summary against confirmed human preference", async () => {
    const existing = createDurableMemoryRecord({
      subject: "user-1",
      content: "讲方案时的表达偏好：先给一句话结论，再列两点说明，不要超过两点。",
      sourceKind: "owner",
      status: "confirmed",
      provenance: { note: "project:wechat" },
    })
    if (!existing.ok) throw new Error(existing.reason)
    await store.create(existing.value)
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-paraphrase",
      projectId: "wechat",
      summary: "用户确认了讲方案时的表达偏好。",
      structuredProposals: [
        {
          memoryKind: "preference",
          content: "沟通风格：偏好先给一句话结论、再列两点（不超过两点）的简洁表达",
        },
      ],
      occurredAt: "2026-12-29T00:00:00.000Z",
    })
    expect(await store.listBySubject({ subject: "user-1", status: "candidate" })).toHaveLength(0)
  })

  it("does not resurrect rejected or forgotten memory via intake", async () => {
    const rejected = createDurableMemoryRecord({
      subject: "user-1",
      content: "验收记忆猫薄荷项目代号是青柠-Z9。",
      sourceKind: "owner",
      status: "confirmed",
      provenance: { note: "project:wechat" },
    })
    if (!rejected.ok) throw new Error(rejected.reason)
    const marked = rejected.value
    await store.create(marked)
    await store.update({ ...marked, status: "rejected", updatedAt: Date.now() })
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-resurrect",
      projectId: "wechat",
      summary: "用户询问了猫薄荷项目代号。",
      structuredProposals: [
        {
          memoryKind: "fact",
          content: "验收记忆猫薄荷项目的代号是青柠-Z9。",
        },
      ],
      occurredAt: "2026-12-29T00:00:00.000Z",
    })
    expect(await store.listBySubject({ subject: "user-1", status: "candidate" })).toHaveLength(0)
  })

  it("scopes intake dedup to the current project", async () => {
    const existing = createDurableMemoryRecord({
      subject: "user-1",
      content: "项目专属口令是琥珀-W1。",
      sourceKind: "owner",
      status: "confirmed",
      provenance: { note: "project:wechat" },
    })
    if (!existing.ok) throw new Error(existing.reason)
    await store.create(existing.value)
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-llm-scope",
      projectId: "LingWen1",
      summary: "用户记录了灵文项目口令。",
      structuredProposals: [
        { memoryKind: "fact", title: "项目口令", content: "项目专属口令是琥珀-W1。" },
      ],
      occurredAt: "2026-12-29T00:00:00.000Z",
    })
    const rows = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.provenance.note).toContain("project:LingWen1")
  })

  it("stores session profile as profile_slot candidates with payload", async () => {
    const ports = createDurableMemoryAdapter({ store, ownerId: "user-1", env: RECALL_ON })
    await ports.butler.recordSessionSummary({
      userId: "user-1",
      sessionId: "s-profile",
      summary: "简短摘要",
      profile: { displayName: "测试用户", communicationStyle: "直接" },
      occurredAt: "2026-12-25T00:00:00.000Z",
    })
    const rows = await store.listBySubject({ subject: "user-1", status: "candidate" })
    const slots = rows.filter((row) => row.memoryKind === "profile_slot")
    expect(slots.length).toBeGreaterThanOrEqual(2)
    expect(slots[0]?.payload?.slot).toBeDefined()
  })

  it("does not store task outcomes by default", async () => {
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
    expect(await store.listBySubject({ subject: "user-1" })).toHaveLength(0)
  })

  it("stores a task outcome as candidate when BUTLER_V5_TASK_MEMORY=1", async () => {
    const ports = createDurableMemoryAdapter({
      store,
      ownerId: "user-1",
      env: { ...RECALL_ON, BUTLER_V5_TASK_MEMORY: "1" },
    })
    const event = {
      taskId: "task-1",
      projectId: "prj-1",
      goal: "给人物卡加编辑面板",
      summary: "done",
      status: "completed" as const,
      occurredAt: "2026-11-30T10:00:00.000Z",
    }
    await ports.task.recordTaskOutcome(event)
    await ports.task.recordTaskOutcome(event)
    const rows = await store.listBySubject({ subject: "user-1", status: "candidate" })
    expect(rows).toHaveLength(1)
    expect(await ports.butler.recallUserMemory("编辑面板")).toEqual([])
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

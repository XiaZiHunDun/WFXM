import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  AgentRagClientLike,
  HttpMemoryRecallInput,
  HttpMemoryRememberInput,
  HttpMemoryReportSessionInput,
  HttpMemoryReportTaskInput,
} from "./memory-http.js"
import { createButlerMemoryFromEnv } from "./memory-bootstrap.js"

interface ClientCall {
  readonly op: string
  readonly input: unknown
}

type FakeClient = AgentRagClientLike & { readonly calls: ClientCall[] }

/** agent-rag client 的替身：断言 WFXM 传给适配器的入参，不依赖真实 HTTP 契约。 */
function makeClient(
  options: {
    readonly resolve?: () => Promise<{ projectId: string }>
    readonly recall?: (
      input: HttpMemoryRecallInput,
    ) => Promise<readonly { readonly record: { readonly title: string; readonly text: string } }[]>
  } = {},
): FakeClient {
  const calls: ClientCall[] = []
  return {
    calls,
    async reportSession(input: HttpMemoryReportSessionInput) {
      calls.push({ op: "reportSession", input })
      return { written: 1 }
    },
    async reportTask(input: HttpMemoryReportTaskInput) {
      calls.push({ op: "reportTask", input })
      return { written: 1 }
    },
    async remember(input: HttpMemoryRememberInput) {
      calls.push({ op: "remember", input })
      return { record: { id: "m1" } }
    },
    async recall(input: HttpMemoryRecallInput) {
      calls.push({ op: "recall", input })
      if (options.recall !== undefined) return options.recall(input)
      return input.projectId === undefined
        ? [
            { record: { title: "用户偏好", text: "中文回复" } },
            { record: { title: "重复", text: "同一条" } },
          ]
        : [
            { record: { title: "项目约定", text: "先跑 typecheck" } },
            { record: { title: "重复", text: "同一条" } },
          ]
    },
    async resolveProject() {
      calls.push({ op: "resolveProject", input: undefined })
      return options.resolve === undefined ? { projectId: "prj_123" } : options.resolve()
    },
  }
}

const baseEnv = {
  BUTLER_V5_MEMORY_MODE: "http",
  BUTLER_V5_MEMORY_URL: "http://rag.test",
  BUTLER_V5_OWNER_ID: "user-1",
  BUTLER_V5_MEMORY_TOKEN: "secret-token",
  BUTLER_V5_MEMORY_PROJECT_PATH: "/home/ailearn/projects/LingWen",
  BUTLER_V5_MEMORY_CLIENT: "wfxm",
}

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("HTTP memory bootstrap", () => {
  it("routes task memory to the project's own agent-rag scope", async () => {
    const client = makeClient({ resolve: async () => ({ projectId: "prj_default" }) })
    client.resolveProject = async (locator) => {
      const path = locator.localPath ?? ""
      return {
        projectId: path.endsWith("/a") ? "prj_a" : path.endsWith("/b") ? "prj_b" : "prj_default",
      }
    }
    const boot = await createButlerMemoryFromEnv(
      {
        ...baseEnv,
        BUTLER_V5_WORKSPACE_ROOT: "/repos/default",
        BUTLER_V5_PROJECT_ROOTS: JSON.stringify({ p1: "/repos/a", p2: "/repos/b" }),
      },
      { agentRagClient: client },
    )

    await boot?.ports.task.recordTaskOutcome({
      taskId: "t1",
      projectId: "p1",
      goal: "改 A",
      summary: "完成 A",
      status: "completed",
      occurredAt: new Date().toISOString(),
    })
    await boot?.ports.task.recordTaskOutcome({
      taskId: "t2",
      projectId: "p2",
      goal: "改 B",
      summary: "完成 B",
      status: "completed",
      occurredAt: new Date().toISOString(),
    })
    // 未知项目回落默认项目，并打日志。
    await boot?.ports.task.recordTaskOutcome({
      taskId: "t3",
      projectId: "unknown",
      goal: "改 C",
      summary: "完成 C",
      status: "completed",
      occurredAt: new Date().toISOString(),
    })

    const reports = client.calls
      .filter((call) => call.op === "reportTask")
      .map((call) => call.input as HttpMemoryReportTaskInput)
    expect(reports[0]?.projectId).toBe("prj_a")
    expect(reports[1]?.projectId).toBe("prj_b")
    expect(reports[2]?.projectId).toBe("prj_default")
  })

  it("maps session/task/recall/remember onto the agent-rag client", async () => {
    const client = makeClient()
    const boot = await createButlerMemoryFromEnv(baseEnv, { agentRagClient: client })
    expect(boot?.mode).toBe("http")
    expect(boot?.target).toBe("http://rag.test")
    expect(boot?.projectId).toBe("prj_123")

    await boot?.ports.butler.recordSessionSummary({
      userId: "wx-openid-9",
      sessionId: "s1",
      summary: "用户偏好中文回复",
      profile: { preferences: ["中文回复"] },
      facts: [{ title: "部署", text: "部署前先跑测试", kind: "convention", tags: ["ci"] }],
      occurredAt: "2026-11-30T10:00:00.000Z",
    })
    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-1",
      projectId: "lingwen",
      goal: "加卷管理",
      summary: "完成批量设卷",
      status: "completed",
      changedFiles: ["src/lib/repo.js"],
      tests: { command: "pnpm test", passed: true },
      occurredAt: "2026-11-30T11:00:00.000Z",
    })
    await boot?.ports.butler.rememberUserMemory?.({
      userId: "wx-openid-9",
      fact: { title: "语气", text: "直接给结论", kind: "preference" },
    })
    const recalled = await boot?.ports.butler.recallUserMemory?.("部署", 4, "wx-openid-9")
    expect(recalled?.map((hit) => hit.title)).toEqual(["用户偏好", "重复", "项目约定"])

    const session = client.calls.find((call) => call.op === "reportSession")
    expect(session?.input).toMatchObject({
      ownerId: "user-1",
      sessionId: "s1",
      summary: "用户偏好中文回复",
      client: "wfxm",
      profile: { preferences: ["中文回复"] },
      facts: [{ title: "部署", text: "部署前先跑测试", kind: "convention", tags: ["ci"] }],
    })

    const task = client.calls.find((call) => call.op === "reportTask")
    expect(task?.input).toMatchObject({
      ownerId: "user-1",
      projectId: "prj_123",
      taskId: "task-1",
      goal: "加卷管理",
      status: "completed",
      changedFiles: ["src/lib/repo.js"],
      tests: { command: "pnpm test", passed: true },
      client: "wfxm",
    })

    const remember = client.calls.find((call) => call.op === "remember")
    expect(remember?.input).toMatchObject({
      ownerId: "user-1",
      scope: "user",
      kind: "preference",
      title: "语气",
      text: "直接给结论",
      client: "wfxm",
    })

    const recalls = client.calls.filter((call) => call.op === "recall")
    expect(recalls).toHaveLength(2)
    expect(recalls[0]?.input).toMatchObject({ ownerId: "user-1", text: "部署", limit: 4 })
    expect(recalls[1]?.input).toMatchObject({
      ownerId: "user-1",
      projectId: "prj_123",
      text: "部署",
      limit: 5,
    })
  })

  it("keeps working when project resolution fails and reports with a locator", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const client = makeClient({ resolve: async () => Promise.reject(new Error("registry down")) })

    const boot = await createButlerMemoryFromEnv(baseEnv, { agentRagClient: client })
    expect(boot?.projectId).toBeUndefined()

    const recalled = await boot?.ports.butler.recallUserMemory?.("中文")
    expect(recalled).toEqual([
      { title: "用户偏好", text: "中文回复" },
      { title: "重复", text: "同一条" },
    ])

    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-2",
      projectId: "lingwen",
      goal: "修 bug",
      summary: "完成",
      status: "completed",
      occurredAt: "2026-11-30T12:00:00.000Z",
    })

    const recalls = client.calls.filter((call) => call.op === "recall")
    expect(recalls).toHaveLength(1)
    const task = client.calls.find((call) => call.op === "reportTask")
    expect(task?.input).toMatchObject({
      project: { localPath: "/home/ailearn/projects/LingWen" },
      taskId: "task-2",
    })
    expect(task?.input).not.toHaveProperty("projectId")
  })

  it("re-resolves the project after a transient bootstrap failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    let resolveCalls = 0
    const client = makeClient({
      resolve: async () => {
        resolveCalls += 1
        if (resolveCalls === 1) throw new Error("fetch failed")
        return { projectId: "prj_123" }
      },
      recall: async (input) =>
        input.projectId === undefined
          ? [{ record: { title: "用户偏好", text: "中文" } }]
          : [{ record: { title: "项目约定", text: "先跑 typecheck" } }],
    })

    const boot = await createButlerMemoryFromEnv(
      { ...baseEnv, BUTLER_V5_MEMORY_PROJECT_RETRY_MS: "0" },
      { agentRagClient: client },
    )
    expect(boot?.projectId).toBeUndefined()

    const recalled = await boot?.ports.butler.recallUserMemory?.("交付约定")
    expect(recalled).toEqual([
      { title: "用户偏好", text: "中文" },
      { title: "项目约定", text: "先跑 typecheck" },
    ])
    expect(resolveCalls).toBe(2)

    // Once resolved it is cached: no further resolve round-trips.
    await boot?.ports.butler.recallUserMemory?.("交付约定")
    expect(resolveCalls).toBe(2)
    const recalls = client.calls.filter((call) => call.op === "recall")
    expect(recalls[recalls.length - 1]?.input).toMatchObject({
      ownerId: "user-1",
      projectId: "prj_123",
    })

    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-4",
      projectId: "lingwen",
      goal: "补测试",
      summary: "完成",
      status: "completed",
      occurredAt: "2026-11-30T14:00:00.000Z",
    })
    const task = client.calls.find((call) => call.op === "reportTask")
    expect(task?.input).toMatchObject({ projectId: "prj_123", taskId: "task-4" })
    expect(task?.input).not.toHaveProperty("project")
  })

  it("skips task reports when no project locator is configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const client = makeClient()
    const boot = await createButlerMemoryFromEnv(
      {
        BUTLER_V5_MEMORY_MODE: "http",
        BUTLER_V5_MEMORY_URL: "http://rag.test",
        BUTLER_V5_OWNER_ID: "user-1",
      },
      { agentRagClient: client },
    )
    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-3",
      projectId: "lingwen",
      goal: "无项目",
      summary: "跳过",
      status: "partial",
      occurredAt: "2026-11-30T13:00:00.000Z",
    })
    expect(client.calls.some((call) => call.op === "reportTask")).toBe(false)
  })

  it("returns no hits when recall fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const client = makeClient({ recall: async () => Promise.reject(new Error("boom")) })
    const boot = await createButlerMemoryFromEnv(baseEnv, { agentRagClient: client })
    await expect(boot?.ports.butler.recallUserMemory?.("x")).resolves.toEqual([])
  })

  it("still supports legacy-json when no durable store is wired", async () => {
    const root = mkdtempSync(join(tmpdir(), "butler-memory-http-"))
    roots.push(root)
    const boot = await createButlerMemoryFromEnv({
      BUTLER_V5_MEMORY_MODE: "legacy-json",
      BUTLER_V5_MEMORY_PATH: join(root, "memory.json"),
      BUTLER_V5_OWNER_ID: "user-1",
    })
    expect(boot?.mode).toBe("legacy-json")
    expect(boot?.target.endsWith("memory.json")).toBe(true)
  })
})

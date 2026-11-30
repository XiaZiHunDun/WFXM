import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createButlerMemoryFromEnv } from "./butler-memory-bootstrap.js"

interface CapturedRequest {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: unknown
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function makeFetch(
  handler: (path: string, body: unknown) => Response | Promise<Response>,
  captured: CapturedRequest[],
): typeof fetch {
  return async (input, init) => {
    const url = String(input)
    const path = new URL(url).pathname
    const headers = new Headers(init?.headers)
    const raw = typeof init?.body === "string" ? init.body : undefined
    const body: unknown = raw === undefined ? undefined : JSON.parse(raw)
    captured.push({ url, method: init?.method ?? "GET", headers, body })
    return handler(path, body)
  }
}

const baseEnv = {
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
  it("maps session/task/recall/remember onto agent-rag HTTP", async () => {
    const captured: CapturedRequest[] = []
    const fetchImpl = makeFetch((path, body) => {
      if (path === "/v1/projects/resolve") {
        return json({
          project: { projectId: "prj_123", key: "git:github.com/x/y", aliases: [] },
        })
      }
      if (path === "/v1/recall") {
        const projectId = (body as { projectId?: string }).projectId
        return json({
          hits: projectId
            ? [
                { record: { title: "项目约定", text: "先跑 typecheck" } },
                { record: { title: "重复", text: "同一条" } },
              ]
            : [
                { record: { title: "用户偏好", text: "中文回复" } },
                { record: { title: "重复", text: "同一条" } },
              ],
        })
      }
      if (path === "/v1/remember") return json({ record: { id: "m1" } })
      if (path === "/v1/sessions/report") return json({ written: 1, recordIds: ["s1"], issues: [] })
      if (path === "/v1/tasks/report") return json({ written: 1, recordIds: ["t1"], issues: [] })
      return new Response("not found", { status: 404 })
    }, captured)

    const boot = await createButlerMemoryFromEnv(baseEnv, { fetchImpl })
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

    const session = captured.find((req) => req.url.endsWith("/v1/sessions/report"))
    expect(session?.body).toMatchObject({
      ownerId: "user-1",
      sessionId: "s1",
      summary: "用户偏好中文回复",
      client: "wfxm",
      profile: { preferences: ["中文回复"] },
      facts: [{ title: "部署", text: "部署前先跑测试", kind: "convention", tags: ["ci"] }],
    })

    const task = captured.find((req) => req.url.endsWith("/v1/tasks/report"))
    expect(task?.body).toMatchObject({
      ownerId: "user-1",
      projectId: "prj_123",
      taskId: "task-1",
      goal: "加卷管理",
      status: "completed",
      changedFiles: ["src/lib/repo.js"],
      tests: { command: "pnpm test", passed: true },
      client: "wfxm",
    })

    const remember = captured.find((req) => req.url.endsWith("/v1/remember"))
    expect(remember?.body).toMatchObject({
      ownerId: "user-1",
      scope: "user",
      kind: "preference",
      title: "语气",
      text: "直接给结论",
      client: "wfxm",
    })

    const recalls = captured.filter((req) => req.url.endsWith("/v1/recall"))
    expect(recalls).toHaveLength(2)
    expect(recalls[0]?.body).toMatchObject({ ownerId: "user-1", text: "部署", limit: 4 })
    expect(recalls[1]?.body).toMatchObject({
      ownerId: "user-1",
      projectId: "prj_123",
      text: "部署",
      limit: 5,
    })
    expect(recalls[0]?.headers.get("authorization")).toBe("Bearer secret-token")
  })

  it("keeps working when project resolution fails and reports with a locator", async () => {
    const captured: CapturedRequest[] = []
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const fetchImpl = makeFetch((path) => {
      if (path === "/v1/projects/resolve") throw new Error("registry down")
      if (path === "/v1/recall") {
        return json({ hits: [{ record: { title: "用户偏好", text: "中文" } }] })
      }
      return json({ written: 1, recordIds: ["r1"], issues: [] })
    }, captured)

    const boot = await createButlerMemoryFromEnv(baseEnv, { fetchImpl })
    expect(boot?.projectId).toBeUndefined()

    const recalled = await boot?.ports.butler.recallUserMemory?.("中文")
    expect(recalled).toEqual([{ title: "用户偏好", text: "中文" }])

    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-2",
      projectId: "lingwen",
      goal: "修 bug",
      summary: "完成",
      status: "completed",
      occurredAt: "2026-11-30T12:00:00.000Z",
    })

    const recalls = captured.filter((req) => req.url.endsWith("/v1/recall"))
    expect(recalls).toHaveLength(1)
    const task = captured.find((req) => req.url.endsWith("/v1/tasks/report"))
    expect(task?.body).toMatchObject({
      project: { localPath: "/home/ailearn/projects/LingWen" },
      taskId: "task-2",
    })
    expect(task?.body).not.toHaveProperty("projectId")
  })

  it("re-resolves the project after a transient bootstrap failure", async () => {
    const captured: CapturedRequest[] = []
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    let resolveCalls = 0
    const fetchImpl = makeFetch((path, body) => {
      if (path === "/v1/projects/resolve") {
        resolveCalls += 1
        if (resolveCalls === 1) throw new Error("fetch failed")
        return json({
          project: { projectId: "prj_123", key: "git:github.com/x/y", aliases: [] },
        })
      }
      if (path === "/v1/recall") {
        const projectId = (body as { projectId?: string }).projectId
        return json({
          hits: projectId
            ? [{ record: { title: "项目约定", text: "先跑 typecheck" } }]
            : [{ record: { title: "用户偏好", text: "中文" } }],
        })
      }
      return json({ written: 1, recordIds: ["r1"], issues: [] })
    }, captured)

    const boot = await createButlerMemoryFromEnv(
      { ...baseEnv, BUTLER_V5_MEMORY_PROJECT_RETRY_MS: "0" },
      { fetchImpl },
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
    const recalls = captured.filter((req) => req.url.endsWith("/v1/recall"))
    expect(recalls[recalls.length - 1]?.body).toMatchObject({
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
    const task = captured.find((req) => req.url.endsWith("/v1/tasks/report"))
    expect(task?.body).toMatchObject({ projectId: "prj_123", taskId: "task-4" })
    expect(task?.body).not.toHaveProperty("project")
  })

  it("skips task reports when no project locator is configured", async () => {
    const captured: CapturedRequest[] = []
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const fetchImpl = makeFetch(() => json({ written: 0, recordIds: [], issues: [] }), captured)

    const boot = await createButlerMemoryFromEnv(
      { BUTLER_V5_MEMORY_URL: "http://rag.test", BUTLER_V5_OWNER_ID: "user-1" },
      { fetchImpl },
    )
    await boot?.ports.task.recordTaskOutcome({
      taskId: "task-3",
      projectId: "lingwen",
      goal: "无项目",
      summary: "跳过",
      status: "partial",
      occurredAt: "2026-11-30T13:00:00.000Z",
    })
    expect(captured.some((req) => req.url.endsWith("/v1/tasks/report"))).toBe(false)
  })

  it("returns no hits when recall fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const fetchImpl = makeFetch(() => new Response("boom", { status: 500 }), [])
    const boot = await createButlerMemoryFromEnv(baseEnv, { fetchImpl })
    await expect(boot?.ports.butler.recallUserMemory?.("x")).resolves.toEqual([])
  })

  it("still supports the embedded JSON mode", async () => {
    const root = mkdtempSync(join(tmpdir(), "butler-memory-http-"))
    roots.push(root)
    const boot = await createButlerMemoryFromEnv({
      BUTLER_V5_MEMORY_PATH: join(root, "memory.json"),
      BUTLER_V5_OWNER_ID: "user-1",
    })
    expect(boot?.mode).toBe("local")
    expect(boot?.target.endsWith("memory.json")).toBe(true)
  })
})

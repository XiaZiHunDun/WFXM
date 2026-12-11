import { afterEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { createInboundReceiptStore, type InboundReceiptStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import type { ButlerTaskPort, ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import { ButlerRuntime, MemoryButlerSessionStore } from "@butler/runtime/butler/index.js"
import type { ButlerAssembly } from "../../butler/assembly.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { parseProjectRoots, registerButlerRoutes } from "./butler.js"

const env: NodeJS.ProcessEnv = {
  BUTLER_V5_INBOUND_SHARED_SECRET: "test-secret",
}

function fakeTasks(initial: readonly ButlerTaskRef[] = []) {
  const tasks = [...initial]
  const approvals: { taskId: string; approved: boolean }[] = []
  const port: ButlerTaskPort & { readonly approvals: typeof approvals } = {
    approvals,
    async start(input) {
      return { taskId: "t-new", projectId: input.projectId, status: "idle" }
    },
    async status(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async list(projectId) {
      return projectId ? tasks.filter((task) => task.projectId === projectId) : tasks
    },
    async approve(taskId, approved) {
      approvals.push({ taskId, approved })
      const task = tasks.find((entry) => entry.taskId === taskId)
      return task ? { ...task, status: "idle", pending: undefined } : null
    },
  }
  return port
}

function fakeAssembly(tasks?: ButlerTaskPort): ButlerAssembly {
  const butler = new ButlerRuntime({
    model: {
      async complete() {
        return { content: "好的" }
      },
    },
    store: new MemoryButlerSessionStore(),
    ...(tasks === undefined ? {} : { tasks }),
    clock: () => "2026-11-17T10:00:00.000Z",
  })
  return { butler, tasks: null as never, runner: null as never }
}

function makeApp(
  createAssembly: () => ButlerAssembly,
  options: {
    receiptStore?: InboundReceiptStore
    env?: NodeJS.ProcessEnv
    attachmentService?: Wiring["attachmentService"]
  } = {},
): Hono {
  const app = new Hono()
  const wiring = {
    ...(options.receiptStore === undefined ? {} : { inboundReceiptStore: options.receiptStore }),
    ...(options.attachmentService === undefined
      ? {}
      : { attachmentService: options.attachmentService }),
  } as Wiring
  registerButlerRoutes(app, wiring, { env: options.env ?? env, createAssembly })
  return app
}

async function post(
  app: Hono,
  body: unknown,
  secret: string | null = "test-secret",
): Promise<Response> {
  return app.request("/v1/wechat/butler/inbound", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { "x-inbound-secret": secret }),
    },
    body: JSON.stringify(body),
  })
}

describe("registerButlerRoutes", () => {
  let receiptDb: TestDb | undefined

  afterEach(async () => {
    await receiptDb?.close()
    receiptDb = undefined
  })

  it("replays a completed message after a process restart without invoking runtime again", async () => {
    receiptDb = await makeTestDb()
    const store = createInboundReceiptStore(receiptDb)
    let assemblies = 0
    const createAssembly = () => {
      assemblies += 1
      return fakeAssembly()
    }
    const body = {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      content: "你好",
      messageId: "msg-restart-1",
    }
    const first = await post(makeApp(createAssembly, { receiptStore: store }), body)
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { reply: string }

    // A new app and provider mimic a fresh process: no in-memory seen-id cache.
    const second = await post(makeApp(createAssembly, { receiptStore: store }), body)
    expect(second.status).toBe(200)
    const replay = (await second.json()) as { reply: string }
    expect(replay.reply).toBe(firstBody.reply)
    expect(second.headers.get("x-inbound-replayed")).toBe("true")
    expect(assemblies).toBe(1)
  })

  it("rejects reuse of a completed messageId with a different payload", async () => {
    receiptDb = await makeTestDb()
    const store = createInboundReceiptStore(receiptDb)
    const app = makeApp(() => fakeAssembly(), { receiptStore: store })
    const body = {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      content: "你好",
      messageId: "msg-conflict-1",
    }
    expect((await post(app, body)).status).toBe(200)
    const conflict = await post(app, { ...body, content: "执行另一个操作" })
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toMatchObject({ code: "message_id_conflict" })
  })

  it("serves a plain message through the butler runtime", async () => {
    const app = makeApp(() => fakeAssembly())
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      projectId: "p1",
      content: "你好",
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      conversationId: "c1",
      reply: "好的",
      route: "agent",
      sent: true,
    })
  })

  it("passes inbound images to a vision-capable plan model without persisting base64", async () => {
    const store = new MemoryButlerSessionStore()
    const seen: {
      role: string
      content: string
      contentParts?: readonly { type: string; mimeType?: string }[]
    }[][] = []
    const assembly: ButlerAssembly = {
      butler: new ButlerRuntime({
        model: {
          async complete({ messages }) {
            seen.push(messages)
            return { content: "看到图片了" }
          },
        },
        store,
        clock: () => "2026-11-17T10:00:00.000Z",
      }),
      tasks: null as never,
      runner: null as never,
    }
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const app = makeApp(() => assembly, {
      env: {
        ...env,
        MINIMAX_API_KEY: "sk-mm",
        BUTLER_V5_MODEL_PLAN: "MiniMax-M3",
      },
      attachmentService: {
        async read(attachmentId: string) {
          if (attachmentId !== "att-1") return null
          return {
            record: {
              id: "att-1",
              subject: "owner",
              filename: "photo.png",
              mimeType: "image/png",
              byteSize: png.byteLength,
              kind: "image" as const,
              storagePath: "att-1/photo.png",
              extractedText: "",
              parseStatus: "metadata_only" as const,
              parseError: null,
              provenance: {},
              createdAt: 1,
              updatedAt: 1,
            },
            bytes: Buffer.from(png),
          }
        },
      } as unknown as Wiring["attachmentService"],
    })
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      content: "这张图是什么？",
      attachments: [{ id: "att-1", mimeType: "image/png", name: "photo.png" }],
    })
    expect(res.status).toBe(200)

    const user = seen[0]?.find((message) => message.role === "user")
    expect(user?.contentParts).toEqual([
      { type: "text", text: "这张图是什么？" },
      { type: "image", mimeType: "image/png", data: Buffer.from(png).toString("base64") },
    ])
    const saved = await store.load("c1")
    expect(saved?.messages.every((message) => message.contentParts === undefined)).toBe(true)
  })

  it("ignores inbound images when the plan model is text-only", async () => {
    const assembly = fakeAssembly()
    const app = makeApp(() => assembly, {
      env: { ...env, DEEPSEEK_API_KEY: "sk-ds", BUTLER_V5_MODEL_PLAN: "deepseek-chat" },
      attachmentService: {
        async read() {
          throw new Error("should not read attachments for a text-only plan model")
        },
      } as unknown as Wiring["attachmentService"],
    })
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      content: "[图片] photo.png attachmentId=att-1",
      attachments: [{ id: "att-1", mimeType: "image/png", name: "photo.png" }],
    })
    expect(res.status).toBe(200)
  })

  it("routes an approval payload to the task layer", async () => {
    const tasks = fakeTasks([
      {
        taskId: "t1",
        projectId: "p1",
        status: "paused",
        pending: { toolName: "write", reason: "需要审批" },
      },
    ])
    const app = makeApp(() => fakeAssembly(tasks))
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      projectId: "p1",
      approvalPayload: "approve:t1",
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ route: "rule", rule: "approval-card", taskId: "t1" })
    expect(tasks.approvals).toEqual([{ taskId: "t1", approved: true }])
  })

  it("rejects an unparsable approval payload", async () => {
    const app = makeApp(() => fakeAssembly())
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      projectId: "p1",
      approvalPayload: "button-42",
    })

    expect(res.status).toBe(400)
  })

  it("requires the inbound shared secret", async () => {
    const app = makeApp(() => fakeAssembly())
    const res = await post(app, { apiVersion: "v1", fromUserId: "u1", content: "hi" }, null)
    expect(res.status).toBe(401)
  })

  it("validates the body before building the runtime", async () => {
    const app = makeApp(() => {
      throw new Error("should not be called")
    })
    const res = await post(app, { apiVersion: "v1" })
    expect(res.status).toBe(400)
  })

  it("returns 503 when the runtime cannot be assembled", async () => {
    const app = makeApp(() => {
      throw new Error("MINIMAX_BASE_URL is required for the pi task layer")
    })
    const res = await post(app, {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      projectId: "p1",
      content: "你好",
    })

    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("MINIMAX_BASE_URL"),
    })
  })
})

describe("parseProjectRoots", () => {
  it("parses a JSON map", () => {
    expect(parseProjectRoots({ BUTLER_V5_PROJECT_ROOTS: '{"p1":"/srv/p1"}' })).toEqual({
      p1: "/srv/p1",
    })
  })

  it("returns an empty map when unset", () => {
    expect(parseProjectRoots({})).toEqual({})
  })

  it("rejects malformed or non-object values", () => {
    expect(() => parseProjectRoots({ BUTLER_V5_PROJECT_ROOTS: "nope" })).toThrow(/valid JSON/)
    expect(() => parseProjectRoots({ BUTLER_V5_PROJECT_ROOTS: '["/srv/p1"]' })).toThrow(
      /object of projectId/,
    )
    expect(() => parseProjectRoots({ BUTLER_V5_PROJECT_ROOTS: '{"p1":12}' })).toThrow(
      /invalid root for p1/,
    )
  })
})

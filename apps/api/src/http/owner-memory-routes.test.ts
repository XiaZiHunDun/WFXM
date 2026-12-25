import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import {
  createDurableMemoryStore,
  createRuntimeStore,
  type DurableMemoryStore,
} from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { createOwnerRoutes } from "./owner-routes.js"
import { loadDurableMemorySystemPrefix } from "../memory/durable-memory-inject.js"

describe("owner durable memory routes", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring
  let app: Hono

  beforeEach(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "w-mem" })
    const runtimeStore = createRuntimeStore(db.db)
    const durableMemoryStore = createDurableMemoryStore(db.db)
    wiring = makeWiring({
      bridge,
      workerId: "w-mem",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      durableMemoryStore,
      backfillConversation: async () => undefined,
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    await db.close()
  })

  it("creates lists and deletes memories", async () => {
    const createRes = await app.request("/v1/owner/memories", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: "owner",
        content: "喜欢简短中文回复",
        sourceKind: "owner",
      }),
    })
    expect(createRes.status).toBe(200)
    const created = (await createRes.json()) as {
      ok: boolean
      item: { id: string; status: string }
    }
    expect(created.ok).toBe(true)
    expect(created.item.status).toBe("candidate")

    const listRes = await app.request("/v1/owner/memories?subject=owner")
    const listed = (await listRes.json()) as { items: unknown[] }
    expect(listed.items).toHaveLength(1)

    const delRes = await app.request(`/v1/owner/memories/${created.item.id}`, {
      method: "DELETE",
    })
    expect(delRes.status).toBe(200)
  })

  it("injects confirmed memories when env enabled", async () => {
    const created = createDurableMemoryRecord({
      subject: "owner",
      content: "时区上海",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: Date.now(),
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const store = wiring.durableMemoryStore
    expect(store).not.toBeNull()
    if (!store) return
    await store.create(created.value)

    expect(
      await loadDurableMemorySystemPrefix({
        store,
        subject: "owner",
        query: "时区",
        env: {},
      }),
    ).toBeNull()

    const prefix = await loadDurableMemorySystemPrefix({
      store,
      subject: "owner",
      query: "时区",
      env: { BUTLER_V5_DURABLE_MEMORY: "1" },
    })
    expect(prefix).toContain("Durable Memory")
    expect(prefix).toContain("时区上海")
  })

  it("truncates the injected prefix to the configured char budget", async () => {
    const store = wiring.durableMemoryStore
    if (!store) throw new Error("store not wired")
    for (let i = 0; i < 2; i += 1) {
      const created = createDurableMemoryRecord({
        subject: "owner",
        content: `${i}-${"长".repeat(1200)}`,
        sourceKind: "owner",
        status: "confirmed",
        nowMs: Date.now() + i,
      })
      if (!created.ok) throw new Error(created.reason)
      await store.create(created.value)
    }

    const prefix = await loadDurableMemorySystemPrefix({
      store,
      subject: "owner",
      env: { BUTLER_V5_DURABLE_MEMORY: "1" },
      maxChars: 200,
    })
    expect(prefix).not.toBeNull()
    expect(prefix?.length).toBe(200)
    expect(prefix?.endsWith("…")).toBe(true)
  })

  it("returns null instead of throwing when the memory store fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const failing = {
        listBySubject: async () => {
          throw new Error("db down")
        },
      } as unknown as DurableMemoryStore
      await expect(
        loadDurableMemorySystemPrefix({
          store: failing,
          subject: "owner",
          env: { BUTLER_V5_DURABLE_MEMORY: "1" },
        }),
      ).resolves.toBeNull()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})

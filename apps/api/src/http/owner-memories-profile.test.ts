import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import {
  confirmDurableMemory,
  createDurableMemoryRecord,
} from "@butler/domain/knowledge/durable-memory.js"
import { createDurableMemoryStore, createRuntimeStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { createOwnerRoutes } from "./owner-routes.js"

let db: Awaited<ReturnType<typeof makeTestDb>>
let wiring: Wiring
let app: Hono

beforeEach(async () => {
  db = await makeTestDb()
  const bridge = new EventBridge({ db: db.db, workerId: "w-prof" })
  const runtimeStore = createRuntimeStore(db.db)
  const durableMemoryStore = createDurableMemoryStore(db.db)
  wiring = makeWiring({
    bridge,
    workerId: "w-prof",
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

describe("owner memories profile + supersession", () => {
  it("GET /v1/owner/memories/metrics returns db stats and recall telemetry", async () => {
    const res = await app.request("/v1/owner/memories/metrics?subject=owner")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      stats: { candidatesPending: number }
      telemetry: { durableHits: number }
    }
    expect(body.ok).toBe(true)
    expect(body.stats.candidatesPending).toBeGreaterThanOrEqual(0)
    expect(body.telemetry.durableHits).toBeGreaterThanOrEqual(0)
  })

  it("GET /v1/owner/memories/profile returns aggregate from profile_slot rows", async () => {
    const store = wiring.durableMemoryStore
    if (!store) throw new Error("durableMemoryStore missing")
    const made = createDurableMemoryRecord({
      subject: "owner",
      content: "称呼：老爷",
      sourceKind: "message",
      status: "candidate",
      memoryKind: "profile_slot",
      canonicalKey: "profile:displayName",
      provenance: { messageId: "m1" },
      payload: { slot: "displayName", value: "老爷" },
      nowMs: 1,
    })
    if (!made.ok) throw new Error(made.reason)
    await store.create(confirmDurableMemory(made.value, 2))

    const res = await app.request("/v1/owner/memories/profile?subject=owner")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { aggregate: { displayName?: string }; slots: unknown[] }
    expect(body.aggregate.displayName).toBe("老爷")
    expect(body.slots.length).toBeGreaterThan(0)
  })

  it("confirm with supersedesMemoryId retires the prior confirmed row", async () => {
    const store = wiring.durableMemoryStore
    if (!store) throw new Error("durableMemoryStore missing")
    const prior = createDurableMemoryRecord({
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      subject: "owner",
      content: "旧",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: 1,
    })
    const cand = createDurableMemoryRecord({
      id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
      subject: "owner",
      content: "新",
      sourceKind: "owner",
      status: "candidate",
      nowMs: 2,
    })
    if (!prior.ok || !cand.ok) throw new Error("seed failed")
    await store.create(prior.value)
    await store.create(cand.value)

    const res = await app.request(`/v1/owner/memories/${cand.value.id}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ supersedesMemoryId: prior.value.id }),
    })
    expect(res.status).toBe(200)
    const old = await store.get(prior.value.id)
    expect(old?.status).toBe("superseded")
    const confirmed = await store.listBySubject({ subject: "owner", status: "confirmed" })
    expect(confirmed.map((r) => r.id)).toContain(cand.value.id)
    expect(confirmed.some((r) => r.id === prior.value.id)).toBe(false)
  })
})

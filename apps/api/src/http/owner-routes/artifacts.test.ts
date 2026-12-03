import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createArtifactStore } from "@butler/persistence"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { makeWiring } from "../../bootstrap/wiring.js"
import { createArtifactService } from "../../artifacts/artifact-service.js"
import * as ownerAuth from "../owner-auth.js"
import { resetOwnerRateLimitForTests } from "../../lib/owner-rate-limit.js"
import { createOwnerRoutes } from "../owner-routes.js"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

describe("owner artifact routes", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let root: string
  let app: Hono

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    db = await makeTestDb()
    root = mkdtempSync(join(tmpdir(), "owner-artifacts-"))
    const artifactService = createArtifactService({
      store: createArtifactStore(db.db),
      rootDir: root,
      env: {},
    })
    await artifactService.save({
      source: "upload",
      subject: "owner",
      filename: "a.txt",
      mimeType: "text/plain",
      bytes: enc("alpha"),
    })
    await artifactService.save({
      source: "generated",
      subject: "owner",
      filename: "b.png",
      mimeType: "image/png",
      bytes: enc("beta"),
    })
    const runtimeStore = createRuntimeStore(db.db)
    const wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "test" }),
      workerId: "test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      artifactService,
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("lists, filters and totals artifacts", async () => {
    const all = await app.request("/v1/owner/artifacts")
    expect(all.status).toBe(200)
    const allBody = (await all.json()) as { items: { id: string; source: string }[] }
    expect(allBody.items).toHaveLength(2)

    const generated = await app.request("/v1/owner/artifacts?source=generated")
    const generatedBody = (await generated.json()) as { items: { source: string }[] }
    expect(generatedBody.items.map((item) => item.source)).toEqual(["generated"])

    const stats = await app.request("/v1/owner/artifacts/stats")
    expect(stats.status).toBe(200)
    const statsBody = (await stats.json()) as {
      totalCount: number
      totalBytes: number
      bySource: unknown[]
    }
    expect(statsBody.totalCount).toBe(2)
    expect(statsBody.totalBytes).toBe(9)
    expect(statsBody.bySource).toHaveLength(2)

    const bad = await app.request("/v1/owner/artifacts?source=other")
    expect(bad.status).toBe(400)
  })

  it("reads metadata and content, then deletes", async () => {
    const list = await app.request("/v1/owner/artifacts?source=upload")
    const body = (await list.json()) as { items: { id: string }[] }
    const id = body.items[0]?.id ?? ""

    const meta = await app.request(`/v1/owner/artifacts/${id}`)
    expect(meta.status).toBe(200)

    const content = await app.request(`/v1/owner/artifacts/${id}/content`)
    expect(content.status).toBe(200)
    expect(content.headers.get("content-type")).toContain("text/plain")
    expect(await content.text()).toBe("alpha")

    const deleted = await app.request(`/v1/owner/artifacts/${id}`, { method: "DELETE" })
    expect(deleted.status).toBe(200)
    expect((await app.request(`/v1/owner/artifacts/${id}`)).status).toBe(404)
  })

  it("returns 401 when owner auth fails", async () => {
    vi.spyOn(ownerAuth, "ownerAuthorized").mockReturnValue(false)
    const res = await app.request("/v1/owner/artifacts")
    expect(res.status).toBe(401)
  })
})

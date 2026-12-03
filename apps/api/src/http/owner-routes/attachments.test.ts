import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createAttachmentStore } from "@butler/persistence/attachment-store.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createOwnerRoutes } from "../owner-routes.js"
import { makeWiring, type Wiring } from "../../bootstrap/wiring.js"
import { createAttachmentService } from "../../wechat/attachment-service.js"
import { resetOwnerRateLimitForTests } from "../../lib/owner-rate-limit.js"

describe("owner attachment routes", () => {
  let db: TestDb
  let root: string
  let app: Hono
  let wiring: Wiring

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    root = mkdtempSync(join(tmpdir(), "owner-attachments-"))
    db = await makeTestDb()
    const runtimeStore = createRuntimeStore(db.db)
    const attachmentStore = createAttachmentStore(db.db)
    wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "att-test" }),
      workerId: "att-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      attachmentStore,
      attachmentService: createAttachmentService({
        store: attachmentStore,
        rootDir: root,
        env: {},
      }),
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  async function upload(filename: string, mimeType: string, text: string): Promise<string> {
    const form = new FormData()
    form.set("subject", "owner")
    form.set("file", new File([text], filename, { type: mimeType }))
    const res = await app.request("/v1/owner/attachments", { method: "POST", body: form })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; item: { id: string; parseStatus: string } }
    expect(body.ok).toBe(true)
    return body.item.id
  }

  it("uploads, lists, reads and deletes an attachment", async () => {
    const id = await upload("notes.txt", "text/plain", "hello route")

    const list = await app.request("/v1/owner/attachments?subject=owner")
    expect(list.status).toBe(200)
    const listed = (await list.json()) as { items: { id: string; filename: string }[] }
    expect(listed.items.map((item) => item.id)).toContain(id)

    const detail = await app.request(`/v1/owner/attachments/${id}`)
    const detailBody = (await detail.json()) as {
      item: { extractedText: string; parseStatus: string }
    }
    expect(detailBody.item).toMatchObject({
      extractedText: "hello route",
      parseStatus: "parsed",
    })

    const content = await app.request(`/v1/owner/attachments/${id}/content`)
    expect(content.status).toBe(200)
    expect(await content.text()).toBe("hello route")

    const deleted = await app.request(`/v1/owner/attachments/${id}`, { method: "DELETE" })
    expect(deleted.status).toBe(200)
    expect((await app.request(`/v1/owner/attachments/${id}/content`)).status).toBe(404)
  })

  it("rejects missing file and unsupported mime", async () => {
    const empty = new FormData()
    empty.set("subject", "owner")
    const missing = await app.request("/v1/owner/attachments", { method: "POST", body: empty })
    expect(missing.status).toBe(400)

    const form = new FormData()
    form.set("file", new File(["MZ"], "a.exe", { type: "application/x-msdownload" }))
    const bad = await app.request("/v1/owner/attachments", { method: "POST", body: form })
    expect(bad.status).toBe(400)
  })
})

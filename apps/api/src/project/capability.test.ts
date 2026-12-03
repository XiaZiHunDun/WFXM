import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createCapabilityStore } from "@butler/persistence/capability-store.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createCapabilityManager } from "@butler/runtime/capabilities/index.js"
import { createOwnerRoutes } from "../http/owner-routes.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { tryCapabilityCommand } from "./capability-commands.js"
import { resetOwnerRateLimitForTests } from "../lib/owner-rate-limit.js"

const SKILL = `---\nname: demo\ndescription: demo skill\n---\n\n# demo\n\n执行步骤。`

describe("capability center", () => {
  let db: TestDb
  let root: string
  let projectRoot: string
  let app: Hono
  let wiring: Wiring

  beforeEach(async () => {
    resetOwnerRateLimitForTests()
    root = mkdtempSync(join(tmpdir(), "cap-api-"))
    projectRoot = join(root, "DemoPilot")
    mkdirSync(projectRoot, { recursive: true })
    db = await makeTestDb()
    const runtimeStore = createRuntimeStore(db.db)
    const capabilities = createCapabilityManager({
      store: createCapabilityStore(db.db),
      projects: { DemoPilot: projectRoot },
      env: {},
      cwd: root,
    })
    await capabilities.reload()
    wiring = makeWiring({
      bridge: new EventBridge({ db: db.db, workerId: "cap-test" }),
      workerId: "cap-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      capabilities,
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    await wiring.capabilities.dispose()
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("installs a skill through owner REST after approval", async () => {
    const requested = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "install",
        kind: "skill",
        content: SKILL,
        projectId: "DemoPilot",
      }),
    })
    expect(requested.status).toBe(200)
    const pending = (await requested.json()) as { ok: boolean; requestId: string; status: string }
    expect(pending.ok).toBe(true)
    expect(pending.status).toBe("pending")

    const listed = await app.request("/v1/owner/capabilities/requests")
    const pendingList = (await listed.json()) as { requests: { requestId: string }[] }
    expect(pendingList.requests.map((r) => r.requestId)).toContain(pending.requestId)

    const approved = await app.request(
      `/v1/owner/capabilities/requests/${pending.requestId}/approve`,
      { method: "POST" },
    )
    expect(approved.status).toBe(200)

    const capabilities = await app.request("/v1/owner/capabilities")
    const body = (await capabilities.json()) as {
      capabilities: { id: string; status: string }[]
      policy: { version: number }
    }
    expect(body.capabilities).toContainEqual(
      expect.objectContaining({ id: "skill:demo", status: "enabled" }),
    )
    expect(body.policy.version).toBe(1)

    const consolePage = await app.request("/v1/owner/capabilities/console")
    expect(consolePage.status).toBe(200)
    expect(consolePage.headers.get("content-security-policy")).toContain("default-src 'self'")
  })

  it("supports detail, pagination, upgrade and rollback", async () => {
    const install = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "install",
        kind: "skill",
        content: SKILL,
        projectId: "DemoPilot",
      }),
    })
    const installBody = (await install.json()) as { requestId: string }
    await app.request(`/v1/owner/capabilities/requests/${installBody.requestId}/approve`, {
      method: "POST",
    })

    const paged = await app.request("/v1/owner/capabilities?limit=1&offset=0")
    const pagedBody = (await paged.json()) as {
      capabilities: { id: string }[]
      total: number
      limit: number
      offset: number
    }
    expect(pagedBody.total).toBe(1)
    expect(pagedBody.limit).toBe(1)
    expect(pagedBody.offset).toBe(0)
    expect(pagedBody.capabilities.map((record) => record.id)).toEqual(["skill:demo"])

    const detail = await app.request("/v1/owner/capabilities/skill%3Ademo")
    const detailBody = (await detail.json()) as {
      capability: { id: string; digest: string }
      exposure: { butler: { toolNames: string[] } }
      pendingRequests: unknown[]
      grants: number
    }
    expect(detailBody.capability.id).toBe("skill:demo")
    expect(detailBody.capability.digest.length).toBeGreaterThan(0)
    expect(detailBody.exposure.butler.toolNames).toEqual([])
    expect(detailBody.pendingRequests).toEqual([])
    expect(detailBody.grants).toBe(0)

    const upgraded = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "upgrade",
        name: "skill:demo",
        content: SKILL.replace("执行步骤。", "新版本步骤。"),
      }),
    })
    const upgradedBody = (await upgraded.json()) as { ok: boolean; requestId: string }
    expect(upgradedBody.ok).toBe(true)
    await app.request(`/v1/owner/capabilities/requests/${upgradedBody.requestId}/approve`, {
      method: "POST",
    })
    expect(wiring.capabilities.get("skill:demo")?.previousManifest).toBeTruthy()

    const rolled = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "rollback", name: "skill:demo" }),
    })
    const rolledBody = (await rolled.json()) as { ok: boolean; requestId: string }
    expect(rolledBody.ok).toBe(true)
    await app.request(`/v1/owner/capabilities/requests/${rolledBody.requestId}/approve`, {
      method: "POST",
    })
    expect(wiring.capabilities.get("skill:demo")?.previousManifest).toBeUndefined()
  })

  it("requires a request for disable and uninstall", async () => {
    const install = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "install",
        kind: "skill",
        content: SKILL,
        projectId: "DemoPilot",
      }),
    })
    const installBody = (await install.json()) as { requestId: string }
    await app.request(`/v1/owner/capabilities/requests/${installBody.requestId}/approve`, {
      method: "POST",
    })

    const disabled = await app.request("/v1/owner/capabilities/skill%3Ademo", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "disabled" }),
    })
    const disabledBody = (await disabled.json()) as { ok: boolean; requestId: string }
    expect(disabledBody.ok).toBe(true)
    await app.request(`/v1/owner/capabilities/requests/${disabledBody.requestId}/approve`, {
      method: "POST",
    })
    expect(wiring.capabilities.get("skill:demo")?.status).toBe("disabled")

    const removed = await app.request("/v1/owner/capabilities/skill%3Ademo", { method: "DELETE" })
    const removedBody = (await removed.json()) as { ok: boolean; requestId: string }
    expect(removedBody.ok).toBe(true)
    await app.request(`/v1/owner/capabilities/requests/${removedBody.requestId}/approve`, {
      method: "POST",
    })
    expect(wiring.capabilities.get("skill:demo")?.status).toBe("uninstalled")
  })

  it("installs via /能力 command and requires /确认能力", async () => {
    writeFileSync(join(projectRoot, "SKILL.md"), SKILL)
    const args = {
      wiring,
      content: "/能力 安装 skill SKILL.md",
      userId: "u1",
      conversationId: "c1",
      projectId: "DemoPilot",
    }
    const requested = await tryCapabilityCommand(args)
    expect(requested?.reply).toContain("已创建安装请求")
    const requestId = /请求 (\S+)；/.exec(requested?.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()

    const approved = await tryCapabilityCommand({
      ...args,
      content: `/确认能力 ${requestId}`,
    })
    expect(approved?.reply).toContain("skill:demo")
    expect(wiring.capabilities.get("skill:demo")?.status).toBe("enabled")

    const listed = await tryCapabilityCommand({ ...args, content: "/能力" })
    expect(listed?.reply).toContain("skill:demo")
  })

  it("rejects installs without a bound project", async () => {
    const result = await tryCapabilityCommand({
      wiring,
      content: "/能力 安装 skill ./SKILL.md",
      userId: "u1",
      conversationId: "c1",
    })
    expect(result?.reply).toContain("未绑定项目")
  })

  it("returns null for unrelated chat", async () => {
    const result = await tryCapabilityCommand({
      wiring,
      content: "今天天气怎么样",
      userId: "u1",
      conversationId: "c1",
    })
    expect(result).toBeNull()
  })
})

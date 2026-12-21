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
import type { McpToolBundle } from "../mcp/bootstrap.js"
import { createMcpSupervisor } from "../mcp/supervisor.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { tryCapabilityCommand } from "./capability-commands.js"
import { resetOwnerRateLimitForTests } from "../lib/owner-rate-limit.js"

const SKILL = `---\nname: demo\ndescription: demo skill\n---\n\n# demo\n\n执行步骤。`

const EMPTY_MCP: McpToolBundle = {
  runtimeTools: [],
  llmTools: [],
  mode: "off",
  discovered: [],
  servers: [],
  serverIdByCapability: {},
}

const MCP_MANIFEST = {
  schemaVersion: 1,
  kind: "mcp",
  name: "echo",
  version: "1.0.0",
  description: "echo",
  exposure: "task",
  mcp: {
    serverId: "echo",
    transport: "http",
    url: "https://echo.example.com/mcp",
    tools: [{ name: "echo", risk: "low" }],
  },
}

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
    const supervisor = createMcpSupervisor({
      env: {},
      base: EMPTY_MCP,
      runtimeStore,
      bootstrap: (async (serverId: string) => ({
        runtimeTools: [{ name: `mcp_${serverId}_echo` } as never],
        llmTools: [],
        mode: "http",
        discovered: [{ name: "echo" }],
        servers: [{ serverId, mode: "http", discovered: [{ name: "echo" }] }],
        serverIdByCapability: { [`mcp_${serverId}_echo`]: serverId },
        close: async () => undefined,
      })) as never,
    })
    const capabilities = createCapabilityManager({
      store: createCapabilityStore(db.db),
      projects: { DemoPilot: projectRoot },
      env: {},
      cwd: root,
      mcpRuntime: {
        install: async ({ manifest, scope }) => {
          await supervisor.install(manifest, scope)
        },
        remove: async (serverId) => {
          await supervisor.remove(serverId)
        },
      },
      validateMcp: () => null,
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
      mcpSupervisor: supervisor,
      mcpBundle: () => supervisor.current(),
      mcpFor: (projectId) => supervisor.bundleFor(projectId),
    })
    app = new Hono()
    createOwnerRoutes(app, wiring)
  })

  afterEach(async () => {
    await wiring.mcpSupervisor?.close()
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

  it("installs, exposes, disables and uninstalls an MCP server via /能力", async () => {
    writeFileSync(join(projectRoot, "mcp-echo.json"), JSON.stringify(MCP_MANIFEST))
    const args = {
      wiring,
      userId: "u1",
      conversationId: "c1",
      projectId: "DemoPilot",
    }
    const requested = await tryCapabilityCommand({
      ...args,
      content: "/能力 安装 mcp ./mcp-echo.json",
    })
    expect(requested?.reply).toContain("已创建安装请求")
    const requestId = /请求 (\S+)；/.exec(requested?.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()

    const approved = await tryCapabilityCommand({
      ...args,
      content: `/确认能力 ${requestId}`,
    })
    expect(approved?.reply).toContain("mcp:echo")
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("enabled")
    expect(wiring.mcpSupervisor?.status()).toEqual([
      expect.objectContaining({ serverId: "echo", connected: true, toolCount: 1 }),
    ])
    expect(wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_echo_echo")
    expect(wiring.mcpFor?.("DemoPilot").runtimeTools.map((tool) => tool.name)).toContain(
      "mcp_echo_echo",
    )
    expect(wiring.mcpFor?.("Other").runtimeTools.map((tool) => tool.name)).not.toContain(
      "mcp_echo_echo",
    )

    const detail = await tryCapabilityCommand({ ...args, content: "/能力 详情 mcp:echo" })
    expect(detail?.reply).toContain("已连接")
    expect(detail?.reply).toContain("工具 1 个")

    const now = new Date()
    const inbound = await wiring.runtimeStore.createConversationWithUserMessage({
      conversationId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      subject: "u1",
      content: { text: "hi" },
      triggerSource: "channel",
      idempotencyKey: "mcp-cap-conv",
      createdAt: now,
    })
    const run = await wiring.runtimeStore.createRun({
      id: crypto.randomUUID(),
      conversationId: inbound.conversationId,
      parentRunId: null,
      triggerSource: "channel",
      idempotencyKey: "mcp-cap-run",
      subject: "u1",
      goal: "g",
      budget: {},
      deadline: null,
      createdAt: now,
    })
    await wiring.runtimeStore.createScopedGrant({
      grantId: crypto.randomUUID(),
      runId: run.id,
      subject: "u1",
      capability: "mcp_echo_echo",
      scope: {
        capabilities: ["mcp_echo_echo"],
        digest: "d1",
        network: "allow",
        mcp: { serverId: "echo", toolName: "echo" },
      },
      remainingUses: 1,
      expiresAt: new Date(now.getTime() + 3600_000),
      createdAt: now,
    })
    expect(await wiring.runtimeStore.countActiveScopedGrantsForMcpServer("echo", now)).toBe(1)

    const disableReq = await tryCapabilityCommand({ ...args, content: "/能力 停用 mcp:echo" })
    const disableId = /请求 (\S+)；/.exec(disableReq?.reply ?? "")?.[1]
    await tryCapabilityCommand({ ...args, content: `/确认能力 ${disableId}` })
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("disabled")
    expect(wiring.mcp.runtimeTools).toHaveLength(0)
    expect(wiring.mcpSupervisor?.status()).toEqual([])
    expect(await wiring.runtimeStore.countActiveScopedGrantsForMcpServer("echo", now)).toBe(0)

    const enableReq = await tryCapabilityCommand({ ...args, content: "/能力 启用 mcp:echo" })
    const enableId = /请求 (\S+)；/.exec(enableReq?.reply ?? "")?.[1]
    await tryCapabilityCommand({ ...args, content: `/确认能力 ${enableId}` })
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("enabled")
    expect(wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_echo_echo")

    const uninstallReq = await tryCapabilityCommand({ ...args, content: "/能力 卸载 mcp:echo" })
    const uninstallId = /请求 (\S+)；/.exec(uninstallReq?.reply ?? "")?.[1]
    await tryCapabilityCommand({ ...args, content: `/确认能力 ${uninstallId}` })
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("uninstalled")
    expect(wiring.mcp.runtimeTools).toHaveLength(0)
    expect(wiring.mcpSupervisor?.status()).toEqual([])
  })

  it("shows the MCP manifest template and blocks non-owner global installs", async () => {
    const template = await tryCapabilityCommand({
      wiring,
      content: "/能力 安装 mcp",
      userId: "u1",
      conversationId: "c1",
      projectId: "DemoPilot",
    })
    expect(template?.reply).toContain('"schemaVersion":1')
    expect(template?.reply).toContain("https://example.com/mcp")

    const globalSkill = await tryCapabilityCommand({
      wiring,
      content: "/能力 安装 skill SKILL.md --global",
      userId: "u1",
      conversationId: "c1",
      projectId: "DemoPilot",
    })
    expect(globalSkill?.reply).toContain("全局能力只能由 Owner 通过控制台安装")

    const globalMcp = await tryCapabilityCommand({
      wiring,
      content: "/能力 安装 mcp ./mcp-echo.json --global",
      userId: "u1",
      conversationId: "c1",
      projectId: "DemoPilot",
    })
    expect(globalMcp?.reply).toContain("全局能力只能由 Owner 通过控制台安装")
  })

  it("manages capability policy via owner REST with validation and rollback", async () => {
    const initial = await app.request("/v1/owner/capabilities/policy")
    expect(initial.status).toBe(200)
    const initialBody = (await initial.json()) as {
      policy: { install: { requireApproval: boolean; maxInstalled: number } }
    }
    expect(initialBody.policy.install.requireApproval).toBe(true)

    const invalid = await app.request("/v1/owner/capabilities/policy", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: { enabledKinds: ["bogus"] } }),
    })
    expect(invalid.status).toBe(400)
    const invalidBody = (await invalid.json()) as { ok: boolean; reason: string }
    expect(invalidBody.ok).toBe(false)
    expect(invalidBody.reason).toContain("enabledKinds")

    const first = await app.request("/v1/owner/capabilities/policy", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: { version: 1, install: { maxInstalled: 7 } } }),
    })
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as {
      ok: boolean
      policy: { install: { maxInstalled: number } }
    }
    expect(firstBody.ok).toBe(true)
    expect(firstBody.policy.install.maxInstalled).toBe(7)

    const second = await app.request("/v1/owner/capabilities/policy", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: { version: 1, install: { maxInstalled: 9 } } }),
    })
    expect(second.status).toBe(200)
    expect(
      ((await second.json()) as { policy: { install: { maxInstalled: number } } }).policy.install
        .maxInstalled,
    ).toBe(9)

    const rolled = await app.request("/v1/owner/capabilities/policy/rollback", {
      method: "POST",
    })
    expect(rolled.status).toBe(200)
    const rolledBody = (await rolled.json()) as {
      ok: boolean
      policy: { install: { maxInstalled: number } }
    }
    expect(rolledBody.ok).toBe(true)
    expect(rolledBody.policy.install.maxInstalled).toBe(7)
  })

  it("serves console scripts and validates registry and MCP reconnect routes", async () => {
    const script = await app.request("/v1/owner/capabilities/console.js")
    expect(script.status).toBe(200)
    expect(script.headers.get("content-type")).toContain("text/javascript")
    expect(script.headers.get("content-security-policy")).toContain("default-src 'self'")
    expect((await script.text()).length).toBeGreaterThan(0)

    const missingUrl = await app.request("/v1/owner/capabilities/registry")
    expect(missingUrl.status).toBe(400)
    const insecureUrl = await app.request(
      "/v1/owner/capabilities/registry?url=http://registry.example.com/index.json",
    )
    expect(insecureUrl.status).toBe(400)
    const unlistedHost = await app.request(
      "/v1/owner/capabilities/registry?url=https://registry.example.com/index.json",
    )
    expect(unlistedHost.status).toBe(400)
    expect(((await unlistedHost.json()) as { reason: string }).reason).toContain("未授权")

    const install = await app.request("/v1/owner/capabilities/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "install",
        kind: "mcp",
        content: JSON.stringify(MCP_MANIFEST),
        projectId: "DemoPilot",
      }),
    })
    expect(install.status).toBe(200)
    const installBody = (await install.json()) as { requestId: string }
    const approve = await app.request(
      `/v1/owner/capabilities/requests/${installBody.requestId}/approve`,
      { method: "POST" },
    )
    expect(approve.status).toBe(200)

    const reconnected = await app.request("/v1/owner/capabilities/mcp/echo/reconnect", {
      method: "POST",
    })
    expect(reconnected.status).toBe(200)
    const reconnectBody = (await reconnected.json()) as {
      ok: boolean
      status: { serverId: string; connected: boolean }[]
    }
    expect(reconnectBody.ok).toBe(true)
    expect(reconnectBody.status).toContainEqual(
      expect.objectContaining({ serverId: "echo", connected: true }),
    )

    const unknown = await app.request("/v1/owner/capabilities/mcp/missing/reconnect", {
      method: "POST",
    })
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { ok: boolean }).ok).toBe(false)
  })
})

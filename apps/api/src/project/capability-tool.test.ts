import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createCapabilityStore } from "@butler/persistence/capability-store.js"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { createCapabilityManager } from "@butler/runtime/capabilities/index.js"
import type { ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"
import { createCapabilityManageTool } from "./capability-tool.js"

const SKILL = `---\nname: demo\ndescription: demo skill\n---\n\n# demo\n\n执行步骤。`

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
    tools: [{ name: "echo" }],
  },
}

describe("capability_manage tool", () => {
  let db: TestDb
  let root: string
  let projectRoot: string
  let manager: ReturnType<typeof createCapabilityManager>
  let tool: ReturnType<typeof createCapabilityManageTool>
  const input: ButlerTurnInput = {
    conversationId: "c1",
    userId: "u1",
    projectId: "DemoPilot",
    content: "",
  }
  const owner = { kind: "owner" as const, subject: "owner" }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "cap-tool-"))
    projectRoot = join(root, "DemoPilot")
    mkdirSync(projectRoot, { recursive: true })
    db = await makeTestDb()
    manager = createCapabilityManager({
      store: createCapabilityStore(db.db),
      projects: { DemoPilot: projectRoot },
      env: {},
      cwd: root,
      mcpRuntime: {
        install: async () => undefined,
        remove: async () => undefined,
      },
      validateMcp: () => null,
    })
    await manager.reload()
    tool = createCapabilityManageTool(manager)
  })

  afterEach(async () => {
    await manager.dispose()
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("lists installed capabilities and pending request count", async () => {
    expect(await tool.execute({ action: "list" }, input)).toBe("当前没有已安装能力。")
    writeFileSync(join(projectRoot, "SKILL.md"), SKILL)
    const requested = await tool.execute(
      { action: "install", kind: "skill", path: "SKILL.md" },
      input,
    )
    expect(requested).toContain("已创建安装请求")
    const listed = await tool.execute({ action: "list" }, input)
    expect(listed).toContain("当前没有已安装能力。")
    expect(listed).toContain("待确认请求：1")
  })

  it("creates pending install requests for skill and mcp without installing", async () => {
    writeFileSync(join(projectRoot, "SKILL.md"), SKILL)
    writeFileSync(join(projectRoot, "mcp-echo.json"), JSON.stringify(MCP_MANIFEST))

    const skill = await tool.execute({ action: "install", kind: "skill", path: "SKILL.md" }, input)
    expect(skill).toContain("/确认能力")
    expect(manager.get("skill:demo")).toBeNull()

    const mcp = await tool.execute({ action: "install", kind: "mcp", path: "mcp-echo.json" }, input)
    expect(mcp).toContain("/确认能力")
    expect(manager.get("mcp:echo")).toBeNull()

    const requests = await manager.listRequests()
    expect(requests.map((request) => request.capabilityId).sort()).toEqual([
      "mcp:echo",
      "skill:demo",
    ])
  })

  it("rejects invalid action, missing kind/path, global and unbound project installs", async () => {
    expect(await tool.execute({ action: "drop" }, input)).toContain("action 必须是")
    expect(await tool.execute({ action: "install", path: "SKILL.md" }, input)).toContain(
      "install 需要 kind",
    )
    expect(await tool.execute({ action: "install", kind: "skill" }, input)).toContain(
      "install 需要 path",
    )
    expect(
      await tool.execute(
        { action: "install", kind: "skill", path: "SKILL.md", global: true },
        input,
      ),
    ).toContain("全局能力只能由 Owner 通过控制台安装")
    const unbound = await tool.execute(
      { action: "install", kind: "skill", path: "SKILL.md" },
      { conversationId: "c1", userId: "u1", content: "" },
    )
    expect(unbound).toContain("未绑定项目")
    expect(await tool.execute({ action: "disable", name: "missing" }, input)).toContain(
      "未找到能力",
    )
    expect(await tool.execute({ action: "disable" }, input)).toContain("需要 name")
  })

  it("creates enable, disable and uninstall requests by capability name or id", async () => {
    writeFileSync(join(projectRoot, "SKILL.md"), SKILL)
    const install = await manager.requestInstall(
      {
        kind: "skill",
        target: { type: "path", path: "SKILL.md" },
        scope: { kind: "project", projectId: "DemoPilot" },
      },
      { kind: "owner", subject: "owner" },
    )
    if (!install.ok) throw new Error(install.reason)
    const approved = await manager.approve(install.requestId, owner)
    if (!approved.ok) throw new Error(approved.reason)
    expect(manager.get("skill:demo")?.status).toBe("enabled")

    const disableReq = await tool.execute({ action: "disable", name: "skill:demo" }, input)
    expect(disableReq).toContain("/确认能力")
    const disableId = /请求 (\S+)，/.exec(disableReq)?.[1]
    expect(disableId).toBeTruthy()
    await manager.approve(disableId ?? "", owner)
    expect(manager.get("skill:demo")?.status).toBe("disabled")

    const enableReq = await tool.execute({ action: "enable", name: "demo" }, input)
    expect(enableReq).toContain("/确认能力")
    const enableId = /请求 (\S+)，/.exec(enableReq)?.[1]
    await manager.approve(enableId ?? "", owner)
    expect(manager.get("skill:demo")?.status).toBe("enabled")

    const uninstallReq = await tool.execute({ action: "uninstall", name: "skill:demo" }, input)
    expect(uninstallReq).toContain("/确认能力")
    const uninstallId = /请求 (\S+)，/.exec(uninstallReq)?.[1]
    await manager.approve(uninstallId ?? "", owner)
    expect(manager.get("skill:demo")?.status).toBe("uninstalled")
  })

  it("creates an MCP install request from inline connection params", async () => {
    const result = await tool.execute(
      {
        action: "install",
        kind: "mcp",
        serverId: "remote",
        url: "https://remote.example.com/mcp",
        headers: { Authorization: "Bearer ${REMOTE_TOKEN}" },
        exposure: "task",
      },
      input,
    )
    expect(result).toContain("/确认能力")
    expect(manager.get("mcp:remote")).toBeNull()
    const requests = await manager.listRequests()
    const request = requests.find((entry) => entry.capabilityId === "mcp:remote")
    expect(request).toBeDefined()
    const approved = await manager.approve(request?.requestId ?? "", owner)
    expect(approved.ok).toBe(true)
    const record = manager.get("mcp:remote")
    expect(record?.status).toBe("enabled")
    expect(record?.manifest.mcp).toMatchObject({
      serverId: "remote",
      transport: "http",
      url: "https://remote.example.com/mcp",
      headers: { Authorization: "Bearer ${REMOTE_TOKEN}" },
    })
    expect(record?.exposure).toBe("task")

    const plaintext = await tool.execute(
      {
        action: "install",
        kind: "mcp",
        serverId: "bad",
        url: "https://bad.example.com/mcp",
        headers: { Authorization: "Bearer plain" },
      },
      input,
    )
    expect(plaintext).toContain("env reference")
    const missing = await tool.execute({ action: "install", kind: "mcp" }, input)
    expect(missing).toContain("需要 path")
  })
})

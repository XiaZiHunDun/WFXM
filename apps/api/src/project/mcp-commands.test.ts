import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createCapabilityStore } from "@butler/persistence/capability-store.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createCapabilityManager } from "@butler/runtime/capabilities/index.js"
import type { McpConnectionConfig } from "../mcp/config.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import { createMcpSupervisor } from "../mcp/supervisor.js"
import { makeWiring, type Wiring } from "../bootstrap/wiring.js"
import { tryCapabilityCommand } from "./capability-commands.js"
import { tryMcpCommand } from "./mcp-commands.js"

const EMPTY_MCP: McpToolBundle = {
  runtimeTools: [],
  llmTools: [],
  mode: "off",
  discovered: [],
  servers: [],
  serverIdByCapability: {},
}

function fakeBundle(serverId: string): McpToolBundle {
  return {
    runtimeTools: [{ name: `mcp_${serverId}_echo` } as never],
    llmTools: [],
    mode: "http",
    discovered: [{ name: "echo" }],
    servers: [{ serverId, mode: "http", discovered: [{ name: "echo" }] }],
    serverIdByCapability: { [`mcp_${serverId}_echo`]: serverId },
    close: async () => undefined,
  }
}

describe("/mcp commands", () => {
  let db: TestDb
  let root: string
  let projectRoot: string
  let wiring: Wiring
  let bootstrap: ReturnType<typeof vi.fn>
  let connections: McpConnectionConfig[]

  const args = () => ({
    wiring,
    userId: "u1",
    conversationId: "c1",
    projectId: "DemoPilot",
  })
  const run = (content: string, withProject = true) =>
    tryMcpCommand({
      wiring,
      content,
      userId: "u1",
      conversationId: "c1",
      ...(withProject ? { projectId: "DemoPilot" } : {}),
    })
  const approve = async (content: string) => tryCapabilityCommand({ ...args(), content })

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "mcp-cmd-"))
    projectRoot = join(root, "DemoPilot")
    mkdirSync(projectRoot, { recursive: true })
    db = await makeTestDb()
    connections = []
    bootstrap = vi.fn(async (serverId: string, _env: NodeJS.ProcessEnv, options: unknown) => {
      const connection = (options as { connection?: McpConnectionConfig }).connection
      if (connection !== undefined) connections.push(connection)
      return fakeBundle(serverId)
    })
    const env: NodeJS.ProcessEnv = {
      MCP_DEMO_TOKEN: "tok-123",
      MCP_CHILD_KEY: "child-value",
      BUTLER_V5_MCP_ALLOW_STDIO: "1",
    }
    const runtimeStore = createRuntimeStore(db.db)
    const supervisor = createMcpSupervisor({
      env,
      base: EMPTY_MCP,
      runtimeStore,
      workspaceRoot: root,
      projects: { DemoPilot: projectRoot },
      bootstrap: bootstrap as never,
    })
    const capabilities = createCapabilityManager({
      store: createCapabilityStore(db.db),
      projects: { DemoPilot: projectRoot },
      env,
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
      bridge: new EventBridge({ db: db.db, workerId: "mcp-test" }),
      workerId: "mcp-test",
      runtimeStore,
      runEngine: new RunEngine(runtimeStore),
      db: db.db,
      backfillConversation: async () => undefined,
      capabilities,
      mcpSupervisor: supervisor,
      mcpBundle: () => supervisor.current(),
      mcpFor: (projectId) => supervisor.bundleFor(projectId),
    })
  })

  afterEach(async () => {
    await wiring.mcpSupervisor?.close()
    await wiring.capabilities.dispose()
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it("adds an HTTP MCP server with env-referenced headers and enables after approval", async () => {
    const requested = await run(
      '/mcp 添加 echo https://echo.example.com/mcp --header "Authorization=Bearer ${MCP_DEMO_TOKEN}" --token-env MCP_DEMO_TOKEN --exposure task',
    )
    expect(requested?.reply).toContain("已创建请求")
    expect(requested?.reply).toContain("/确认能力")
    expect(requested?.traces).toEqual(["mcp:add:requested"])
    const requestId = /请求 (\S+?)；/.exec(requested?.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()
    expect(wiring.capabilities.get("mcp:echo")).toBeNull()
    expect(connections).toHaveLength(0)

    const approved = await approve(`/确认能力 ${requestId}`)
    expect(approved?.reply).toContain("mcp:echo")
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("enabled")
    expect(wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_echo_echo")
    expect(connections[0]).toMatchObject({
      kind: "http",
      url: "https://echo.example.com/mcp",
      headers: { Authorization: "Bearer tok-123" },
      token: "tok-123",
    })

    const detail = await run("/mcp 详情 echo")
    expect(detail?.reply).toContain("headers：Authorization")
    expect(detail?.reply).toContain("token 环境变量：MCP_DEMO_TOKEN")
    expect(detail?.reply).toContain("MCP：已连接")

    const listed = await run("/mcp 列表")
    expect(listed?.reply).toContain("echo｜DemoPilot｜已连接｜工具 1 个")
  })

  it("adds a stdio MCP server with env refs and cwd inside the project", async () => {
    const requested = await run(
      "/mcp 添加 local --env API_KEY=${MCP_CHILD_KEY} --cwd sub/dir --exposure both -- node server.js --port 9",
    )
    expect(requested?.reply).toContain("已创建请求")
    const requestId = /请求 (\S+?)；/.exec(requested?.reply ?? "")?.[1]
    const approved = await approve(`/确认能力 ${requestId}`)
    expect(approved?.reply).toContain("mcp:local")
    expect(connections[0]).toMatchObject({
      kind: "stdio",
      command: "node",
      args: ["server.js", "--port", "9"],
      env: { API_KEY: "child-value" },
      cwd: join(projectRoot, "sub/dir"),
    })

    const detail = await run("/mcp 详情 local")
    expect(detail?.reply).toContain("传输：stdio")
    expect(detail?.reply).toContain("工作目录：sub/dir")
    expect(detail?.reply).toContain("env：API_KEY")
  })

  it("imports a Claude/Cursor-style mcp.json with approval and skips disabled/invalid entries", async () => {
    writeFileSync(
      join(projectRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: {
            url: "https://remote.example.com/mcp",
            headers: { "X-Api-Key": "${MCP_DEMO_TOKEN}" },
          },
          off: { url: "https://off.example.com/mcp", disabled: true },
          bad: { command: "node", env: { KEY: "plaintext" } },
        },
      }),
    )
    const imported = await run("/mcp 导入 .mcp.json")
    expect(imported?.reply).toContain("remote：已创建请求")
    expect(imported?.reply).toContain("off：已跳过（disabled）")
    expect(imported?.reply).toContain("无效条目：bad")
    expect(imported?.traces).toEqual(["mcp:import"])
    const requestId = /remote：已创建请求 (\S+)/.exec(imported?.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()
    expect(wiring.capabilities.get("mcp:remote")).toBeNull()

    const approved = await approve(`/确认能力 ${requestId}`)
    expect(approved?.reply).toContain("mcp:remote")
    expect(connections[0]).toMatchObject({
      kind: "http",
      headers: { "X-Api-Key": "tok-123" },
    })
  })

  it("rejects imports outside the workspace or of malformed JSON", async () => {
    const outside = await run("/mcp 导入 ../escape.json")
    expect(outside?.reply).toContain("导入失败")
    const absolute = await run("/mcp 导入 /etc/passwd")
    expect(absolute?.reply).toContain("导入失败")
    writeFileSync(join(projectRoot, "bad.json"), "{not json")
    const malformed = await run("/mcp 导入 bad.json")
    expect(malformed?.reply).toContain("JSON 解析失败")
    const missing = await run("/mcp 导入 missing.json")
    expect(missing?.reply).toContain("读取文件失败")
    writeFileSync(
      join(projectRoot, "only-disabled.json"),
      JSON.stringify({ mcpServers: { off: { url: "https://x.example.com/mcp", disabled: true } } }),
    )
    const allSkipped = await run("/mcp 导入 only-disabled.json")
    expect(allSkipped?.reply).toContain("均为 disabled")
  })

  it("reconnects, disables, enables and uninstalls an installed MCP server", async () => {
    const requested = await run(
      "/mcp 添加 echo https://echo.example.com/mcp --token-env MCP_DEMO_TOKEN",
    )
    const requestId = /请求 (\S+?)；/.exec(requested?.reply ?? "")?.[1]
    await approve(`/确认能力 ${requestId}`)

    const reconnected = await run("/mcp 重连 echo")
    expect(reconnected?.reply).toContain("已重连 echo（工具 1 个）")
    expect(reconnected?.traces).toEqual(["mcp:reconnect"])

    const missing = await run("/mcp 重连 ghost")
    expect(missing?.reply).toContain("重连失败")
    expect(missing?.traces).toEqual(["mcp:reconnect:error"])

    const disableReq = await run("/mcp 停用 echo")
    expect(disableReq?.reply).toContain("已创建请求")
    const disableId = /请求 (\S+?)；/.exec(disableReq?.reply ?? "")?.[1]
    await approve(`/确认能力 ${disableId}`)
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("disabled")
    expect(wiring.mcp.runtimeTools).toHaveLength(0)

    const enableReq = await run("/mcp 启用 echo")
    const enableId = /请求 (\S+?)；/.exec(enableReq?.reply ?? "")?.[1]
    await approve(`/确认能力 ${enableId}`)
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("enabled")
    expect(wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_echo_echo")

    const removeReq = await run("/mcp 删除 echo")
    expect(removeReq?.reply).toContain("已创建请求")
    const removeId = /请求 (\S+?)；/.exec(removeReq?.reply ?? "")?.[1]
    await approve(`/确认能力 ${removeId}`)
    expect(wiring.capabilities.get("mcp:echo")?.status).toBe("uninstalled")
    expect(wiring.mcp.runtimeTools).toHaveLength(0)
  })

  it("reports usage and policy errors without creating requests", async () => {
    const listed = await run("/mcp")
    expect(listed?.reply).toContain("MCP server")
    expect(listed?.traces).toEqual(["mcp:list"])
    const help = await run("/mcp 未知")
    expect(help?.reply).toContain("MCP 命令")
    expect(help?.traces).toEqual(["mcp:help"])

    expect((await run("/mcp 添加"))?.reply).toContain("用法错误")
    expect((await run("/mcp 添加 echo not-a-url"))?.reply).toContain("URL 必须是 http(s)")
    expect((await run("/mcp 添加 echo https://x.example.com/mcp --global"))?.reply).toContain(
      "全局能力只能由 Owner 通过控制台安装",
    )
    expect(
      (await run('/mcp 添加 echo https://x.example.com/mcp --header "Authorization=plain"'))?.reply,
    ).toContain("env reference")
    expect((await run("/mcp 添加 echo https://x.example.com/mcp --bad"))?.reply).toContain(
      "未知参数 --bad",
    )
    expect((await run('/mcp 添加 echo "https://x.example.com/mcp'))?.reply).toContain("引号未闭合")
    expect(
      (await run("/mcp 添加 echo https://x.example.com/mcp --env API_KEY=${MCP_CHILD_KEY}"))?.reply,
    ).toContain("仅用于 stdio")
    expect(
      (await run('/mcp 添加 echo https://x.example.com/mcp --header "noequals"'))?.reply,
    ).toContain("--header 需要 Name=Value")
    expect((await run("/mcp 添加 local -- node", false))?.reply).toContain("未绑定项目")
    expect((await run("/mcp 添加 local --", true))?.reply).toContain("用法错误")
    expect((await run("/mcp 导入"))?.reply).toContain("用法")
    expect((await run("/mcp 详情 ghost"))?.reply).toContain("未找到")
    expect((await run("/mcp 停用 ghost"))?.reply).toContain("未找到")
    expect((await run("/mcp 启用"))?.reply).toContain("用法")
    expect((await run("/mcp 重连"))?.reply).toContain("用法")
    expect(await run("今天天气怎么样")).toBeNull()
    expect(await wiring.capabilities.listRequests()).toHaveLength(0)
  })

  it("surfaces missing env references at approval time instead of throwing", async () => {
    const requested = await run(
      '/mcp 添加 needs-env https://needs-env.example.com/mcp --header "Authorization=Bearer ${MCP_NOT_SET}"',
    )
    expect(requested?.reply).toContain("已创建请求")
    const requestId = /请求 (\S+?)；/.exec(requested?.reply ?? "")?.[1]
    const approved = await approve(`/确认能力 ${requestId}`)
    expect(approved?.reply).toContain("确认失败")
    expect(approved?.reply).toContain("环境变量 MCP_NOT_SET 未设置")
    expect(wiring.capabilities.get("mcp:needs-env")).toBeNull()
  })

  it("supports colon syntax for --header/--env and rejects invalid exposure", async () => {
    const colon = await run(
      '/mcp 添加 echo https://echo.example.com/mcp --header "Authorization: Bearer ${MCP_DEMO_TOKEN}"',
    )
    expect(colon?.reply).toContain("已创建请求")
    const badExposure = await run(
      "/mcp 添加 other https://other.example.com/mcp --exposure everywhere",
    )
    expect(badExposure?.reply).toContain("--exposure 必须是 butler|task|both")
  })
})

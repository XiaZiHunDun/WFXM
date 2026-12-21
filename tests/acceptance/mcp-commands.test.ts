/**
 * 验收：真实入站路径下的 `/mcp` 通用配置命令。
 *
 * 走 `/v1/wechat/inbound` → ButlerRuntime preTurn → CapabilityManager →
 * `/确认能力` → McpSupervisor（fake bootstrap，不连网），验证添加/导入/列表/
 * 详情/停用与拒绝路径。
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeAcceptanceApp, sendWechatMessage, type AcceptanceApp } from "./harness.js"

describe("acceptance/mcp-commands（真实入站 /mcp 命令）", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    app = await makeAcceptanceApp({
      mcpDynamic: true,
      overrides: { MCP_ACCEPT_TOKEN: "accept-token" },
    })
  })

  afterAll(async () => {
    await app.close()
  })

  it("lists no dynamic servers initially and validates usage", async () => {
    const listed = await sendWechatMessage(app, { content: "/mcp" })
    expect(listed.status).toBe(201)
    expect(listed.reply).toContain("当前没有通过能力中心安装的 MCP server")

    const missingId = await sendWechatMessage(app, { content: "/mcp 添加" })
    expect(missingId.reply).toContain("用法错误")

    const global = await sendWechatMessage(app, {
      content: "/mcp 添加 echo https://echo.example.com/mcp --global",
    })
    expect(global.reply).toContain("全局能力只能由 Owner 通过控制台安装")

    const escape = await sendWechatMessage(app, { content: "/mcp 导入 ../escape.json" })
    expect(escape.reply).toContain("导入失败")
  })

  it("adds an HTTP MCP server via /mcp 添加 and activates after /确认能力", async () => {
    const requested = await sendWechatMessage(app, {
      content:
        '/mcp 添加 echo https://echo.example.com/mcp --header "Authorization=Bearer ${MCP_ACCEPT_TOKEN}" --exposure task',
    })
    expect(requested.status).toBe(201)
    expect(requested.reply).toContain("已创建请求")
    const requestId = /请求 (\S+?)；/.exec(requested.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()
    expect(app.wiring.capabilities.get("mcp:echo")).toBeNull()

    const approved = await sendWechatMessage(app, { content: `/确认能力 ${requestId}` })
    expect(approved.status).toBe(201)
    expect(approved.reply).toContain("mcp:echo")
    expect(app.wiring.capabilities.get("mcp:echo")?.status).toBe("enabled")
    expect(app.wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_echo_echo")

    const listed = await sendWechatMessage(app, { content: "/mcp 列表" })
    expect(listed.reply).toContain("echo｜wechat｜已连接｜工具 1 个")

    const detail = await sendWechatMessage(app, { content: "/mcp 详情 echo" })
    expect(detail.reply).toContain("headers：Authorization")
    expect(detail.reply).toContain("MCP：已连接")

    const disableReq = await sendWechatMessage(app, { content: "/mcp 停用 echo" })
    expect(disableReq.reply).toContain("已创建请求")
    const disableId = /请求 (\S+?)；/.exec(disableReq.reply ?? "")?.[1]
    const disabled = await sendWechatMessage(app, { content: `/确认能力 ${disableId}` })
    expect(disabled.status).toBe(201)
    expect(app.wiring.capabilities.get("mcp:echo")?.status).toBe("disabled")
    expect(app.wiring.mcp.runtimeTools).toHaveLength(0)
  })

  it("imports a .mcp.json file from the workspace via real inbound", async () => {
    writeFileSync(
      join(app.workspaceRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          demo: {
            url: "https://demo.example.com/mcp",
            headers: { "X-Token": "${MCP_ACCEPT_TOKEN}" },
          },
          off: { url: "https://off.example.com/mcp", disabled: true },
        },
      }),
    )
    const imported = await sendWechatMessage(app, { content: "/mcp 导入 .mcp.json" })
    expect(imported.status).toBe(201)
    expect(imported.reply).toContain("demo：已创建请求")
    expect(imported.reply).toContain("off：已跳过（disabled）")
    const requestId = /demo：已创建请求 (\S+)/.exec(imported.reply ?? "")?.[1]
    expect(requestId).toBeTruthy()

    const approved = await sendWechatMessage(app, { content: `/确认能力 ${requestId}` })
    expect(approved.reply).toContain("mcp:demo")
    expect(app.wiring.capabilities.get("mcp:demo")?.status).toBe("enabled")
    expect(app.wiring.mcp.runtimeTools.map((tool) => tool.name)).toContain("mcp_demo_echo")
  })
})

import { describe, expect, it, vi } from "vitest"
import type { ToolDefinition, RunResult } from "@butler/runtime/tool-runtime.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import { createButlerExtraTools } from "./extra-tools.js"
import { makeMcpCapabilityTools } from "./mcp-capability-tools.js"
import type { Wiring } from "../bootstrap/wiring.js"
import type { ButlerTurnInput } from "@butler/runtime/butler/butler-runtime.js"

type FakeInvoke = (args: Record<string, unknown>) => Promise<RunResult>

function makeBundle(options: {
  readonly mounted?: boolean
  readonly tools?: Readonly<Record<string, FakeInvoke>>
}): McpToolBundle {
  const mounted = options.mounted ?? true
  const runtimeTools: ToolDefinition[] = Object.entries(options.tools ?? {}).map(
    ([name, invoke]) => ({
      name: name as ToolDefinition["name"],
      risk: "low",
      run: (args: Record<string, unknown>) => invoke(args),
    }),
  )
  return {
    runtimeTools,
    llmTools: [],
    mode: mounted ? "stdio" : "off",
    discovered: [],
    servers: mounted
      ? [
          {
            serverId: "github",
            mode: "stdio",
            discovered: [],
          },
        ]
      : [],
    serverIdByCapability: Object.fromEntries(
      runtimeTools.map((tool) => [tool.name as string, "github"]),
    ),
  }
}

const GITHUB_TOOLS = [
  "mcp_github_list_issues",
  "mcp_github_search_issues",
  "mcp_github_list_pull_requests",
  "mcp_github_get_pull_request",
  "mcp_github_get_pull_request_status",
] as const

function allowlisted(extra: readonly string[] = []): ReadonlySet<string> {
  return new Set([...GITHUB_TOOLS, ...extra])
}

describe("MCP 能力桥（Git 平台只读）", () => {
  it("server 未挂载时不注册工具", () => {
    const tools = makeMcpCapabilityTools({
      bundle: makeBundle({ mounted: false }),
      readOnly: allowlisted(),
    })
    expect(tools).toEqual([])
  })

  it("已挂载且放行时把稳定工具映射到实际 MCP 工具", async () => {
    const calls: { readonly tool: string; readonly args: Record<string, unknown> }[] = []
    const rec =
      (tool: string): FakeInvoke =>
      async (args) => {
        calls.push({ tool, args })
        return { ok: true, output: `${tool}-ok` }
      }
    const bundle = makeBundle({
      tools: {
        mcp_github_list_issues: rec("list_issues"),
        mcp_github_search_issues: rec("search_issues"),
        mcp_github_list_pull_requests: rec("list_pull_requests"),
        mcp_github_get_pull_request: rec("get_pull_request"),
        mcp_github_get_pull_request_status: rec("get_pull_request_status"),
      },
    })
    const tools = makeMcpCapabilityTools({ bundle, readOnly: allowlisted() })
    const byName = new Map(tools.map((tool) => [tool.spec.name, tool] as const))

    const issues = byName.get("git_list_issues")
    expect(issues).toBeDefined()
    await expect(
      issues?.execute({ owner: "acme", repo: "app", state: "open", limit: 10 }, {} as never),
    ).resolves.toBe("list_issues-ok")
    expect(calls[0]).toEqual({
      tool: "list_issues",
      args: { owner: "acme", repo: "app", state: "open", perPage: 10 },
    })

    await expect(issues?.execute({ query: "bug", limit: 5 }, {} as never)).resolves.toBe(
      "search_issues-ok",
    )
    expect(calls[1]).toEqual({ tool: "search_issues", args: { query: "bug", perPage: 5 } })

    const prs = byName.get("git_list_pull_requests")
    await expect(
      prs?.execute({ owner: "acme", repo: "app", number: 7 }, {} as never),
    ).resolves.toBe("get_pull_request-ok")
    expect(calls[2]).toEqual({
      tool: "get_pull_request",
      args: { owner: "acme", repo: "app", pull_number: 7 },
    })

    const ci = byName.get("git_ci_status")
    await expect(ci?.execute({ owner: "acme", repo: "app", number: 7 }, {} as never)).resolves.toBe(
      "get_pull_request_status-ok",
    )
    expect(calls[3]).toEqual({
      tool: "get_pull_request_status",
      args: { owner: "acme", repo: "app", pull_number: 7 },
    })
  })

  it("已挂载但未进只读白名单或被渠道清单拦截时返回暂不可用", async () => {
    const invoke = vi.fn(async (): Promise<RunResult> => ({ ok: true, output: "should-not-run" }))
    const bundle = makeBundle({ tools: { mcp_github_list_issues: invoke } })

    const noAllowlist = makeMcpCapabilityTools({ bundle, readOnly: new Set() })
    const issueTool = noAllowlist.find((tool) => tool.spec.name === "git_list_issues")
    expect(issueTool).toBeDefined()
    await expect(
      issueTool?.execute({ owner: "acme", repo: "app" }, {} as never),
    ).resolves.toContain("[暂不可用]")

    const blockedByChannel = makeMcpCapabilityTools({
      bundle,
      readOnly: allowlisted(),
      allowed: ["read_file"],
    })
    const blockedTool = blockedByChannel.find((tool) => tool.spec.name === "git_list_issues")
    await expect(
      blockedTool?.execute({ owner: "acme", repo: "app" }, {} as never),
    ).resolves.toContain("[暂不可用]")
    expect(invoke).not.toHaveBeenCalled()
  })

  it("MCP 调用失败或缺少参数时给出可读结果", async () => {
    const failing = makeBundle({
      tools: {
        mcp_github_list_issues: async () => ({ ok: false, reason: "upstream 500" }),
      },
    })
    const tools = makeMcpCapabilityTools({ bundle: failing, readOnly: allowlisted() })
    const issueTool = tools.find((tool) => tool.spec.name === "git_list_issues")
    await expect(
      issueTool?.execute({ owner: "acme", repo: "app" }, {} as never),
    ).resolves.toContain("[暂不可用]")
    await expect(issueTool?.execute({}, {} as never)).resolves.toContain("[error]")
  })

  it("通过 extra-tools 注入到管家工具面", () => {
    const bundle = makeBundle({
      tools: {
        mcp_github_list_issues: async () => ({ ok: true, output: "issue" }),
      },
    })
    const wiring = {
      mcp: bundle,
      mcpFor: () => bundle,
    } as unknown as Wiring
    const extraTools = createButlerExtraTools({
      wiring,
      env: { BUTLER_V5_MCP_READONLY_TOOLS: "mcp_github_list_issues" },
      projects: {},
    })
    const input: ButlerTurnInput = {
      conversationId: "conv-1",
      userId: "u-owner",
      projectId: "wechat",
      content: "看下 issues",
    }
    const tools = extraTools(input)
    expect(tools.map((tool) => tool.spec.name)).toContain("git_list_issues")
  })
})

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
  readonly serverId?: string
}): McpToolBundle {
  const mounted = options.mounted ?? true
  const serverId = options.serverId ?? "github"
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
            serverId,
            mode: "stdio",
            discovered: [],
          },
        ]
      : [],
    serverIdByCapability: Object.fromEntries(
      runtimeTools.map((tool) => [tool.name as string, serverId]),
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

const OPEN_METEO_TOOLS = [
  "mcp_open_meteo_weather_forecast",
  "mcp_open_meteo_air_quality",
  "mcp_open_meteo_geocoding",
] as const

type RecordedCall = { readonly tool: string; readonly args: Record<string, unknown> }

function openMeteoBundle(calls: RecordedCall[]): McpToolBundle {
  return makeBundle({
    serverId: "open_meteo",
    tools: {
      mcp_open_meteo_geocoding: async (args) => {
        calls.push({ tool: "geocoding", args })
        return {
          ok: true,
          output: JSON.stringify({
            results: [{ name: "北京", latitude: 39.9, longitude: 116.4 }],
          }),
        }
      },
      mcp_open_meteo_weather_forecast: async (args) => {
        calls.push({ tool: "weather_forecast", args })
        return { ok: true, output: "forecast-ok" }
      },
      mcp_open_meteo_air_quality: async (args) => {
        calls.push({ tool: "air_quality", args })
        return { ok: true, output: "aqi-ok" }
      },
    },
  })
}

describe("MCP 能力桥（天气/AQI）", () => {
  it("地名解析后调用 forecast，并按参数控制天数与逐小时", async () => {
    const calls: RecordedCall[] = []
    const tools = makeMcpCapabilityTools({
      bundle: openMeteoBundle(calls),
      readOnly: new Set(OPEN_METEO_TOOLS),
    })
    const forecast = tools.find((tool) => tool.spec.name === "weather_forecast")
    expect(forecast).toBeDefined()
    await expect(
      forecast?.execute({ location: "北京", days: 5, includeHourly: true }, {} as never),
    ).resolves.toBe("forecast-ok")
    expect(calls[0]).toEqual({
      tool: "geocoding",
      args: { name: "北京", count: 1, language: "zh" },
    })
    expect(calls[1]?.tool).toBe("weather_forecast")
    expect(calls[1]?.args).toMatchObject({
      latitude: 39.9,
      longitude: 116.4,
      forecast_days: 5,
      timezone: "auto",
    })
    expect(Array.isArray(calls[1]?.args["current"])).toBe(true)
    expect(Array.isArray(calls[1]?.args["daily"])).toBe(true)
    expect(Array.isArray(calls[1]?.args["hourly"])).toBe(true)
  })

  it("提供经纬度时跳过 geocoding；缺地点或查无结果返回可读错误", async () => {
    const calls: RecordedCall[] = []
    const tools = makeMcpCapabilityTools({
      bundle: openMeteoBundle(calls),
      readOnly: new Set(OPEN_METEO_TOOLS),
    })
    const forecast = tools.find((tool) => tool.spec.name === "weather_forecast")
    await expect(
      forecast?.execute({ latitude: 31.2, longitude: 121.5, days: 2 }, {} as never),
    ).resolves.toBe("forecast-ok")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.tool).toBe("weather_forecast")
    expect(calls[0]?.args).toMatchObject({ latitude: 31.2, longitude: 121.5, forecast_days: 2 })
    expect(calls[0]?.args["hourly"]).toBeUndefined()

    await expect(forecast?.execute({}, {} as never)).resolves.toContain("[error]")

    const emptyGeo = makeBundle({
      serverId: "open_meteo",
      tools: {
        mcp_open_meteo_geocoding: async () => ({ ok: true, output: JSON.stringify({}) }),
        mcp_open_meteo_weather_forecast: async () => ({ ok: true, output: "unused" }),
        mcp_open_meteo_air_quality: async () => ({ ok: true, output: "unused" }),
      },
    })
    const emptyTools = makeMcpCapabilityTools({
      bundle: emptyGeo,
      readOnly: new Set(OPEN_METEO_TOOLS),
    })
    const emptyForecast = emptyTools.find((tool) => tool.spec.name === "weather_forecast")
    await expect(emptyForecast?.execute({ location: "不存在" }, {} as never)).resolves.toContain(
      "没有找到地点",
    )
  })

  it("空气质量走 air_quality 并传当前 AQI 字段", async () => {
    const calls: RecordedCall[] = []
    const tools = makeMcpCapabilityTools({
      bundle: openMeteoBundle(calls),
      readOnly: new Set(OPEN_METEO_TOOLS),
    })
    const air = tools.find((tool) => tool.spec.name === "weather_air_quality")
    expect(air).toBeDefined()
    await expect(air?.execute({ location: "北京" }, {} as never)).resolves.toBe("aqi-ok")
    expect(calls[0]?.tool).toBe("geocoding")
    expect(calls[1]?.tool).toBe("air_quality")
    expect(calls[1]?.args).toMatchObject({ latitude: 39.9, longitude: 116.4 })
    expect(calls[1]?.args["current"]).toContain("european_aqi")
  })

  it("已挂载但缺少 geocoding 授权时返回暂不可用", async () => {
    const calls: RecordedCall[] = []
    const tools = makeMcpCapabilityTools({
      bundle: openMeteoBundle(calls),
      readOnly: new Set(["mcp_open_meteo_weather_forecast"]),
    })
    const forecast = tools.find((tool) => tool.spec.name === "weather_forecast")
    await expect(forecast?.execute({ location: "北京" }, {} as never)).resolves.toContain(
      "[暂不可用]",
    )
    expect(calls).toHaveLength(0)
  })
})

const FIRECRAWL_TOOLS = ["mcp_firecrawl_firecrawl_search"] as const

function firecrawlBundle(
  calls: RecordedCall[],
  options?: { readonly fail?: boolean },
): McpToolBundle {
  return makeBundle({
    serverId: "firecrawl",
    tools: {
      mcp_firecrawl_firecrawl_search: async (args) => {
        calls.push({ tool: "firecrawl_search", args })
        if (options?.fail === true) return { ok: false, reason: "upstream 503" }
        return { ok: true, output: "search-ok" }
      },
    },
  })
}

describe("MCP 能力桥（网页检索）", () => {
  it("把 web_search 映射到 firecrawl_search，并限制返回条数", async () => {
    const calls: RecordedCall[] = []
    const tools = makeMcpCapabilityTools({
      bundle: firecrawlBundle(calls),
      readOnly: new Set(FIRECRAWL_TOOLS),
    })
    const search = tools.find((tool) => tool.spec.name === "web_search")
    expect(search).toBeDefined()
    await expect(search?.execute({ query: "空气净化器 参数对比" }, {} as never)).resolves.toBe(
      "search-ok",
    )
    expect(calls[0]).toEqual({
      tool: "firecrawl_search",
      args: { query: "空气净化器 参数对比", limit: 5 },
    })
    await expect(
      search?.execute({ query: "生日礼物 摄影", maxResults: 20 }, {} as never),
    ).resolves.toBe("search-ok")
    expect(calls[1]).toEqual({
      tool: "firecrawl_search",
      args: { query: "生日礼物 摄影", limit: 10 },
    })
    await expect(search?.execute({ query: "  " }, {} as never)).resolves.toContain("[error]")
    await expect(search?.execute({}, {} as never)).resolves.toContain("[error]")
  })

  it("server 未挂载不注册；未授权、渠道拦截或调用失败返回暂不可用", async () => {
    const calls: RecordedCall[] = []
    const unmounted = makeMcpCapabilityTools({
      bundle: makeBundle({ mounted: false, serverId: "firecrawl" }),
      readOnly: new Set(FIRECRAWL_TOOLS),
    })
    expect(unmounted.some((tool) => tool.spec.name === "web_search")).toBe(false)

    const bundle = firecrawlBundle(calls)
    const noAllowlist = makeMcpCapabilityTools({ bundle, readOnly: new Set() })
    const noAuth = noAllowlist.find((tool) => tool.spec.name === "web_search")
    await expect(noAuth?.execute({ query: "新闻" }, {} as never)).resolves.toContain("[暂不可用]")

    const blocked = makeMcpCapabilityTools({
      bundle,
      readOnly: new Set(FIRECRAWL_TOOLS),
      allowed: ["read_file"],
    })
    const blockedTool = blocked.find((tool) => tool.spec.name === "web_search")
    await expect(blockedTool?.execute({ query: "新闻" }, {} as never)).resolves.toContain(
      "[暂不可用]",
    )
    expect(calls).toHaveLength(0)

    const failingCalls: RecordedCall[] = []
    const failing = makeMcpCapabilityTools({
      bundle: firecrawlBundle(failingCalls, { fail: true }),
      readOnly: new Set(FIRECRAWL_TOOLS),
    })
    const failingTool = failing.find((tool) => tool.spec.name === "web_search")
    await expect(failingTool?.execute({ query: "新闻" }, {} as never)).resolves.toContain(
      "[暂不可用]",
    )
  })

  it("通过 extra-tools 注入到管家工具面", () => {
    const bundle = firecrawlBundle([])
    const wiring = {
      mcp: bundle,
      mcpFor: () => bundle,
    } as unknown as Wiring
    const extraTools = createButlerExtraTools({
      wiring,
      env: { BUTLER_V5_MCP_READONLY_TOOLS: "mcp_firecrawl_firecrawl_search" },
      projects: {},
    })
    const input: ButlerTurnInput = {
      conversationId: "conv-1",
      userId: "u-owner",
      projectId: "wechat",
      content: "帮我查一下最新款空气净化器参数",
    }
    const tools = extraTools(input)
    expect(tools.map((tool) => tool.spec.name)).toContain("web_search")
  })
})

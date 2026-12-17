/**
 * P20 P1：MCP 外部能力桥。
 *
 * 对外暴露稳定的管家工具名（如 `weather_forecast` / `git_list_issues`），内部映射到
 * 已挂载的 MCP server 工具。这里不持有第三方 key，也不直接访问网络；凭证与连接由
 * MCP manifest / bootstrap 负责。工具只在「只读白名单 + 微信允许清单」同时
 * 放行时执行，否则返回 `[暂不可用]` 信封。
 */
import type { LLMTool } from "@butler/adapters"
import type { ButlerExtraTool } from "@butler/runtime/butler/butler-runtime.js"
import { formatCapabilityUnavailable } from "@butler/runtime/butler/capability-gap.js"
import type { ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import type { ToolDefinition } from "@butler/runtime/tool-runtime.js"
import type { McpToolBundle } from "../mcp/bootstrap.js"

export const MCP_CAPABILITY_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "weather_forecast",
    description:
      "查询指定地点的当前天气与未来天气预报。用户问「明天会不会下雨」「未来三天天气」「要带伞吗」「穿什么」时使用。location 传城市名；需要判断具体时段（如明早）是否下雨时设 includeHourly=true。只读。",
    parameters: {
      type: "object",
      properties: {
        location: { type: "string", description: "城市或地点名称，如「北京」「上海」。" },
        latitude: {
          type: "number",
          description: "可选纬度；与 longitude 一起提供时跳过地名解析。",
        },
        longitude: { type: "number", description: "可选经度。" },
        days: { type: "number", description: "预报天数 1-16，默认 3。" },
        includeHourly: {
          type: "boolean",
          description: "是否返回逐小时数据；判断具体时段天气时设为 true。",
        },
      },
    },
  },
  {
    name: "weather_air_quality",
    description:
      "查询指定地点的当前空气质量与 AQI（含 PM2.5、PM10、臭氧、UV）。用户问「空气质量怎么样」「适合开窗吗」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        location: { type: "string", description: "城市或地点名称，如「北京」「上海」。" },
        latitude: {
          type: "number",
          description: "可选纬度；与 longitude 一起提供时跳过地名解析。",
        },
        longitude: { type: "number", description: "可选经度。" },
      },
    },
  },
  {
    name: "git_list_issues",
    description:
      "读取 Git 平台的 Issue 列表或按关键词检索 Issue。用户问「有哪些 issue」「查一下某个 issue」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string", description: "仓库 owner / 组织名。" },
        repo: { type: "string", description: "仓库名。" },
        query: { type: "string", description: "检索关键词；提供时走搜索。" },
        state: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "Issue 状态，可选。",
        },
        limit: { type: "number", description: "最多返回条数，默认由服务端决定。" },
      },
    },
  },
  {
    name: "git_list_pull_requests",
    description:
      "列出仓库的 Pull Request，或按编号查看单个 PR 详情。用户问「有哪些 PR」「这个 PR 改了什么」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string", description: "仓库 owner / 组织名。" },
        repo: { type: "string", description: "仓库名。" },
        number: { type: "number", description: "PR 编号；提供时查看单个 PR。" },
        state: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "PR 状态，可选。",
        },
        limit: { type: "number", description: "最多返回条数。" },
      },
    },
  },
  {
    name: "git_ci_status",
    description:
      "查看某个 Pull Request 的 CI 检查与流水线状态。用户问「CI 过了吗」「流水线绿了吗」时使用。只读。",
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string", description: "仓库 owner / 组织名。" },
        repo: { type: "string", description: "仓库名。" },
        number: { type: "number", description: "PR 编号。" },
      },
      required: ["owner", "repo", "number"],
    },
  },
]

type BuildCallResult =
  | {
      readonly ok: true
      readonly mcpTool: string
      readonly args: Record<string, unknown>
    }
  | { readonly ok: false; readonly reason: string }

type McpCallResult =
  { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly reason: string }

interface McpRouteRuntime {
  readonly isExecutable: (target: string) => boolean
  readonly call: (target: string, args: Record<string, unknown>) => Promise<McpCallResult>
  readonly unavailable: () => string
}

interface McpCapabilityRoute {
  readonly toolName: string
  readonly capabilityId: string
  readonly serverId: string
  readonly targets: readonly string[]
  /** any：任一目标可用即可；all：全部目标都可用才注册可执行工具。 */
  readonly targetPolicy?: "any" | "all"
  /** 可选：判定“可执行”只看这些目标（其余 targets 按需时才用，如经纬度可跳过 geocoding）。 */
  readonly requiredTargets?: readonly string[]
  readonly buildCall?: (args: Readonly<Record<string, unknown>>) => BuildCallResult
  readonly execute?: (
    runtime: McpRouteRuntime,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<string>
}

function stringArg(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key]
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function numberArg(args: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = args[key]
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return value
}

type PositiveIntegerResult =
  { readonly ok: true; readonly value?: number } | { readonly ok: false; readonly reason: string }

function positiveIntegerArg(
  args: Readonly<Record<string, unknown>>,
  key: string,
  label = key,
): PositiveIntegerResult {
  const value = args[key]
  if (value === undefined || value === null || value === "") return { ok: true }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    return { ok: false, reason: `${label} 需要是正整数。` }
  }
  return { ok: true, value }
}

function limitArg(args: Readonly<Record<string, unknown>>): PositiveIntegerResult {
  const parsed = positiveIntegerArg(args, "limit")
  if (!parsed.ok) return parsed
  if (parsed.value === undefined) return { ok: true }
  return { ok: true, value: Math.min(parsed.value, 100) }
}

function missingRepoTarget(): BuildCallResult {
  return { ok: false, reason: "需要提供仓库 owner 和 repo。" }
}

function buildListIssuesCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const query = stringArg(args, "query")
  const parsedLimit = limitArg(args)
  if (!parsedLimit.ok) return { ok: false, reason: parsedLimit.reason }
  const limit = parsedLimit.value
  const state = stringArg(args, "state")
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  if (query !== undefined) {
    const qualifiers = [
      ...(owner !== undefined && repo !== undefined ? [`repo:${owner}/${repo}`] : []),
      ...(state === "open" ? ["is:open"] : state === "closed" ? ["is:closed"] : []),
    ]
    return {
      ok: true,
      mcpTool: "search_issues",
      args: {
        q: [query, ...qualifiers].join(" "),
        ...(limit === undefined ? {} : { per_page: limit }),
      },
    }
  }
  if (owner === undefined || repo === undefined) return missingRepoTarget()
  return {
    ok: true,
    mcpTool: "list_issues",
    args: {
      owner,
      repo,
      ...(state === undefined ? {} : { state }),
      ...(limit === undefined ? {} : { per_page: limit }),
    },
  }
}

function buildListPullRequestsCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  if (owner === undefined || repo === undefined) return missingRepoTarget()
  const parsedNumber = positiveIntegerArg(args, "number", "PR 编号 number")
  if (!parsedNumber.ok) return { ok: false, reason: parsedNumber.reason }
  if (parsedNumber.value !== undefined) {
    return {
      ok: true,
      mcpTool: "get_pull_request",
      args: { owner, repo, pull_number: parsedNumber.value },
    }
  }
  const parsedLimit = limitArg(args)
  if (!parsedLimit.ok) return { ok: false, reason: parsedLimit.reason }
  const limit = parsedLimit.value
  const state = stringArg(args, "state")
  return {
    ok: true,
    mcpTool: "list_pull_requests",
    args: {
      owner,
      repo,
      ...(state === undefined ? {} : { state }),
      ...(limit === undefined ? {} : { per_page: limit }),
    },
  }
}

function buildCiStatusCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  const parsedNumber = positiveIntegerArg(args, "number", "PR 编号 number")
  if (!parsedNumber.ok) return { ok: false, reason: parsedNumber.reason }
  const number = parsedNumber.value
  if (owner === undefined || repo === undefined || number === undefined) {
    return { ok: false, reason: "需要提供仓库 owner、repo 和 PR 编号 number。" }
  }
  return {
    ok: true,
    mcpTool: "get_pull_request_status",
    args: { owner, repo, pull_number: number },
  }
}

type CoordinatesResult =
  | { readonly ok: true; readonly latitude: number; readonly longitude: number }
  | { readonly ok: false; readonly message: string }

function parseJsonOutput(output: unknown): unknown {
  if (typeof output !== "string") return output
  try {
    return JSON.parse(output)
  } catch {
    return null
  }
}

function coordinatesFromGeocoding(output: unknown): { latitude: number; longitude: number } | null {
  const parsed = parseJsonOutput(output)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const results = (parsed as Record<string, unknown>)["results"]
  if (!Array.isArray(results) || results.length === 0) return null
  const first = results[0]
  if (!first || typeof first !== "object" || Array.isArray(first)) return null
  const record = first as Record<string, unknown>
  const latitude = record["latitude"]
  const longitude = record["longitude"]
  if (typeof latitude !== "number" || typeof longitude !== "number") return null
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
  return { latitude, longitude }
}

async function resolveCoordinates(
  runtime: McpRouteRuntime,
  args: Readonly<Record<string, unknown>>,
): Promise<CoordinatesResult> {
  const latitude = numberArg(args, "latitude")
  const longitude = numberArg(args, "longitude")
  if ((latitude === undefined) !== (longitude === undefined)) {
    return { ok: false, message: "[error] 纬度 latitude 和经度 longitude 需要同时提供。" }
  }
  if (latitude !== undefined && longitude !== undefined) {
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return { ok: false, message: "[error] 经纬度超出范围。" }
    }
    return { ok: true, latitude, longitude }
  }
  const location = stringArg(args, "location")
  if (location === undefined) {
    return {
      ok: false,
      message: "[error] 需要提供城市/地点 location，或经纬度 latitude 和 longitude。",
    }
  }
  const geo = await runtime.call("geocoding", { name: location, count: 1, language: "zh" })
  if (!geo.ok) return { ok: false, message: runtime.unavailable() }
  const coords = coordinatesFromGeocoding(geo.output)
  if (coords === null) {
    return {
      ok: false,
      message: `[error] 没有找到地点「${location}」，请换个名称或提供经纬度。`,
    }
  }
  return { ok: true, ...coords }
}

const WEATHER_CURRENT_VARIABLES = [
  "temperature_2m",
  "apparent_temperature",
  "relative_humidity_2m",
  "precipitation",
  "weather_code",
  "wind_speed_10m",
]

const WEATHER_DAILY_VARIABLES = [
  "weather_code",
  "temperature_2m_max",
  "temperature_2m_min",
  "precipitation_sum",
  "precipitation_probability_max",
  "wind_speed_10m_max",
]

const WEATHER_HOURLY_VARIABLES = [
  "temperature_2m",
  "precipitation_probability",
  "precipitation",
  "weather_code",
]

const AIR_QUALITY_CURRENT_VARIABLES = [
  "european_aqi",
  "us_aqi",
  "pm2_5",
  "pm10",
  "ozone",
  "uv_index",
]

async function runWeatherForecast(
  runtime: McpRouteRuntime,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const coords = await resolveCoordinates(runtime, args)
  if (!coords.ok) return coords.message
  const parsedDays = positiveIntegerArg(args, "days", "天数 days")
  if (!parsedDays.ok) return `[error] ${parsedDays.reason}`
  const rawDays = parsedDays.value
  const days = rawDays === undefined ? 3 : Math.min(Math.max(rawDays, 1), 16)
  const callArgs: Record<string, unknown> = {
    latitude: coords.latitude,
    longitude: coords.longitude,
    current: WEATHER_CURRENT_VARIABLES,
    daily: WEATHER_DAILY_VARIABLES,
    forecast_days: days,
    timezone: "auto",
  }
  if (args["includeHourly"] === true) {
    callArgs["hourly"] = WEATHER_HOURLY_VARIABLES
  }
  const result = await runtime.call("weather_forecast", callArgs)
  if (!result.ok) return runtime.unavailable()
  return stringifyOutput(result.output)
}

async function runWeatherAirQuality(
  runtime: McpRouteRuntime,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const coords = await resolveCoordinates(runtime, args)
  if (!coords.ok) return coords.message
  const result = await runtime.call("air_quality", {
    latitude: coords.latitude,
    longitude: coords.longitude,
    current: AIR_QUALITY_CURRENT_VARIABLES,
    timezone: "auto",
  })
  if (!result.ok) return runtime.unavailable()
  return stringifyOutput(result.output)
}

const MCP_CAPABILITY_ROUTES: readonly McpCapabilityRoute[] = [
  {
    toolName: "weather_forecast",
    capabilityId: "weather",
    serverId: "open_meteo",
    targets: ["geocoding", "weather_forecast"],
    targetPolicy: "all",
    requiredTargets: ["weather_forecast"],
    execute: runWeatherForecast,
  },
  {
    toolName: "weather_air_quality",
    capabilityId: "weather",
    serverId: "open_meteo",
    targets: ["geocoding", "air_quality"],
    targetPolicy: "all",
    requiredTargets: ["air_quality"],
    execute: runWeatherAirQuality,
  },
  {
    toolName: "git_list_issues",
    capabilityId: "git_host",
    serverId: "github",
    targets: ["list_issues", "search_issues"],
    buildCall: buildListIssuesCall,
  },
  {
    toolName: "git_list_pull_requests",
    capabilityId: "git_host",
    serverId: "github",
    targets: ["list_pull_requests", "get_pull_request"],
    buildCall: buildListPullRequestsCall,
  },
  {
    toolName: "git_ci_status",
    capabilityId: "git_host",
    serverId: "github",
    targets: ["get_pull_request_status"],
    buildCall: buildCiStatusCall,
  },
]

const LLM_TOOL_BY_NAME = new Map(MCP_CAPABILITY_LLM_TOOLS.map((tool) => [tool.name, tool] as const))

function stringifyOutput(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output)
}

function isServerMounted(bundle: McpToolBundle, serverId: string): boolean {
  const normalized = serverId.toLowerCase()
  if (bundle.servers.some((server) => server.serverId.toLowerCase() === normalized)) return true
  return Object.values(bundle.serverIdByCapability).some(
    (candidate) => candidate.toLowerCase() === normalized,
  )
}

function runtimeToolNameFor(
  bundle: McpToolBundle,
  serverId: string,
  baseName: string,
): string | null {
  const runtimeNames = new Set(bundle.runtimeTools.map((tool) => tool.name as string))
  const namespaced = `mcp_${serverId.toLowerCase()}_${baseName}`
  if (runtimeNames.has(namespaced)) return namespaced
  const single = `mcp_${baseName}`
  if (runtimeNames.has(single)) return single
  return null
}

export interface McpCapabilityToolContext {
  readonly bundle: McpToolBundle
  /** BUTLER_V5_MCP_READONLY_TOOLS 解析出的只读白名单。 */
  readonly readOnly: ReadonlySet<string>
  /** 微信渠道允许清单；为 undefined 表示未配置（全部放行）。 */
  readonly allowed?: readonly string[]
}

/**
 * 生成本轮可用的 MCP 能力工具。
 *
 * 三态：
 *   - server 未挂载 → 不注册工具（提示词 S1 列入「尚未接入」）；
 *   - 已挂载但目标工具缺失 / 未进只读白名单 / 被渠道清单拦截 → 注册工具并返回 `[暂不可用]`；
 *   - 已挂载且放行 → 注册工具并映射到实际 MCP 工具。
 */
export function makeMcpCapabilityTools(ctx: McpCapabilityToolContext): readonly ButlerExtraTool[] {
  const allowed = ctx.allowed === undefined ? undefined : new Set(ctx.allowed)
  const runtimeByName = new Map<string, ToolDefinition>(
    ctx.bundle.runtimeTools.map((tool) => [tool.name as string, tool] as const),
  )
  const tools: ButlerExtraTool[] = []

  for (const route of MCP_CAPABILITY_ROUTES) {
    if (!isServerMounted(ctx.bundle, route.serverId)) continue
    const llm = LLM_TOOL_BY_NAME.get(route.toolName)
    if (llm === undefined) continue

    const actualByTarget = new Map<string, string>()
    for (const target of route.targets) {
      const actual = runtimeToolNameFor(ctx.bundle, route.serverId, target)
      if (actual !== null) actualByTarget.set(target, actual)
    }
    const isTargetExecutable = (target: string): boolean => {
      const actualName = actualByTarget.get(target)
      if (actualName === undefined) return false
      if (!ctx.readOnly.has(actualName)) return false
      if (allowed !== undefined && !allowed.has(actualName)) return false
      return runtimeByName.has(actualName)
    }
    const required = route.requiredTargets ?? route.targets
    const runnable =
      route.targetPolicy === "all"
        ? required.every(isTargetExecutable)
        : required.some(isTargetExecutable)
    const spec: ButlerToolSpec = {
      name: llm.name,
      description: llm.description,
      parameters: llm.parameters as ButlerToolSpec["parameters"],
    }

    if (!runnable) {
      tools.push({
        spec,
        async execute() {
          return formatCapabilityUnavailable(route.capabilityId)
        },
      })
      continue
    }

    const runtime: McpRouteRuntime = {
      isExecutable: isTargetExecutable,
      unavailable: () => formatCapabilityUnavailable(route.capabilityId),
      async call(target, args) {
        if (!isTargetExecutable(target)) return { ok: false, reason: "unavailable" }
        const actualName = actualByTarget.get(target)
        if (actualName === undefined) return { ok: false, reason: "unavailable" }
        const runtimeTool = runtimeByName.get(actualName)
        if (runtimeTool === undefined) return { ok: false, reason: "unavailable" }
        try {
          const result = await runtimeTool.run(args)
          return result.ok
            ? { ok: true, output: result.output }
            : { ok: false, reason: result.reason }
        } catch (error) {
          return {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          }
        }
      },
    }

    if (route.execute !== undefined) {
      const executeRoute = route.execute
      tools.push({
        spec,
        async execute(raw) {
          try {
            return await executeRoute(runtime, raw)
          } catch {
            return runtime.unavailable()
          }
        },
      })
      continue
    }

    const buildCall = route.buildCall
    if (buildCall === undefined) continue
    tools.push({
      spec,
      async execute(raw) {
        const built = buildCall(raw)
        if (!built.ok) return `[error] ${built.reason}`
        const result = await runtime.call(built.mcpTool, built.args)
        if (!result.ok) return runtime.unavailable()
        return stringifyOutput(result.output)
      },
    })
  }

  return tools
}

/**
 * P20 P1：MCP 外部能力桥。
 *
 * 对外暴露稳定的管家工具名（如 `git_list_issues`），内部映射到已挂载的
 * MCP server 工具。这里不持有第三方 key，也不直接访问网络；凭证与连接由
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

interface McpCapabilityRoute {
  readonly toolName: string
  readonly capabilityId: string
  readonly serverId: string
  readonly targets: readonly string[]
  readonly buildCall: (args: Readonly<Record<string, unknown>>) => BuildCallResult
}

function stringArg(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key]
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function positiveIntegerArg(
  args: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = args[key]
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
  return Math.trunc(value)
}

function limitArg(args: Readonly<Record<string, unknown>>): number | undefined {
  const limit = positiveIntegerArg(args, "limit")
  if (limit === undefined) return undefined
  return Math.min(Math.max(limit, 1), 100)
}

function missingRepoTarget(): BuildCallResult {
  return { ok: false, reason: "需要提供仓库 owner 和 repo。" }
}

function buildListIssuesCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const query = stringArg(args, "query")
  const limit = limitArg(args)
  if (query !== undefined) {
    return {
      ok: true,
      mcpTool: "search_issues",
      args: { query, ...(limit === undefined ? {} : { perPage: limit }) },
    }
  }
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  if (owner === undefined || repo === undefined) return missingRepoTarget()
  const state = stringArg(args, "state")
  return {
    ok: true,
    mcpTool: "list_issues",
    args: {
      owner,
      repo,
      ...(state === undefined ? {} : { state }),
      ...(limit === undefined ? {} : { perPage: limit }),
    },
  }
}

function buildListPullRequestsCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  if (owner === undefined || repo === undefined) return missingRepoTarget()
  const number = positiveIntegerArg(args, "number")
  if (number !== undefined) {
    return { ok: true, mcpTool: "get_pull_request", args: { owner, repo, pull_number: number } }
  }
  const state = stringArg(args, "state")
  const limit = limitArg(args)
  return {
    ok: true,
    mcpTool: "list_pull_requests",
    args: {
      owner,
      repo,
      ...(state === undefined ? {} : { state }),
      ...(limit === undefined ? {} : { perPage: limit }),
    },
  }
}

function buildCiStatusCall(args: Readonly<Record<string, unknown>>): BuildCallResult {
  const owner = stringArg(args, "owner")
  const repo = stringArg(args, "repo")
  const number = positiveIntegerArg(args, "number")
  if (owner === undefined || repo === undefined || number === undefined) {
    return { ok: false, reason: "需要提供仓库 owner、repo 和 PR 编号 number。" }
  }
  return {
    ok: true,
    mcpTool: "get_pull_request_status",
    args: { owner, repo, pull_number: number },
  }
}

const MCP_CAPABILITY_ROUTES: readonly McpCapabilityRoute[] = [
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
    const isExecutable = (actualName: string | undefined): boolean => {
      if (actualName === undefined) return false
      if (!ctx.readOnly.has(actualName)) return false
      if (allowed !== undefined && !allowed.has(actualName)) return false
      return runtimeByName.has(actualName)
    }
    const hasExecutableTarget = [...actualByTarget.values()].some(isExecutable)
    const spec: ButlerToolSpec = {
      name: llm.name,
      description: llm.description,
      parameters: llm.parameters as ButlerToolSpec["parameters"],
    }

    if (!hasExecutableTarget) {
      tools.push({
        spec,
        async execute() {
          return formatCapabilityUnavailable(route.capabilityId)
        },
      })
      continue
    }

    tools.push({
      spec,
      async execute(raw) {
        const built = route.buildCall(raw)
        if (!built.ok) return `[error] ${built.reason}`
        const actualName = actualByTarget.get(built.mcpTool)
        if (!isExecutable(actualName) || actualName === undefined) {
          return formatCapabilityUnavailable(route.capabilityId)
        }
        const runtimeTool = runtimeByName.get(actualName)
        if (runtimeTool === undefined) return formatCapabilityUnavailable(route.capabilityId)
        try {
          const result = await runtimeTool.run(built.args)
          if (!result.ok) return formatCapabilityUnavailable(route.capabilityId)
          return stringifyOutput(result.output)
        } catch {
          return formatCapabilityUnavailable(route.capabilityId)
        }
      },
    })
  }

  return tools
}

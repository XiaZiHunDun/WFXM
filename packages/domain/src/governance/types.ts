export type RiskLevel = "low" | "medium" | "high"

export type ActionKind = "read" | "write" | "command" | "delegate" | "outbound" | "model"

import {
  grantScopeMatchesMcpTool,
  isMcpCapability,
  normalizeMcpGrantScope,
  parseMcpCapability,
  type McpGrantScope,
} from "./mcp-tool-capability.js"

export {
  MCP_CAPABILITY_PREFIX,
  isMcpCapability,
  type McpGrantScope,
} from "./mcp-tool-capability.js"

export interface ActionRequest {
  readonly kind: ActionKind
  readonly capability: string
  readonly subject: string
  readonly resource: string
  readonly risk: RiskLevel
  readonly digest: string
  readonly payload: Readonly<Record<string, unknown>>
}

export type PolicyDecision =
  | { readonly _tag: "Allow" }
  | { readonly _tag: "Deny"; readonly reason: string }
  | {
      readonly _tag: "Ask"
      readonly question: string
      readonly expiresAtMs: number
    }

export interface ScopedGrantScope {
  readonly paths?: readonly string[]
  readonly network?: "deny" | "allow"
  /** When set with network allow, outbound fetches must target one of these hostnames. */
  readonly networkHosts?: readonly string[]
  readonly maxUses?: number
  /** When set, only the exact action digest from approval may execute. */
  readonly digest?: string
  /** P3: bind MCP Grant to a specific server + tool name. */
  readonly mcp?: McpGrantScope
}

export interface ScopedGrantRecord {
  readonly id: string
  readonly runId: string
  readonly subject: string
  /**
   * D2.2 first-class column mirror (DESIGN §10.3 minimum field). Source of truth for
   * capability matching (grantMatchesAction + findActiveGrant SQL + revoke filter).
   * Pre-migration rows fall back to scope.capabilities[0] during hydrate.
   */
  readonly capability: string
  readonly scope: ScopedGrantScope
  readonly remainingUses: number | null
  readonly expiresAtMs: number
  readonly createdAtMs: number
  /** Child Run may receive a narrowed copy only when true. Default false. */
  readonly delegable: boolean
  /** Waiting approval Step id that issued this grant; null for preconfigured grants. */
  readonly approvalId: string | null
  /** Elevated sandbox profile when Grant lifts provider default isolation. */
  readonly sandboxProfile: string | null
  /** host:port list for workspace-write-network-allowlist (P2b). */
  readonly networkAllowlist: readonly string[] | null
}

export interface PermissionPolicy {
  readonly ownerSubject: string
  readonly alwaysConfirm: readonly string[]
  readonly denyByDefault: readonly ActionKind[]
  /** When true, owner low-risk MCP tools skip per-call Ask (BUTLER_V5_MCP_READONLY_AUTO_ALLOW). */
  readonly mcpReadonlyAutoAllow?: boolean
}

/** Owner-facing names for MCP providers; unknown ids fall back to the raw id. */
const MCP_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  github: "GitHub",
  todoist: "Todoist",
  firecrawl: "Firecrawl",
  markitdown: "MarkItDown",
  git: "Git",
}

/**
 * Core (non-MCP) capabilities use snake_case tool ids internally. They must
 * never appear verbatim in a WeChat approval prompt (F-12), so map the known
 * ones to the same action words the butler presentation layer uses.
 */
const CORE_CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  read_file: "读取文件",
  list_dir: "查看目录",
  write_file: "修改文件",
  edit_file: "修改文件",
  apply_patch: "修改文件",
  delete_file: "删除文件",
  run_command: "执行命令",
  send_wechat_file: "发送文件",
  delegate_to_subagent: "委派子任务",
}

const INTERNAL_TOKEN = /^[a-z][a-z0-9_]*$/

/**
 * Owner-facing approval wording.
 *
 * MCP capabilities carry the same string as capability and resource, so name
 * the external service once. Known core tools use a Chinese action label.
 * Unknown internal snake_case ids degrade to a generic action instead of
 * echoing the token; only genuinely operator-meaningful names keep the legacy
 * `capability 操作 resource` template.
 */
function approvalQuestion(capability: string, resource: string): string {
  if (capability.startsWith("mcp_")) {
    const provider = capability.slice("mcp_".length).split("_")[0] ?? ""
    const label = MCP_PROVIDER_LABELS[provider] ?? provider
    return `需要调用 ${label} 的外部工具，请确认`
  }
  const label = CORE_CAPABILITY_LABELS[capability]
  if (label) {
    const target = resource.trim()
    return target ? `需要${label} ${target}，请确认` : `需要${label}，请确认`
  }
  if (INTERNAL_TOKEN.test(capability)) {
    return "需要执行一项操作，请确认"
  }
  return `需要 ${capability} 操作 ${resource}，请确认`
}

/** Default approval window shared by legacy and task approvals. */
export const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000

export function decidePolicy(
  request: ActionRequest,
  policy: PermissionPolicy,
  nowMs: number,
  grant: ScopedGrantRecord | null,
  approvalTtlMs: number = DEFAULT_APPROVAL_TTL_MS,
): PolicyDecision {
  // Read-only `run_command` short-circuit Allow for owner (P1 fix 2026-09-04):
  // `git log` / `pnpm test` / `cat foo.txt` etc. don't mutate host/workspace, so
  // per realistic-scenario approval friction (~30% of all approvals) outweighs
  // marginal safety benefit. Strict whitelist; default to "not read-only" on
  // uncertainty. Non-owner subject still falls through to high-risk Deny below
  // (defense in depth — read-only doesn't grant non-owners access).
  if (
    request.capability === "run_command" &&
    request.subject === policy.ownerSubject &&
    isReadOnlyCommand(request)
  ) {
    return { _tag: "Allow" }
  }
  const mcpNeedsConfirm =
    isMcpCapability(request.capability) &&
    !(
      policy.mcpReadonlyAutoAllow === true &&
      request.risk === "low" &&
      request.subject === policy.ownerSubject
    )
  const needsConfirm = policy.alwaysConfirm.includes(request.capability) || mcpNeedsConfirm

  if (needsConfirm) {
    if (
      grant &&
      grant.expiresAtMs > nowMs &&
      grantMatchesAction(grant, request) &&
      (grant.remainingUses === null || grant.remainingUses > 0)
    ) {
      return { _tag: "Allow" }
    }
    return {
      _tag: "Ask",
      // D63 T2 (audit #9 F-01): root-cause fix for English approval
      // question that flowed to owner WeChat via capability-boundary.ts:285.
      // Owner-facing path keeps the Chinese template; the capability name
      // is left as-is (operator terminology owner sees in /批准 /拒绝 and
      // task progress UI — a known operator token, not full jargon).
      //
      // MCP capabilities carry the same string as resource, which produced
      // "[待审批] 需要 mcp_todoist_lst-tasks 操作 mcp_todoist_lst-tasks，请确认"
      // (L4-5). Name the external service once instead of echoing the id twice.
      question: approvalQuestion(request.capability, request.resource),
      expiresAtMs: approvalTtlMs <= 0 ? Number.MAX_SAFE_INTEGER : nowMs + approvalTtlMs,
    }
  }

  if (policy.denyByDefault.includes(request.kind) && request.risk === "high") {
    if (!grant || grant.expiresAtMs <= nowMs) {
      return { _tag: "Deny", reason: "high-risk action without active grant" }
    }
    if (!grantMatchesAction(grant, request)) {
      return { _tag: "Deny", reason: "grant scope mismatch" }
    }
    if (grant.remainingUses !== null && grant.remainingUses <= 0) {
      return { _tag: "Deny", reason: "grant exhausted" }
    }
  }

  if (request.risk === "high" && request.subject !== policy.ownerSubject) {
    return { _tag: "Deny", reason: "high-risk action from non-owner subject" }
  }

  return { _tag: "Allow" }
}

/**
 * Read-only `run_command` detection. Returns true only for explicit
 * safe argv combinations; default to false (i.e. still requires approval)
 * on any uncertainty. Conservative whitelist:
 *
 *  - Always read-only programs: cat, head, wc, grep, rg, ls, pwd, date, echo, find
 *  - git subcommand: log / diff / status / show (no flag / path mutation)
 *  - pnpm subcommand: typecheck / test (no source modification)
 *
 * This list is intentionally tight; new entries require explicit review
 * (test file: types.test.ts `isReadOnlyCommand`).
 */

/**
 * `find` 的 glob（`*` / `?`）是最常见写法（`-name "*slug*"`），不能按 shell
 * 元字符一刀切；但它同时带 `-delete` / `-exec` / `-fprint` 这类会写盘或执行
 * 外部程序的谓词，因此单独校验参数，命中即回退到「需要审批」。
 */
const FIND_UNSAFE_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
])
const FIND_SHELL_METACHAR_RE = /[;&|`$<>(){}\\\n\r]/

function isReadOnlyFindArgv(argv: readonly string[]): boolean {
  for (const arg of argv.slice(1)) {
    if (FIND_SHELL_METACHAR_RE.test(arg)) return false
    if (FIND_UNSAFE_FLAGS.has(arg)) return false
  }
  return true
}
export function isReadOnlyCommand(request: ActionRequest): boolean {
  if (request.capability !== "run_command") return false
  const argvRaw = request.payload["argv"]
  if (!Array.isArray(argvRaw)) return false
  const argv = argvRaw.filter((x): x is string => typeof x === "string")
  if (argv.length === 0) return false
  const program = argv[0]
  if (!program) return false

  const ALWAYS_READONLY = new Set(["cat", "head", "wc", "grep", "rg", "ls", "pwd", "date", "echo"])
  if (program === "find") return isReadOnlyFindArgv(argv)
  if (ALWAYS_READONLY.has(program)) return true

  // git subcommand-level check (argv[1] is subcommand)
  if (program === "git") {
    const sub = argv[1]
    return sub === "log" || sub === "diff" || sub === "status" || sub === "show"
  }

  // pnpm subcommand-level check
  if (program === "pnpm") {
    const sub = argv[1]
    return sub === "typecheck" || sub === "test"
  }

  return false
}

export function consumeGrantUse(grant: ScopedGrantRecord): ScopedGrantRecord {
  if (grant.remainingUses === null) return grant
  return { ...grant, remainingUses: Math.max(0, grant.remainingUses - 1) }
}

export function normalizeGrantPath(path: string): string {
  return path.trim().replace(/\\/g, "/")
}

export function normalizeGrantHost(host: string): string {
  return host.trim().toLowerCase()
}

export function actionRequiresNetworkGrant(kind: ActionKind, capability: string): boolean {
  if (kind === "outbound") return true
  if (isMcpCapability(capability)) return true
  return false
}

export function buildScopedGrantScopeFromPending(input: {
  readonly capability: string
  readonly resource: string
  readonly digest: string
  readonly networkHosts?: readonly string[]
  /** When true, stamp network allow (e.g. Grant networkAllowlist on run_command). */
  readonly forceNetworkAllow?: boolean
  /** P3: MCP server id for per-tool ScopedGrant scope. */
  readonly mcpServerId?: string
}): ScopedGrantScope {
  let scope: ScopedGrantScope = {
    digest: input.digest,
  }
  if (
    input.capability === "send_wechat_file" ||
    input.capability === "read_file" ||
    input.capability === "write_file"
  ) {
    const path = input.resource.trim()
    if (path) {
      scope = { ...scope, paths: [normalizeGrantPath(path)] }
    }
  }
  const needsNetwork =
    input.forceNetworkAllow === true ||
    actionRequiresNetworkGrant(outboundKindForCapability(input.capability), input.capability)
  if (needsNetwork) {
    scope = {
      ...scope,
      network: "allow",
      ...(input.networkHosts && input.networkHosts.length > 0
        ? { networkHosts: input.networkHosts.map(normalizeGrantHost) }
        : {}),
    }
  }
  if (isMcpCapability(input.capability) && input.mcpServerId?.trim()) {
    const parsed = parseMcpCapability(input.capability, [input.mcpServerId])
    const mcpScope =
      parsed &&
      normalizeMcpGrantScope({
        serverId: input.mcpServerId,
        toolName: parsed.toolName,
      })
    if (mcpScope) {
      scope = {
        ...scope,
        mcp: mcpScope,
      }
    }
  }
  return scope
}

function outboundKindForCapability(capability: string): ActionKind {
  if (capability === "send_wechat_file") return "outbound"
  if (isMcpCapability(capability)) return "command"
  return "read"
}

export function grantAllowsNetworkHost(grant: ScopedGrantRecord, hostname: string): boolean {
  if (grant.scope.network !== "allow") return false
  const hosts = grant.scope.networkHosts
  if (!hosts || hosts.length === 0) return true
  const normalized = normalizeGrantHost(hostname)
  return hosts.some((host) => normalizeGrantHost(host) === normalized)
}

export function grantMatchesAction(grant: ScopedGrantRecord, request: ActionRequest): boolean {
  if (grant.capability !== request.capability) {
    return false
  }
  if (isMcpCapability(request.capability)) {
    const serverIds = grant.scope.mcp ? [grant.scope.mcp.serverId] : []
    const parsed = parseMcpCapability(request.capability, serverIds)
    if (!parsed || !grantScopeMatchesMcpTool(grant.scope, parsed)) {
      return false
    }
  }
  if (grant.scope.digest && grant.scope.digest !== request.digest) {
    return false
  }
  if (grant.scope.paths && grant.scope.paths.length > 0) {
    const resource = normalizeGrantPath(request.resource)
    const allowed = grant.scope.paths.some((path) => normalizeGrantPath(path) === resource)
    if (!allowed) {
      return false
    }
  }
  if (actionRequiresNetworkGrant(request.kind, request.capability)) {
    if (grant.scope.network !== "allow") {
      return false
    }
  }
  return true
}

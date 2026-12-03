import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ScopedGrantRecord } from "@butler/domain/governance/types.js"
import { resolveSandboxEgressIsolation } from "@butler/domain/governance/network-allowlist.js"
import { parseMcpTimeoutMs } from "../bootstrap/env-util.js"
import {
  capabilityDefinitionFromTool,
  createProductionCapabilityRegistry,
  executeToolThroughBoundary,
  mcpCapabilityProvidersFromTools,
  resourceForTool,
  splitCoreAndMcpTools,
  type ToolExecutionOutcome,
} from "@butler/runtime/capability-boundary.js"
import { mcpServerIdForCapability } from "@butler/runtime/mcp-consent.js"
import { mcpAllowedForRunSubject } from "@butler/domain/governance/mcp-tool-capability.js"
import {
  PolicyGate,
  productionPermissionPolicy,
  actionRequestFromTool,
  readKillSwitch,
  type CapabilityRegistry,
} from "@butler/runtime/policy-gate.js"
import { isMcpReadonlyAutoAllowEnabled } from "../mcp/readonly-policy.js"
import { DEFAULT_APPROVAL_TTL_MS, resolveApprovalTtlMs } from "../task/approval-config.js"
import type { ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { devSessionRunId } from "../dev/dev-session-grant.js"
import { markGrantConsumed } from "./tool-boundary-helpers.js"
import { validateRunCommandArgs, resolveRunCommandDefaultTimeoutMs } from "./workspace-tools.js"
import { buildToolApprovalPreview } from "../task/approval-preview.js"

const DEFAULT_TOOL_TIMEOUT_MS = 5_000
const SEND_WECHAT_FILE_TIMEOUT_MS = 120_000
/** Slirp allowlist (unshare + slirp4netns + iptables) needs well above the default 5s tool budget. */
const RUN_COMMAND_SLIRP_TIMEOUT_MS = 120_000

function mcpToolTimeoutMs(): number {
  // D72 T4 (audit #18 CQ-017): shared helper — was a 2× duplicated
  // Number(env[...] ?? 30_000) pattern across mcp-config.ts + here.
  return parseMcpTimeoutMs(process.env)
}

function runCommandTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  args: Readonly<Record<string, unknown>> = {},
): number {
  const raw = env["BUTLER_V5_RUN_COMMAND_TIMEOUT_MS"]?.trim()
  if (raw) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (
    (env["BUTLER_V5_SANDBOX"] ?? "").trim() === "bubblewrap" &&
    resolveSandboxEgressIsolation(env) === "slirp"
  ) {
    return RUN_COMMAND_SLIRP_TIMEOUT_MS
  }
  // F16: argv-aware default — `pnpm build`/`node --test` need more than 5s.
  return resolveRunCommandDefaultTimeoutMs(args["argv"])
}

export function toolTimeoutMs(
  toolName: string,
  args: Readonly<Record<string, unknown>> = {},
): number {
  if (toolName === "send_wechat_file") return SEND_WECHAT_FILE_TIMEOUT_MS
  if (toolName.startsWith("mcp_")) return mcpToolTimeoutMs()
  if (toolName === "run_command") return runCommandTimeoutMs(process.env, args)
  return DEFAULT_TOOL_TIMEOUT_MS
}

async function lookupActiveGrant(args: {
  readonly store: RuntimeStore
  readonly runId: string
  readonly subject: string
  readonly capability: string
  readonly resource: string
  readonly digest: string
}): Promise<ScopedGrantRecord | null> {
  const now = new Date()
  const probe = {
    runId: args.runId,
    subject: args.subject,
    capability: args.capability,
    resource: args.resource,
    digest: args.digest,
    now,
  }
  const primary = await args.store.findActiveGrant(probe)
  if (primary) return primary
  const sessionRunId = devSessionRunId(args.subject)
  return args.store.findActiveGrant({
    ...probe,
    runId: sessionRunId,
  })
}

export interface ToolExecutor {
  readonly registry: CapabilityRegistry
  readonly gate: PolicyGate
  readonly execute: (
    def: ToolDefinition,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<ToolExecutionOutcome>
}

/**
 * 审批前参数校验（ISSUE-11）：非法调用不应先占用一次审批轮次，
 * 否则批准后才报错，既浪费轮次又会把会话 id 误显示成操作对象。
 * 返回 null 表示参数可用。
 */
function preflightToolArgs(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): string | null {
  if (toolName !== "run_command") return null
  const parsed = validateRunCommandArgs(args)
  if (parsed.ok) return null
  return `[参数错误] ${parsed.reason}；尚未发起审批，请补齐 argv 后重试`
}

export function makeToolExecutor(args: {
  readonly tools: readonly ToolDefinition[]
  readonly ownerSubject: string
  readonly subject: string
  readonly conversationId: string
  readonly timeoutMsFor: (toolName: string, args?: Readonly<Record<string, unknown>>) => number
  readonly grant?: ScopedGrantRecord | null
  readonly nowMs?: () => number
  readonly store?: RuntimeStore
  readonly runId?: string
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
  /** C2: workspace root for the approval diff preview (defaults to env/cwd). */
  readonly workspaceRoot?: string
  readonly mcpServerIdByCapability?: Readonly<Record<string, string>>
}): ToolExecutor {
  const { core, mcp } = splitCoreAndMcpTools(args.tools)
  const resolveMcpServerId = (capability: string): string | undefined =>
    args.mcpServerIdByCapability?.[capability] ?? mcpServerIdForCapability(capability, process.env)
  const registry = createProductionCapabilityRegistry({
    tools: core,
    timeoutMsFor: args.timeoutMsFor,
    extraProviders: mcpCapabilityProvidersFromTools(mcp, {
      timeoutMsFor: args.timeoutMsFor,
      // P3-3: child/delegated (non-owner) runs get no MCP by default.
      mcpEnabled: mcpAllowedForRunSubject(args.subject, args.ownerSubject),
    }),
  })
  const gate = new PolicyGate(
    productionPermissionPolicy(args.ownerSubject, {
      mcpReadonlyAutoAllow: isMcpReadonlyAutoAllowEnabled(process.env),
    }),
    args.nowMs ?? Date.now,
    {
      killSwitch: readKillSwitch(process.env),
      approvalTtlMs: resolveApprovalTtlMs(process.env) ?? DEFAULT_APPROVAL_TTL_MS,
    },
  )
  const approval =
    args.store && args.runId
      ? {
          store: args.store,
          runId: args.runId,
          conversationId: args.conversationId,
          ...(args.wechatUserId ? { wechatUserId: args.wechatUserId } : {}),
          ...(args.wechatContextToken ? { wechatContextToken: args.wechatContextToken } : {}),
        }
      : undefined
  return {
    registry,
    gate,
    execute: async (def, toolArgs) => {
      const invalid = preflightToolArgs(def.name as string, toolArgs)
      if (invalid !== null) return { ok: false, reason: invalid }
      const explicitGrant = args.grant ?? null
      const definition = capabilityDefinitionFromTool(def)
      const resource = resourceForTool(def.name as string, toolArgs, args.conversationId)
      const request = actionRequestFromTool(
        definition.name,
        args.subject,
        resource,
        toolArgs,
        definition,
      )
      const grant =
        explicitGrant ??
        (args.store && args.runId
          ? await lookupActiveGrant({
              store: args.store,
              runId: args.runId,
              subject: args.subject,
              capability: def.name as string,
              resource,
              digest: request.digest,
            })
          : null)
      const approvalPreview =
        approval === undefined
          ? null
          : buildToolApprovalPreview({
              capability: def.name as string,
              args: toolArgs,
              ...(args.workspaceRoot === undefined ? {} : { workspaceRoot: args.workspaceRoot }),
            })
      const approvalWithPreview =
        approval === undefined
          ? undefined
          : { ...approval, ...(approvalPreview === null ? {} : { preview: approvalPreview }) }
      const outcome = await executeToolThroughBoundary(
        registry,
        gate,
        def,
        toolArgs,
        {
          subject: args.subject,
          resource,
          grant,
          ...(resolveMcpServerId(def.name as string) === undefined
            ? {}
            : { mcpServerId: resolveMcpServerId(def.name as string) }),
        },
        approvalWithPreview,
      )
      if (!explicitGrant && grant && outcome.ok && args.store) {
        // D62 T1 (audit #1 F-01): wrap in try/catch so a DB throw on
        // remainingUses decrement doesn't surface to the LLM as an
        // executor error (which would trigger a retry → double execution).
        // Mirror the D61 T4 fix at approval-resume.ts:451 (move-then-check
        // ordering); for execute-tool path we consume-then-ignore-failure
        // because the tool already ran successfully.
        try {
          await markGrantConsumed(args.store, grant)
        } catch (err) {
          // eslint-disable-next-line no-console -- operator log when no logger injected
          console.error("[tool-boundary] markGrantConsumed failed:", err)
        }
      }
      return outcome
    },
  }
}

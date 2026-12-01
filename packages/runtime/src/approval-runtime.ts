import type { ActionKind, RiskLevel, ScopedGrantRecord } from "@butler/domain/governance/types.js"
import { buildScopedGrantScopeFromPending } from "@butler/domain/governance/types.js"
import { isMcpCapability } from "@butler/domain/governance/types.js"
import {
  hostnamesFromNetworkAllowlist,
  SANDBOX_PROFILE_NETWORK_ALLOWLIST,
  validateNetworkAllowlist,
  envAllowPrivateEgress,
} from "@butler/domain/governance/network-allowlist.js"
import { hashNetworkAllowlistForAudit } from "@butler/ports/network-allowlist-hash.js"
import { outboundNetworkHostsForCapability } from "./grant-network.js"
import { mcpServerIdForCapability } from "./mcp-consent.js"
import { IllegalRunTransitionError, transitionRunToTerminal } from "./run-lifecycle.js"
import type { RuntimeStore, StoredStep } from "@butler/domain/runtime.js"
import { canTransitionRun } from "@butler/domain/runtime.js"
import { parseSandboxProfileName, sandboxProfileForApprovedCapability } from "./sandbox/profiles.js"

export interface PendingCapabilityInput {
  readonly _tag: "PendingCapability"
  readonly capability: string
  readonly args: Readonly<Record<string, unknown>>
  readonly conversationId: string
  readonly subject: string
  readonly resource: string
  readonly question: string
  readonly expiresAtMs: number
  readonly digest: string
  readonly kind: ActionKind
  readonly risk: RiskLevel
  /** C2: pre-rendered owner-facing diff / command preview (optional). */
  readonly preview?: string
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
}

export interface PendingApprovalRequest {
  readonly runId: string
  readonly conversationId: string
  readonly subject: string
  readonly capability: string
  readonly resource: string
  readonly args: Readonly<Record<string, unknown>>
  readonly question: string
  readonly expiresAtMs: number
  readonly digest: string
  readonly kind: ActionKind
  readonly risk: RiskLevel
  readonly preview?: string
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
}

const ACTION_KINDS = ["read", "write", "command", "delegate", "outbound", "model"] as const
const RISK_LEVELS = ["low", "medium", "high"] as const

function isActionKind(value: unknown): value is ActionKind {
  return typeof value === "string" && (ACTION_KINDS as readonly string[]).includes(value)
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === "string" && (RISK_LEVELS as readonly string[]).includes(value)
}

export function parsePendingCapabilityInput(
  input: Readonly<Record<string, unknown>>,
): PendingCapabilityInput | null {
  if (input["_tag"] !== "PendingCapability") return null
  const capability = input["capability"]
  const conversationId = input["conversationId"]
  const subject = input["subject"]
  const question = input["question"]
  const resource = input["resource"]
  const expiresAtMs = input["expiresAtMs"]
  const digest = input["digest"]
  const kind = input["kind"]
  const risk = input["risk"]
  if (
    typeof capability !== "string" ||
    typeof conversationId !== "string" ||
    typeof subject !== "string" ||
    typeof question !== "string" ||
    typeof resource !== "string" ||
    typeof expiresAtMs !== "number" ||
    typeof digest !== "string" ||
    !isActionKind(kind) ||
    !isRiskLevel(risk)
  ) {
    // D69 T2 (audit #10 F-06/15): runtime-validate ActionKind / RiskLevel
    // against the literal sets — previously `as ActionKind` / `as RiskLevel`
    // let a malformed step.input (kind: 'evil' / risk: 42) propagate into
    // ScopedGrantScope, mirroring D62 §3.1 sibling fix for MCP serverId.
    return null
  }
  // Construct PendingCapabilityInput explicitly from validated fields (no
  // record-widening double-cast). Args is an unknown map; we keep it
  // untouched for the runtime to evaluate downstream.
  return {
    _tag: "PendingCapability",
    capability,
    conversationId,
    subject,
    question,
    args: (input["args"] ?? {}) as Readonly<Record<string, unknown>>,
    resource,
    expiresAtMs,
    digest,
    kind,
    risk,
    ...(typeof input["preview"] === "string" && input["preview"].trim()
      ? { preview: input["preview"] }
      : {}),
    ...(typeof input["wechatUserId"] === "string" ? { wechatUserId: input["wechatUserId"] } : {}),
    ...(typeof input["wechatContextToken"] === "string"
      ? { wechatContextToken: input["wechatContextToken"] }
      : {}),
  }
}

/** P13-C：认领 waiting 审批步骤；生产 store 用条件 UPDATE，内存/测试实现用同步检查。 */
async function claimStep(
  store: RuntimeStore,
  stepId: string,
  subject: string,
): Promise<StoredStep | null> {
  if (store.claimApprovalStep) return store.claimApprovalStep(stepId, subject)
  const step = await store.getStep(stepId)
  if (!step || step.kind !== "approval" || step.status !== "waiting") return null
  const claimedAt = step.output?.["claimedAt"]
  if (claimedAt !== undefined && claimedAt !== null) return null
  return store.updateStep({
    stepId,
    output: {
      ...(step.output ?? {}),
      claimedAt: new Date().toISOString(),
      claimedBy: subject,
    },
    updatedAt: new Date(),
  })
}

export async function createWaitingApprovalStep(
  store: RuntimeStore,
  request: PendingApprovalRequest,
): Promise<{ readonly stepId: string }> {
  const run = await store.getRun(request.runId)
  if (!run) {
    throw new Error(`run not found: ${request.runId}`)
  }
  // F-03: go through the same lifecycle rules as every other transition. A
  // terminal Run must never be rewritten to waiting_approval.
  if (!canTransitionRun(run.status, "waiting_approval")) {
    throw new IllegalRunTransitionError(run.id, run.status, "waiting_approval")
  }
  await store.transitionRunStatus(run.id, run.version, "waiting_approval", new Date())
  const stepId = crypto.randomUUID()
  const now = new Date()
  const pending: PendingCapabilityInput = {
    _tag: "PendingCapability",
    capability: request.capability,
    args: request.args,
    conversationId: request.conversationId,
    subject: request.subject,
    resource: request.resource,
    question: request.question,
    expiresAtMs: request.expiresAtMs,
    digest: request.digest,
    kind: request.kind,
    risk: request.risk,
    ...(request.preview ? { preview: request.preview } : {}),
    ...(request.wechatUserId ? { wechatUserId: request.wechatUserId } : {}),
    ...(request.wechatContextToken ? { wechatContextToken: request.wechatContextToken } : {}),
  }
  await store.createStep({
    id: stepId,
    runId: request.runId,
    kind: "approval",
    status: "waiting",
    input: { ...pending },
    createdAt: now,
  })
  await store.appendAuditEvent({
    auditId: crypto.randomUUID(),
    runId: request.runId,
    conversationId: request.conversationId,
    action: "approval.requested",
    subject: request.subject,
    detail: {
      stepId,
      capability: request.capability,
      digest: request.digest,
      question: request.question,
    },
    createdAt: now,
    // D66 T1b: thread request.runId as request-scoped correlation.
    correlationId: request.runId ?? null,
  })
  return { stepId }
}

export interface ApprovalDecision {
  readonly step: StoredStep
  readonly grant: ScopedGrantRecord
  readonly runId: string
}

/**
 * Idempotent outcome for `approveWaitingStep`.
 * - `approved`: a ScopedGrant was freshly issued and the Run resumed (terminal action).
 * - `alreadyProcessed`: the approval Step was not in `waiting` (or had expired), so NO
 *   new Grant is issued and no Run is resumed. Repeated replies / timeouts therefore
 *   acknowledge idempotently instead of double-granting (P1 acceptance).
 */
export type ApproveOutcome =
  | (ApprovalDecision & { readonly _tag: "approved" })
  | {
      readonly _tag: "alreadyProcessed"
      readonly step: StoredStep
      readonly runId: string
      readonly reason: string
    }

export async function approveWaitingStep(
  store: RuntimeStore,
  stepId: string,
  ownerSubject: string,
  options: {
    /** Elevate sandbox to network-allow (must be stamped on Grant). */
    readonly elevateNetwork?: boolean
    /** Explicit profile name; overrides elevateNetwork when valid. */
    readonly sandboxProfile?: string | null
    /** host:port egress allowlist → workspace-write-network-allowlist (P2b). */
    readonly networkAllowlist?: readonly string[]
    readonly env?: NodeJS.ProcessEnv
  } = {},
): Promise<ApproveOutcome> {
  const step = await store.getStep(stepId)
  if (!step || step.kind !== "approval") {
    throw new Error(`approval step not found: ${stepId}`)
  }
  if (step.status !== "waiting") {
    return {
      _tag: "alreadyProcessed",
      step,
      runId: step.runId,
      reason: `step already terminal (${step.status})`,
    }
  }
  const pending = parsePendingCapabilityInput(step.input)
  if (!pending) {
    throw new Error(`invalid pending capability on step ${stepId}`)
  }
  if (Date.now() > pending.expiresAtMs) {
    await denyWaitingStep(store, stepId, ownerSubject, "expired")
    return { _tag: "alreadyProcessed", step, runId: step.runId, reason: "expired" }
  }
  // P13-C：先原子认领，保证并发 approve/deny 只有一个执行副作用。
  const claimed = await claimStep(store, stepId, ownerSubject)
  if (!claimed) {
    const latest = (await store.getStep(stepId)) ?? step
    return {
      _tag: "alreadyProcessed",
      step: latest,
      runId: latest.runId,
      reason: "approval already claimed",
    }
  }
  const run = await store.getRun(step.runId)
  if (!run) {
    throw new Error(`run not found for step ${stepId}`)
  }
  const env = options.env ?? process.env
  if (
    options.elevateNetwork === true &&
    options.networkAllowlist &&
    options.networkAllowlist.length > 0
  ) {
    throw new Error("elevateNetwork and networkAllowlist are mutually exclusive")
  }
  let normalizedAllowlist: readonly string[] | null = null
  if (options.networkAllowlist && options.networkAllowlist.length > 0) {
    const validated = validateNetworkAllowlist(options.networkAllowlist, {
      allowPrivateEgress: envAllowPrivateEgress(env),
    })
    if (!validated.ok) {
      throw new Error(validated.reason)
    }
    normalizedAllowlist = validated.normalized
  }
  const explicitProfile = parseSandboxProfileName(options.sandboxProfile)
  if (explicitProfile === SANDBOX_PROFILE_NETWORK_ALLOWLIST && !normalizedAllowlist) {
    throw new Error("sandboxProfile network-allowlist requires networkAllowlist")
  }
  const sandboxProfile =
    explicitProfile ??
    (normalizedAllowlist
      ? SANDBOX_PROFILE_NETWORK_ALLOWLIST
      : sandboxProfileForApprovedCapability(pending.capability, {
          elevateNetwork: options.elevateNetwork === true,
        }))
  const outboundHosts = outboundNetworkHostsForCapability(pending.capability, env)
  const allowlistHosts = normalizedAllowlist
    ? hostnamesFromNetworkAllowlist(normalizedAllowlist)
    : undefined
  const networkHosts =
    allowlistHosts && allowlistHosts.length > 0
      ? [...new Set([...(outboundHosts ?? []), ...allowlistHosts])]
      : outboundHosts
  const now = new Date()
  const mcpServerId = isMcpCapability(pending.capability)
    ? mcpServerIdForCapability(pending.capability, env)
    : undefined
  const grant = await store.createScopedGrant({
    grantId: crypto.randomUUID(),
    runId: step.runId,
    subject: pending.subject,
    capability: pending.capability,
    scope: buildScopedGrantScopeFromPending({
      capability: pending.capability,
      resource: pending.resource,
      digest: pending.digest,
      ...(networkHosts !== undefined ? { networkHosts } : {}),
      forceNetworkAllow: normalizedAllowlist !== null,
      ...(mcpServerId !== undefined ? { mcpServerId } : {}),
    }),
    remainingUses: 1,
    expiresAt: new Date(pending.expiresAtMs),
    createdAt: now,
    delegable: false,
    approvalId: stepId,
    sandboxProfile,
    networkAllowlist: normalizedAllowlist,
  })
  await store.updateStep({
    stepId,
    status: "succeeded",
    output: { approvedBy: ownerSubject, grantId: grant.id },
    updatedAt: now,
  })
  await store.transitionRunStatus(run.id, run.version, "running", now)
  await store.appendAuditEvent({
    auditId: crypto.randomUUID(),
    runId: step.runId,
    conversationId: pending.conversationId,
    action: "approval.granted",
    subject: ownerSubject,
    detail: {
      stepId,
      capability: pending.capability,
      grantId: grant.id,
      ...(grant.sandboxProfile ? { sandboxProfile: grant.sandboxProfile } : {}),
      ...(grant.networkAllowlist && grant.networkAllowlist.length > 0
        ? { networkAllowlistHash: hashNetworkAllowlistForAudit(grant.networkAllowlist) }
        : {}),
      ...(grant.scope.mcp
        ? { mcpServerId: grant.scope.mcp.serverId, mcpToolName: grant.scope.mcp.toolName }
        : {}),
    },
    createdAt: now,
    // D66 T1b: thread step.runId as request-scoped correlation.
    correlationId: step.runId ?? null,
  })
  return { _tag: "approved", step, grant, runId: step.runId }
}

/**
 * Idempotent outcome for `denyWaitingStep`.
 * - `false`: the Step was freshly denied (waiting → failed).
 * - `true`: the Step was already terminal; nothing was re-written or re-audited.
 */
export type DenyOutcome = { readonly alreadyProcessed: boolean }

export async function denyWaitingStep(
  store: RuntimeStore,
  stepId: string,
  ownerSubject: string,
  reason = "denied",
): Promise<DenyOutcome> {
  const step = await store.getStep(stepId)
  if (!step) {
    throw new Error(`step not found: ${stepId}`)
  }
  if (step.kind !== "approval") {
    throw new Error(`step is not an approval step: ${stepId}`)
  }
  if (step.status !== "waiting") {
    return { alreadyProcessed: true }
  }
  // P13-C：deny 同样先认领，避免与 approve 并发时双终态。
  const claimed = await claimStep(store, stepId, ownerSubject)
  if (!claimed) return { alreadyProcessed: true }
  const pending = parsePendingCapabilityInput(claimed.input)
  const now = new Date()
  await store.updateStep({
    stepId,
    status: "failed",
    output: { deniedBy: ownerSubject, reason },
    updatedAt: now,
  })
  // D6-arch-align §20 #7: run terminal transition + audit atomic via the
  // shared double-completion guard (never complete a Run twice). No-op when
  // the Run already left `waiting_approval` (approved/expired/terminalized).
  await transitionRunToTerminal(store, step.runId, {
    from: ["waiting_approval"],
    to: "failed",
    now,
    subject: ownerSubject,
    reason,
  })
  await store.appendAuditEvent({
    auditId: crypto.randomUUID(),
    runId: step.runId,
    conversationId: pending?.conversationId ?? null,
    action: "approval.denied",
    subject: ownerSubject,
    detail: { stepId, reason },
    createdAt: now,
    // D66 T1b: thread step.runId as request-scoped correlation.
    correlationId: step.runId ?? null,
  })
  return { alreadyProcessed: false }
}

/**
 * P13-C：启动恢复。认领后进程崩溃会让步骤停在 waiting + claimedAt；
 * 这里统一结算为 failed 并写 approval.recovered，避免永久悬挂或被重复执行。
 */
export async function recoverClaimedApprovalSteps(store: RuntimeStore): Promise<number> {
  const waiting = await store.listWaitingApprovalSteps()
  let recovered = 0
  for (const step of waiting) {
    const claimedAt = step.output?.["claimedAt"]
    if (typeof claimedAt !== "string" || claimedAt.length === 0) continue
    const pending = parsePendingCapabilityInput(step.input)
    const now = new Date()
    await store.updateStep({
      stepId: step.id,
      status: "failed",
      output: {
        ...(step.output ?? {}),
        recoveredAt: now.toISOString(),
        reason: "claimed-but-unfinished",
      },
      updatedAt: now,
    })
    try {
      await transitionRunToTerminal(store, step.runId, {
        from: ["waiting_approval"],
        to: "failed",
        now,
        subject: "system",
        reason: "approval claimed but not completed",
      })
    } catch {
      // Run 可能已被其他路径结算；步骤恢复本身仍然有效。
    }
    await store.appendAuditEvent({
      auditId: crypto.randomUUID(),
      runId: step.runId,
      conversationId: pending?.conversationId ?? null,
      action: "approval.recovered",
      subject: "system",
      detail: { stepId: step.id, claimedAt },
      createdAt: now,
      correlationId: step.runId ?? null,
    })
    recovered += 1
  }
  return recovered
}

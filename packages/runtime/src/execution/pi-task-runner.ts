/**
 * P4.1 pi-native task runner.
 *
 * One task = one session bound to `taskId + projectId + cwd`. The runner is
 * stateless between turns: the Agent is rebuilt from a JSON snapshot, so a
 * paused task can be persisted by the butler layer and resumed in another
 * process. A process-wide FIFO lock keeps a single active Agent.
 */
import { realpath, stat } from "node:fs/promises"
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type StreamFn,
} from "@butler/pi-agent"
import type { Api, Model } from "@earendil-works/pi-ai"
import { DEFAULT_MAX_CONCURRENT_TASKS } from "@butler/ports/core/butler-task.js"
import type {
  PiTaskPendingStep,
  PiTaskSessionRecord,
  PiTaskSessionSnapshot,
  PiTaskSessionStatus,
  PiTaskSessionStore,
} from "@butler/ports/core/pi-task-session.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import type { ButlerProcedureAdvance } from "@butler/ports/core/butler-task.js"
import { createPiNativeTools, type PiBashSandbox } from "./pi-native-tools.js"
import { compactTaskMessages } from "./task-context.js"
import { HOLLOW_DELIVERY_FAILURE_MESSAGE, isHollowDeliveryReply } from "./task-delivery-gate.js"
import { createPiStreamFn } from "./pi-model.js"
import { interruptedRunRecord } from "./pi-run-recovery.js"
import { DEFAULT_PI_TASK_SYSTEM_PROMPT } from "./pi-task-prompt.js"
import { normalizePiToolName } from "./pi-tool-name-map.js"
import { createSkillTool } from "../skills/skill-tool.js"
import type { SkillRegistry } from "../skills/skill-registry.js"
import { runVerify, type VerifyConfig, type VerifyResult } from "./write-verify.js"
import { createDefaultApprovalPolicy, type PiApprovalPolicy } from "./pi-approval-policy.js"
import { cloneMessages, nowIso, parseSnapshot } from "./pi-snapshot.js"
import { GlobalAgentLock } from "./pi-global-lock.js"
import { MemoryPiTaskSessionStore } from "./pi-memory-session-store.js"
import {
  changedFilesOf,
  completeDanglingToolResults,
  isLastToolCall,
  replaceToolResult,
  testResultOf,
  textOfUser,
  usageOf,
} from "./pi-task-transcript.js"

export { DEFAULT_PI_TASK_SYSTEM_PROMPT }
export {
  bashNeedsApproval,
  createDefaultApprovalPolicy,
  testIntegrityViolation,
} from "./pi-approval-policy.js"
export type { PiApprovalCheck, PiApprovalPolicy } from "./pi-approval-policy.js"

const DEFAULT_MAX_TOOL_CALLS = 24
const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000

/** Trace 摘要：让 task_log 能看到具体命令和改动文件，而不只是 tool:xxx:ok。 */
function toolTraceDetail(name: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined
  const record = args as Record<string, unknown>
  if (name === "bash") {
    const command = record["command"]
    if (typeof command !== "string" || command.trim().length === 0) return undefined
    const line = command.replace(/\s+/g, " ").trim()
    return `cmd:${line.length <= 100 ? line : `${line.slice(0, 99)}…`}`
  }
  if (name === "write" || name === "edit") {
    const path = record["path"]
    return typeof path === "string" && path.trim().length > 0 ? `file:${path.trim()}` : undefined
  }
  return undefined
}
const RESTRICTED_EXTRA_TOOL_NAMES: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "image_understand",
])

export { DEFAULT_MAX_CONCURRENT_TASKS }

export interface PiTaskOpenInput {
  readonly taskId: string
  readonly projectId: string
  readonly cwd: string
  readonly summary?: string
  readonly systemPrompt?: string
  /** Conversation that owns the task; persisted for approval scoping. */
  readonly conversationId?: string
  /** Owner that created the task; lets approvals survive a project switch. */
  readonly userId?: string
  /** Marks this task as a task-layer subagent of `parentTaskId`. */
  readonly parentTaskId?: string
  /** Owner constraints carried into every turn of this task. */
  readonly constraints?: readonly string[]
  /** Capabilities granted to a subagent; filters the tool set on every turn. */
  readonly capabilities?: readonly string[]
  /** Exact host procedure step retained for approval-triggered completion. */
  readonly procedureAdvance?: ButlerProcedureAdvance
}

export interface PiTaskToolCall {
  readonly toolCallId: string
  readonly rawName: string
  readonly normalizedName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly ok: boolean
  readonly durationMs: number
  readonly output?: string
  readonly reason?: string
}

export interface PiTaskTurnResult {
  readonly taskId: string
  readonly status: PiTaskSessionStatus
  readonly reply: string
  readonly toolCalls: readonly PiTaskToolCall[]
  readonly pendingStep: PiTaskPendingStep | null
  readonly traces: readonly string[]
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
  }
}

/** Task-layer subagent dispatch; the adapter owns child session lifecycle. */
export interface PiTaskDelegationInput {
  readonly parent: PiTaskSessionRecord
  readonly task: string
  readonly role?: string
  readonly capabilities?: readonly string[]
}

export interface PiTaskDelegationOutcome {
  readonly taskId: string
  readonly output: string
}

export type PiTaskDelegationHandler = (
  input: PiTaskDelegationInput,
) => Promise<PiTaskDelegationOutcome>

/** Capability tool names a task-layer subagent may be granted. */
export const ALLOWED_CAPABILITIES = [
  "general",
  "get_current_time",
  "summarize_today",
  "recall_history",
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
] as const

/** Role -> default capabilities, aligned with the legacy delegate contract. */
const DELEGATE_EXEC_ROLES: ReadonlySet<string> = new Set([
  "developer",
  "dev",
  "exec",
  "executor",
  "engineer",
  "coder",
])

/** Capability -> pi-native tool names. Unknown capabilities grant nothing. */
const CAPABILITY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read_file: ["read", "grep", "find", "ls"],
  write_file: ["write"],
  edit_file: ["edit"],
  run_command: ["bash"],
  general: ["read", "grep", "find", "ls"],
}

export function defaultCapabilitiesForDelegateRole(role: string): readonly string[] {
  return DELEGATE_EXEC_ROLES.has(role.trim().toLowerCase())
    ? ["read_file", "edit_file", "write_file", "run_command"]
    : ["general"]
}

/** Validate requested capabilities and fall back to the role defaults. */
export function normalizeDelegateCapabilities(
  requested: readonly string[],
  role: string,
):
  | { readonly ok: true; readonly capabilities: readonly string[] }
  | {
      readonly ok: false
      readonly invalid: string
    } {
  const effective = requested.length > 0 ? requested : defaultCapabilitiesForDelegateRole(role)
  const allowed = new Set<string>(ALLOWED_CAPABILITIES)
  const invalid = effective.find((capability) => !allowed.has(capability))
  return invalid === undefined ? { ok: true, capabilities: effective } : { ok: false, invalid }
}

export function piToolNamesForCapabilities(capabilities: readonly string[]): ReadonlySet<string> {
  const names = new Set<string>()
  for (const capability of capabilities) {
    for (const name of CAPABILITY_TOOLS[capability] ?? []) names.add(name)
  }
  return names
}

function toolResult(
  text: string,
  details: Record<string, unknown>,
  isError = false,
): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details, isError }
}

function makeDelegateTool(
  session: PiTaskSessionRecord,
  handler: PiTaskDelegationHandler,
): AgentTool {
  return {
    name: "delegate_to_subagent",
    label: "委派子任务",
    description: "把一个可独立完成的子任务交给任务层子代理，异步执行；完成后会通过通知告诉你结果。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "子任务目标，需自包含" },
        role: { type: "string", description: "可选角色，如 general/developer/researcher" },
        capabilities: {
          type: "array",
          items: { type: "string" },
          description: "允许的能力白名单，默认按 role 推断",
        },
      },
      required: ["task"],
    },
    execute: async (_id, raw) => {
      const params = raw as { task?: unknown; role?: unknown; capabilities?: unknown }
      const task = typeof params.task === "string" ? params.task.trim() : ""
      if (!task) return toolResult("[error] task is required", { tool: "delegate" }, true)
      const role =
        typeof params.role === "string" && params.role.trim() ? params.role.trim() : "general"
      const requested = Array.isArray(params.capabilities)
        ? params.capabilities.filter((value): value is string => typeof value === "string")
        : []
      const normalized = normalizeDelegateCapabilities(requested, role)
      if (!normalized.ok) {
        return toolResult(
          `[error] invalid capability: ${normalized.invalid} (allowed: ${ALLOWED_CAPABILITIES.join(", ")})`,
          { tool: "delegate" },
          true,
        )
      }
      try {
        const outcome = await handler({
          parent: session,
          task,
          role,
          capabilities: normalized.capabilities,
        })
        return toolResult(outcome.output, { tool: "delegate", taskId: outcome.taskId })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return toolResult(`[error] ${reason}`, { tool: "delegate" }, true)
      }
    },
  }
}

export interface PiTaskRunnerOptions {
  readonly model: Model<Api>
  readonly apiKey: string
  readonly streamFn?: StreamFn
  readonly temperature?: number
  readonly maxRetries?: number
  readonly baseDelayMs?: number
  readonly tools?: readonly AgentTool[]
  readonly approvalPolicy?: PiApprovalPolicy
  readonly maxToolCalls?: number
  /** Per-request context budget for the task transcript; `<= 0` disables compaction. */
  readonly contextMaxChars?: number
  /** Spill files older than this are pruned before a bash call. */
  readonly spillRetentionMs?: number
  /** 可选的 bash 沙箱；由装配层注入，缺省时宿主直接执行。 */
  readonly bashSandbox?: PiBashSandbox
  /** Pending approvals older than this are rejected on resume. `<= 0` disables expiry. */
  readonly approvalTtlMs?: number
  readonly store?: PiTaskSessionStore
  /** Optional memory projection; the task layer never owns a memory store. */
  readonly memory?: TaskMemoryPort
  readonly systemPrompt?: string
  /** P14-C: 按任务 cwd 提供 Skill 注册表；缺省时不暴露 `skill` 工具。 */
  readonly skills?: (cwd: string) => SkillRegistry
  /** P14-C: 项目级提示词覆盖；返回 undefined 时回退 systemPrompt / 默认值。 */
  readonly resolveSystemPrompt?: (input: PiTaskOpenInput) => string | undefined
  /** P14-D: 按任务追加额外工具（web / browser）；缺省不追加。 */
  readonly extraTools?: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
  }) => readonly AgentTool[]
  /**
   * Phase 15: 已启用工具包的工具名白名单；undefined 表示不限制。
   * 只过滤原生工具，不影响 `skill` / web / browser / delegate。
   */
  readonly capabilityToolNames?: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
    /** true 表示该会话带 capabilities 快照（通常是子代理）。 */
    readonly restricted: boolean
  }) => readonly string[] | undefined
  /** P14-D: 任务关闭时回收外部会话（如浏览器）；失败只 warn。 */
  readonly onTaskClosed?: (taskId: string) => void | Promise<void>
  /** P14-E: write/edit 批次后的验证配置；返回 null 表示不验证。 */
  readonly verify?: (cwd: string) => VerifyConfig | null
  readonly logger?: { warn(message: string, extra?: unknown): void }
  readonly lock?: GlobalAgentLock
  /** Cross-project turn budget; ignored when `lock` is injected. */
  readonly maxConcurrentTasks?: number
}

export class PiTaskBusyError extends Error {
  constructor(taskId: string, reason: string) {
    super(`task ${taskId} is busy: ${reason}`)
    this.name = "PiTaskBusyError"
  }
}

export { GlobalAgentLock } from "./pi-global-lock.js"
export { MemoryPiTaskSessionStore } from "./pi-memory-session-store.js"

interface SessionState {
  record: PiTaskSessionRecord
  running: boolean
  /** A turn is waiting for the global lock; a second turn must not queue. */
  queued: boolean
  pauseRequested: boolean
  /** Set by cancel(); an aborted turn settles as idle instead of paused/closed. */
  cancelRequested: boolean
  /** Set by close(); an in-flight turn must not persist after this. */
  closed: boolean
  activeAgent?: Agent
}

interface TurnOptions {
  readonly timeoutMs?: number
  /** undefined = normal turn; true/false = resume a pending approval. */
  readonly approved?: boolean
  readonly approvalNote?: string
}

function textOfAssistant(message: AgentMessage): string {
  if (message.role !== "assistant") return ""
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
}

function lastAssistantText(messages: readonly AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && message.role === "assistant") {
      const text = textOfAssistant(message).trim()
      if (text) return text
    }
  }
  return ""
}

const PLAN_ONLY_EN = /^(?:I'll|I will|Let me|I'm going to|I am going to|First,? I(?:'ll| will))\b/i
const PLAN_ONLY_ZH =
  /^(?:我(?:先|准备|打算|来|要|会先|将先|先去?)?(?:去)?(?:查看|看(?:一下|下)?|读|阅读|检查|分析|了解|探索|搜索|查一下|打开|梳理|理一下|确认一下)|让我(?:先)?(?:去)?(?:查看|看(?:一下|下)?|读|阅读|检查|分析|了解|探索|搜索|打开|梳理)|接下来我?(?:先|会|将|来)?(?:查看|看|读|检查|分析|探索|梳理|确认))/u
const PLAN_ONLY_DONE =
  /已完成|已修复|已修改|已更新|已创建|已写入|已运行|已通过|已提交|已实现|已删除|已新增|执行完毕|全部通过|测试通过|修改完成|实现完成/u

/** 模型只给计划句、没有调用任何工具：不能当成完成结果（D6，覆盖中文计划句）。 */
function isPlanOnlyReply(text: string): boolean {
  const value = text.trim()
  if (value.length === 0 || value.length > 120 || value.includes("\n")) return false
  if (PLAN_ONLY_DONE.test(value)) return false
  if (/了/u.test(value.replace(/了解/g, ""))) return false
  return PLAN_ONLY_EN.test(value) || PLAN_ONLY_ZH.test(value)
}

function taskGoalContext(record: PiTaskSessionRecord, prompt: string): string {
  return [record.snapshot.summary ?? "", ...(record.snapshot.constraints ?? []), prompt].join("\n")
}

function lastUserText(messages: readonly AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && message.role === "user") {
      const text = textOfUser(message).trim()
      if (text) return text
    }
  }
  return ""
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
}

export class PiTaskRunner {
  private readonly sessions = new Map<string, SessionState>()
  private readonly store: PiTaskSessionStore
  private readonly policy: PiApprovalPolicy
  private readonly lock: GlobalAgentLock
  private readonly streamFn: StreamFn
  private readonly maxToolCalls: number
  private readonly approvalTtlMs: number
  private readonly logger: { warn(message: string, extra?: unknown): void }
  private delegationHandler: PiTaskDelegationHandler | null = null

  constructor(private readonly options: PiTaskRunnerOptions) {
    this.store = options.store ?? new MemoryPiTaskSessionStore()
    this.policy = options.approvalPolicy ?? createDefaultApprovalPolicy()
    this.lock =
      options.lock ??
      new GlobalAgentLock(
        "pi-agent-global",
        options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS,
      )
    this.maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS
    this.streamFn =
      options.streamFn ??
      createPiStreamFn({
        model: options.model as Model<"openai-completions">,
        apiKey: options.apiKey,
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
        ...(options.baseDelayMs === undefined ? {} : { baseDelayMs: options.baseDelayMs }),
      })
    this.logger = options.logger ?? {
      warn: (message, extra) => {
        // eslint-disable-next-line no-console -- operator-facing warning
        console.warn(message, extra ?? "")
      },
    }
  }

  /**
   * Enables the `delegate_to_subagent` tool for root tasks. Subagent sessions
   * never expose it, so delegation cannot recurse.
   */
  setDelegationHandler(handler: PiTaskDelegationHandler | null): void {
    this.delegationHandler = handler
  }

  async open(input: PiTaskOpenInput): Promise<PiTaskSessionRecord> {
    if (this.sessions.has(input.taskId) || (await this.store.load(input.taskId))) {
      throw new PiTaskBusyError(input.taskId, "session already exists")
    }
    let cwd: string
    try {
      cwd = await realpath(input.cwd)
      const info = await stat(cwd)
      if (!info.isDirectory()) throw new Error("cwd is not a directory")
    } catch (error) {
      throw new Error(
        `cannot open task ${input.taskId}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    const timestamp = nowIso()
    const record: PiTaskSessionRecord = {
      taskId: input.taskId,
      projectId: input.projectId,
      cwd,
      status: "idle",
      snapshot: {
        version: 1,
        systemPrompt:
          input.systemPrompt ??
          this.options.resolveSystemPrompt?.(input) ??
          this.options.systemPrompt ??
          DEFAULT_PI_TASK_SYSTEM_PROMPT,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        ...(input.userId === undefined ? {} : { userId: input.userId }),
        ...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
        ...(input.constraints === undefined ? {} : { constraints: input.constraints }),
        ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
        ...(input.procedureAdvance === undefined
          ? {}
          : { procedureAdvance: input.procedureAdvance }),
        messages: [],
      },
      pendingStep: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    await this.store.save(record)
    this.sessions.set(input.taskId, {
      record,
      running: false,
      queued: false,
      pauseRequested: false,
      cancelRequested: false,
      closed: false,
    })
    return record
  }

  async load(taskId: string): Promise<PiTaskSessionRecord | null> {
    const cached = this.sessions.get(taskId)
    if (cached) return cached.record
    const record = await this.store.load(taskId)
    if (record) {
      this.sessions.set(taskId, {
        record,
        running: false,
        queued: false,
        pauseRequested: false,
        cancelRequested: false,
        closed: false,
      })
    }
    return record
  }

  async start(
    taskId: string,
    prompt: string,
    opts?: { timeoutMs?: number },
  ): Promise<PiTaskTurnResult> {
    const session = await this.requireSession(taskId)
    await this.refresh(session)
    return this.runExclusive(session, () => this.runTurn(session, prompt, opts ?? {}))
  }

  async resume(
    taskId: string,
    decision: { readonly approved: boolean; readonly note?: string },
  ): Promise<PiTaskTurnResult> {
    const session = await this.requireSession(taskId)
    // The store is the source of truth across processes; never act on a cached
    // record that another process may already have advanced.
    await this.refresh(session)
    const pending = session.record.pendingStep
    // Resuming a task that is neither waiting for approval nor paused would
    // inject an approval prompt into a normal turn. Reject before touching any
    // state so the call has no side effects.
    if (pending === null && session.record.status !== "paused") {
      throw new Error(`task ${taskId} is not paused; nothing to resume`)
    }
    if (pending === null) {
      return this.runExclusive(session, () => this.runTurn(session, "继续完成任务。", {}))
    }
    if (pending.decidedAt) {
      return this.settlePendingWithoutRun(
        session,
        pending,
        "该审批已处理，未重复执行。",
        "approval:duplicate",
      )
    }
    if (this.isPendingExpired(pending)) {
      return this.settlePendingWithoutRun(
        session,
        pending,
        "审批已过期，本步未执行。",
        "approval:expired",
      )
    }
    // 拒绝是终态：不再让模型「换一种方式」继续，否则同一任务会连续弹
    // 新的审批（验收 A9：拒绝后又要求确认执行命令）。先落 decidedAt，
    // 再把任务关闭并返回可读结果。
    if (!decision.approved) {
      return this.runExclusive(session, async () => {
        const latest = session.record.pendingStep
        if (latest === null || latest.decidedAt) {
          return this.settleLocked(
            session,
            pending,
            "该审批已处理，未重复执行。",
            "approval:duplicate",
          )
        }
        if (this.isPendingExpired(latest)) {
          return this.settleLocked(session, latest, "审批已过期，本步未执行。", "approval:expired")
        }
        await this.save(session, {
          ...session.record,
          pendingStep: { ...latest, decidedAt: nowIso() },
          updatedAt: nowIso(),
        })
        return this.settleDenied(session, latest, decision.note)
      })
    }
    const prompt = "审批已通过，请继续完成任务。"
    return this.runExclusive(session, async () => {
      const latest = session.record.pendingStep
      if (latest === null || latest.decidedAt) {
        return this.settleLocked(
          session,
          pending,
          "该审批已处理，未重复执行。",
          "approval:duplicate",
        )
      }
      if (this.isPendingExpired(latest)) {
        return this.settleLocked(session, latest, "审批已过期，本步未执行。", "approval:expired")
      }
      // Claim the decision durably before running the tool. If this process
      // dies mid-execution, another process will not run it a second time.
      await this.save(session, {
        ...session.record,
        pendingStep: { ...latest, decidedAt: nowIso() },
        updatedAt: nowIso(),
      })
      return this.runTurn(session, prompt, {
        approved: decision.approved,
        ...(decision.note === undefined ? {} : { approvalNote: decision.note }),
      })
    })
  }

  /**
   * 软暂停当前回合：中止在跑回合并把记录落到 `paused`，保留转录供 `/continue`
   * 或审批恢复。终止当前轮次用 `cancel()`，管理性删除用 `close()`。
   */
  async pause(taskId: string, reason = "用户暂停"): Promise<void> {
    const session = await this.requireSession(taskId)
    session.pauseRequested = session.running || session.queued
    session.activeAgent?.abort()
    const snapshot = {
      ...session.record.snapshot,
      messages: session.activeAgent
        ? cloneMessages(session.activeAgent.state.messages)
        : session.record.snapshot.messages,
    }
    this.logger.warn(`[pi-task-runner] pause ${taskId}: ${reason}`)
    await this.save(session, {
      ...session.record,
      status: "paused",
      snapshot,
      updatedAt: nowIso(),
    })
  }

  /**
   * P21 G4：取消当前轮次（对齐 P12 D2）。中止在跑回合并回 `idle`、保留转录，
   * outcome 映射 `dropped`，可用 `/continue` 或 `/retry` 继续。`close()` 仍是
   * 管理性删除，二者语义分开。
   */
  async cancel(taskId: string, reason = "用户取消"): Promise<void> {
    const session = await this.requireSession(taskId)
    session.cancelRequested = session.running || session.queued
    session.pauseRequested = false
    session.activeAgent?.abort()
    let messages = session.record.snapshot.messages
    try {
      messages = cloneMessages(
        completeDanglingToolResults(parseSnapshot(session.record), "任务已取消，本步未执行。"),
      )
    } catch {
      // Keep persisted messages verbatim when the snapshot itself is corrupt.
    }
    const snapshot = {
      ...session.record.snapshot,
      messages,
      lastReply: "已取消当前轮次，可继续。",
      lastTurn: "cancelled" as const,
    }
    if (snapshot.lastError !== undefined) delete snapshot.lastError
    this.logger.warn(`[pi-task-runner] cancel ${taskId}: ${reason}`)
    await this.save(session, {
      ...session.record,
      status: "idle",
      snapshot,
      pendingStep: null,
      updatedAt: nowIso(),
    })
  }

  /** Refresh host-owned routing/procedure metadata before a new goal turn. */
  async updateHostBinding(
    taskId: string,
    binding: {
      readonly conversationId?: string
      readonly userId?: string
      readonly procedureAdvance?: ButlerProcedureAdvance
    },
  ): Promise<PiTaskSessionRecord | null> {
    const session = this.sessions.get(taskId)
    const current = session?.record ?? (await this.store.load(taskId))
    if (!current) return null
    parseSnapshot(current)
    const snapshot = { ...current.snapshot }
    if (binding.conversationId !== undefined) snapshot.conversationId = binding.conversationId
    if (binding.userId !== undefined) snapshot.userId = binding.userId
    if (binding.procedureAdvance === undefined) delete snapshot.procedureAdvance
    else snapshot.procedureAdvance = binding.procedureAdvance
    snapshot.lastTurn = "pending"
    const record = { ...current, snapshot, updatedAt: nowIso() }
    if (session) await this.save(session, record)
    else await this.store.save(record)
    return record
  }

  async close(taskId: string): Promise<void> {
    const session = this.sessions.get(taskId)
    if (session) {
      session.closed = true
      session.activeAgent?.abort()
    }
    this.sessions.delete(taskId)
    try {
      await this.options.onTaskClosed?.(taskId)
    } catch (error) {
      this.logger.warn(`[pi-task-runner] onTaskClosed ${taskId} failed`, error)
    }
    await this.store.delete(taskId)
  }

  list(): readonly PiTaskSessionRecord[] {
    return [...this.sessions.values()].map((session) => session.record)
  }

  /**
   * Every known task: the durable store plus in-memory sessions.
   * In-memory records win because they carry the newest turn.
   */
  async listStored(): Promise<readonly PiTaskSessionRecord[]> {
    const stored = this.store.list ? await this.store.list() : []
    const byId = new Map(stored.map((record) => [record.taskId, record]))
    for (const [taskId, session] of this.sessions) byId.set(taskId, session.record)
    return [...byId.values()]
  }

  /**
   * A durable `running` row belongs to a previous process after startup. Never
   * replay its tools automatically: a command or file write may already have
   * happened. Mark it interrupted and let the owner inspect the transcript and
   * explicitly send a follow-up. Call once during assembly, before serving.
   */
  async recoverInterruptedRuns(nowIso = new Date().toISOString()): Promise<number> {
    const stored = this.store.listByStatus
      ? await this.store.listByStatus("running")
      : this.store.list
        ? (await this.store.list()).filter((record) => record.status === "running")
        : []
    let recovered = 0
    for (const record of stored) {
      if (this.sessions.has(record.taskId)) continue
      await this.store.save(interruptedRunRecord(record, nowIso))
      recovered += 1
      this.logger.warn(`[pi-task-runner] recovered interrupted running task ${record.taskId}`)
    }
    return recovered
  }

  /**
   * Restart recovery for owner attention. A pending step persisted by a
   * previous process stays actionable only until its TTL; a claimed step
   * (`decidedAt`) must never run again after a crash. Called once when the
   * assembly is built so `/status` reflects reality without waiting for the
   * owner to ask again.
   */
  async expirePendingApprovals(nowMs = Date.now()): Promise<number> {
    const stored = this.store.listByStatus
      ? await this.store.listByStatus("paused")
      : this.store.list
        ? (await this.store.list()).filter((record) => record.status === "paused")
        : []
    let settled = 0
    for (const record of stored) {
      if (record.pendingStep === null) continue
      const claimed = record.pendingStep.decidedAt !== undefined
      if (!claimed && !this.isPendingExpired(record.pendingStep, nowMs)) continue
      const session = await this.requireSession(record.taskId)
      await this.refresh(session)
      const pending = session.record.pendingStep
      if (pending === null) continue
      const decisionClaimed = pending.decidedAt !== undefined
      if (!decisionClaimed && !this.isPendingExpired(pending, nowMs)) continue
      await this.settlePendingWithoutRun(
        session,
        pending,
        decisionClaimed ? "该审批已处理，未重复执行。" : "审批已过期，本步未执行。",
        decisionClaimed ? "approval:duplicate" : "approval:expired",
      )
      settled += 1
    }
    return settled
  }

  private async requireSession(taskId: string): Promise<SessionState> {
    const cached = this.sessions.get(taskId)
    if (cached) return cached
    const record = await this.store.load(taskId)
    if (!record) throw new Error(`task session not found: ${taskId}`)
    const session: SessionState = {
      record,
      running: false,
      queued: false,
      pauseRequested: false,
      cancelRequested: false,
      closed: false,
    }
    this.sessions.set(taskId, session)
    return session
  }

  /** Replace the cached record with the store's latest version. */
  private async refresh(session: SessionState): Promise<void> {
    const taskId = session.record.taskId
    const fresh = await this.store.load(taskId)
    if (!fresh) {
      this.sessions.delete(taskId)
      throw new Error(`task session not found: ${taskId}`)
    }
    session.record = fresh
  }

  private isPendingExpired(pending: PiTaskPendingStep, nowMs = Date.now()): boolean {
    if (this.approvalTtlMs <= 0) return false
    const requested = Date.parse(pending.requestedAt)
    if (Number.isNaN(requested)) return true
    return nowMs - requested > this.approvalTtlMs
  }

  private async settleCancelBeforeRun(session: SessionState): Promise<PiTaskTurnResult> {
    const reply = "已取消当前轮次，可继续。"
    const snapshot = {
      ...session.record.snapshot,
      lastReply: reply,
      lastTurn: "cancelled" as const,
    }
    if (snapshot.lastError !== undefined) delete snapshot.lastError
    const record: PiTaskSessionRecord = {
      ...session.record,
      status: "idle",
      snapshot,
      pendingStep: null,
      updatedAt: nowIso(),
    }
    await this.save(session, record)
    session.cancelRequested = false
    session.pauseRequested = false
    return {
      taskId: record.taskId,
      status: "idle",
      reply,
      toolCalls: [],
      pendingStep: null,
      traces: ["cancel:before-run"],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
  }

  private async settlePauseBeforeRun(session: SessionState): Promise<PiTaskTurnResult> {
    const reply = "任务已暂停。"
    const snapshot = {
      ...session.record.snapshot,
      lastReply: reply,
      lastTurn: "waiting" as const,
    }
    if (snapshot.lastError !== undefined) delete snapshot.lastError
    const record: PiTaskSessionRecord = {
      ...session.record,
      status: "paused",
      snapshot,
      updatedAt: nowIso(),
    }
    await this.save(session, record)
    session.cancelRequested = false
    session.pauseRequested = false
    return {
      taskId: record.taskId,
      status: "paused",
      reply,
      toolCalls: [],
      pendingStep: record.pendingStep ?? null,
      traces: ["pause:before-run"],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
  }

  /**
   * Settle a pending step that must not run (duplicate claim or expired TTL):
   * persist an error result for it, clear the pending step, and return a
   * result without starting a model turn.
   */
  private async settleLocked(
    session: SessionState,
    pending: PiTaskPendingStep,
    text: string,
    trace: string,
  ): Promise<PiTaskTurnResult> {
    const messages = completeDanglingToolResults(
      replaceToolResult(parseSnapshot(session.record), pending, text, true),
      "等待审批，本步未执行；批准后请重新发起该调用。",
    )
    const snapshot = {
      ...session.record.snapshot,
      messages: cloneMessages(messages),
      lastReply: text,
      lastTurn: "not-executed" as const,
    }
    if (snapshot.lastError !== undefined) delete snapshot.lastError
    const record: PiTaskSessionRecord = {
      ...session.record,
      status: "idle",
      snapshot,
      pendingStep: null,
      updatedAt: nowIso(),
    }
    await this.save(session, record)
    return {
      taskId: record.taskId,
      status: "idle",
      reply: text,
      toolCalls: [],
      pendingStep: null,
      traces: [trace],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
  }

  private async settlePendingWithoutRun(
    session: SessionState,
    pending: PiTaskPendingStep,
    text: string,
    trace: string,
  ): Promise<PiTaskTurnResult> {
    return this.runExclusive(session, () => this.settleLocked(session, pending, text, trace))
  }

  /**
   * 用户拒绝后的终态：写入拒绝结果、清空 pending，并把任务关闭。
   * 不启动模型回合，避免模型继续尝试其它工具触发新的审批。
   */
  private async settleDenied(
    session: SessionState,
    pending: PiTaskPendingStep,
    note?: string,
  ): Promise<PiTaskTurnResult> {
    const trimmed = note?.trim() ?? ""
    const toolText = trimmed ? `用户拒绝执行该操作：${trimmed}` : "用户拒绝执行该操作。"
    const reply = "已拒绝执行，任务已停止。"
    const messages = completeDanglingToolResults(
      replaceToolResult(parseSnapshot(session.record), pending, toolText, true),
      "任务已停止，本步未执行。",
    )
    const snapshot = {
      ...session.record.snapshot,
      messages: cloneMessages(messages),
      lastReply: reply,
      lastTurn: "denied" as const,
    }
    if (snapshot.lastError !== undefined) delete snapshot.lastError
    const record: PiTaskSessionRecord = {
      ...session.record,
      status: "closed",
      snapshot,
      pendingStep: null,
      updatedAt: nowIso(),
    }
    await this.save(session, record)
    return {
      taskId: record.taskId,
      status: "closed",
      reply,
      toolCalls: [],
      pendingStep: null,
      traces: ["approval:denied-closed"],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
  }

  /**
   * Serialize turns per task and across tasks. The flags are set before
   * awaiting the global lock, so a second call cannot slip into the gap
   * between the "already running" check and the turn actually starting.
   */
  private async runExclusive<T>(session: SessionState, run: () => Promise<T>): Promise<T> {
    const taskId = session.record.taskId
    if (session.running || session.queued) {
      throw new PiTaskBusyError(taskId, "already running")
    }
    session.queued = true
    try {
      return await this.lock.run(
        taskId,
        async () => {
          session.queued = false
          // A task closed while waiting for the lock must not consume the lock
          // or run a turn after the holder finishes.
          if (session.closed) throw new Error(`task ${taskId} was closed`)
          session.running = true
          try {
            return await run()
          } finally {
            session.running = false
          }
        },
        session.record.projectId,
      )
    } catch (error) {
      session.queued = false
      throw error
    }
  }

  private toolsFor(cwd: string, record: PiTaskSessionRecord): readonly AgentTool[] {
    const base =
      this.options.tools ??
      createPiNativeTools({
        cwd,
        ...(this.options.spillRetentionMs === undefined
          ? {}
          : { spillRetentionMs: this.options.spillRetentionMs }),
        ...(this.options.bashSandbox === undefined
          ? {}
          : { bashSandbox: this.options.bashSandbox }),
      })
    const capabilities = record.snapshot.capabilities
    const filtered =
      capabilities === undefined
        ? base
        : base.filter((tool) => piToolNamesForCapabilities(capabilities).has(tool.name))
    // Phase 15：工具包只收窄原生工具集合；`skill` 等仍按自己的规则追加。
    const enabledToolNames = this.options.capabilityToolNames?.({
      cwd,
      taskId: record.taskId,
      ...(record.projectId === undefined ? {} : { projectId: record.projectId }),
      restricted: capabilities !== undefined,
    })
    const scoped =
      enabledToolNames === undefined
        ? filtered
        : filtered.filter((tool) => enabledToolNames.includes(tool.name))
    // `skill` 是只读的说明加载工具，不受能力白名单过滤；子代理也能用。
    const withSkills =
      this.options.skills === undefined
        ? scoped
        : [...scoped, createSkillTool(this.options.skills(cwd))]
    const extras =
      this.options.extraTools === undefined
        ? []
        : this.options.extraTools({ cwd, taskId: record.taskId, projectId: record.projectId })
    // Restricted tasks (subagents and plan/read_only modes) only get read-only
    // extra tools; media generation, browser actions and cache cleanup stay on
    // the unrestricted task path.
    const allowedExtras =
      capabilities === undefined
        ? extras
        : extras.filter((tool) => RESTRICTED_EXTRA_TOOL_NAMES.has(tool.name))
    const withExtras = [...withSkills, ...allowedExtras]
    if (this.delegationHandler === null || record.snapshot.parentTaskId !== undefined) {
      return withExtras
    }
    return [...withExtras, makeDelegateTool(record, this.delegationHandler)]
  }

  private async verifyAfterWrite(
    rawToolName: string,
    cwd: string,
    traces: string[],
  ): Promise<VerifyResult | null> {
    if (rawToolName !== "write" && rawToolName !== "edit") return null
    const verifyConfig = this.options.verify?.(cwd)
    if (verifyConfig === null || verifyConfig === undefined) return null
    const result = await runVerify(
      verifyConfig,
      cwd,
      this.options.bashSandbox === undefined ? {} : { sandbox: this.options.bashSandbox },
    )
    traces.push(result.ok ? "verify:ok" : "verify:failed")
    return result
  }

  private buildAgent(session: SessionState, messages: AgentMessage[], traces: string[]): Agent {
    const record = session.record
    const tools = [...this.toolsFor(record.cwd, record)]
    return new Agent({
      initialState: {
        model: this.options.model,
        messages,
        tools,
        ...(messages.length === 0 ? { systemPrompt: record.snapshot.systemPrompt } : {}),
      },
      streamFn: this.streamFn,
      toolExecution: "sequential",
      transformContext: async (current) => {
        try {
          const result = compactTaskMessages(current, {
            maxChars: this.options.contextMaxChars,
          })
          if (result.compacted) {
            const trace = `context:compacted:${result.dropped}`
            if (!traces.includes(trace)) traces.push(trace)
          }
          return result.messages
        } catch (error) {
          this.logger.warn(`[pi-task-runner] ${record.taskId} context compaction failed`, error)
          return current
        }
      },
    })
  }

  private async save(session: SessionState, record: PiTaskSessionRecord): Promise<void> {
    session.record = record
    try {
      await this.store.save(record)
    } catch (error) {
      // Surface the task id and the fact that the turn may have executed but
      // was not persisted, instead of a bare driver error.
      throw new Error(
        `task ${record.taskId}: failed to persist session: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  /**
   * Projects a finished turn into task memory. Failures are logged, never
   * surfaced to the caller: memory is an optimization, not a task dependency.
   */
  private async recordMemory(
    record: PiTaskSessionRecord,
    toolCalls: readonly PiTaskToolCall[],
    reply: string,
    status: PiTaskSessionStatus,
    goal: string,
  ): Promise<void> {
    const memory = this.options.memory
    if (!memory || status === "failed") return
    const changedFiles = changedFilesOf(toolCalls)
    const tests = testResultOf(toolCalls)
    try {
      await memory.recordTaskOutcome({
        taskId: record.taskId,
        projectId: record.projectId,
        goal,
        summary: reply,
        status: "completed",
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        ...(tests === undefined ? {} : { tests }),
        occurredAt: record.updatedAt,
      })
    } catch (error) {
      this.logger.warn(`[pi-task-runner] ${record.taskId} memory projection failed`, error)
    }
  }

  private async runTurn(
    session: SessionState,
    prompt: string,
    opts: TurnOptions,
  ): Promise<PiTaskTurnResult> {
    if (session.record.pendingStep && opts.approved === undefined) {
      throw new Error(`task ${session.record.taskId} is paused; call resume instead of start`)
    }
    // Validate before the in-flight save: spreading a corrupt snapshot would
    // erase the null/missing marker and hide the real corruption.
    const restoredMessages = parseSnapshot(session.record)
    if (session.cancelRequested) return this.settleCancelBeforeRun(session)
    if (session.pauseRequested) return this.settlePauseBeforeRun(session)
    // Persist a durable in-flight state before executing an approved step or
    // calling the model. A crash before the terminal save must be visible to
    // recoverInterruptedRuns(); an in-memory running flag alone cannot do that.
    await this.save(session, {
      ...session.record,
      status: "running",
      snapshot: { ...session.record.snapshot, lastTurn: "pending" },
      updatedAt: nowIso(),
    })
    // A cancel/pause that arrived during the in-flight save above must still
    // win over starting the turn.
    if (session.cancelRequested) return this.settleCancelBeforeRun(session)
    if (session.pauseRequested) return this.settlePauseBeforeRun(session)
    // Repair a transcript left with dangling calls by an earlier crash before
    // rebuilding the Agent, so the model never sees an unanswered tool call.
    let messages = completeDanglingToolResults(restoredMessages, "上一次执行被中断，本步未执行。")
    let pending = session.record.pendingStep
    const traces: string[] = []
    const toolCalls: PiTaskToolCall[] = []
    /** Why the turn stopped without a model-authored reply. */
    let terminationReason: string | undefined
    let integrityBlocked = false

    // Resume: execute/deny the blocked step before rebuilding the Agent so the
    // transcript contains the real tool result exactly once.
    if (pending && opts.approved !== undefined) {
      const tool = this.toolsFor(session.record.cwd, session.record).find(
        (entry) => entry.name === pending?.toolName,
      )
      const started = Date.now()
      if (opts.approved) {
        try {
          const policyCheck = await this.policy.check({
            toolName: pending.toolName,
            args: pending.args,
            cwd: session.record.cwd,
          })
          if ("blocked" in policyCheck && policyCheck.blocked) {
            integrityBlocked = true
            terminationReason ??= policyCheck.reason
            throw new Error(policyCheck.reason)
          }
          if (!tool) throw new Error(`unknown pending tool: ${pending.toolName}`)
          const result = await tool.execute(pending.toolCallId, pending.args, undefined)
          let text = resultText(result)
          if (result.isError !== true) {
            const verified = await this.verifyAfterWrite(
              pending.toolName,
              session.record.cwd,
              traces,
            )
            if (verified !== null && !verified.ok) {
              text = `${text}\n[verify 失败]\n${verified.output}`
            }
          }
          messages = replaceToolResult(messages, pending, text, result.isError === true)
          toolCalls.push({
            toolCallId: pending.toolCallId,
            rawName: pending.toolName,
            normalizedName: normalizePiToolName(pending.toolName),
            args: pending.args,
            ok: result.isError !== true,
            durationMs: Date.now() - started,
            output: text.slice(0, 2_000),
          })
          traces.push(`resume:${pending.toolName}:approved`)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          messages = replaceToolResult(messages, pending, `[error] ${reason}`, true)
          toolCalls.push({
            toolCallId: pending.toolCallId,
            rawName: pending.toolName,
            normalizedName: normalizePiToolName(pending.toolName),
            args: pending.args,
            ok: false,
            durationMs: Date.now() - started,
            reason,
          })
          traces.push(`resume:${pending.toolName}:failed:${reason}`)
        }
      } else {
        const note = opts.approvalNote?.trim()
        const text = note ? `用户拒绝执行该操作：${note}` : "用户拒绝执行该操作。"
        messages = replaceToolResult(messages, pending, text, true)
        traces.push(`resume:${pending.toolName}:denied`)
      }
      pending = null
      messages = completeDanglingToolResults(
        messages,
        "等待审批，本步未执行；批准后请重新发起该调用。",
      )
      traces.push("approval:pending-cleared")
    }

    const beforeCount = messages.length
    let pendingStep: PiTaskPendingStep | undefined
    let approvalRequested = false
    const agent = this.buildAgent(session, messages, traces)
    // End the turn right after a batch that hit an approval gate, so the run
    // pauses deterministically instead of asking the model again.
    agent.finishTurn = async () => (pendingStep === undefined ? undefined : { action: "end" })
    session.activeAgent = agent
    let toolCount = 0
    let toolBudgetExhausted = false
    const startedAt = new Map<string, number>()
    const toolBudgetReason = (): string => {
      const changed = [
        ...new Set([...(session.record.snapshot.changedFiles ?? []), ...changedFilesOf(toolCalls)]),
      ]
      const progress =
        changed.length === 0
          ? `已执行 ${toolCalls.length} 次工具调用，尚未改动文件`
          : `已改动 ${changed.length} 个文件（${changed.slice(0, 5).join("、")}${changed.length > 5 ? " 等" : ""}）`
      return `工具调用额度已用尽（上限 ${this.maxToolCalls} 次）：${progress}；可发送「继续任务」从当前进度接着做。`
    }

    agent.beforeToolCall = async (context) => {
      if (toolCount >= this.maxToolCalls) {
        const reason = `工具调用额度已用尽（上限 ${this.maxToolCalls} 次）`
        toolBudgetExhausted = true
        terminationReason ??= reason
        return { block: true, terminate: true, reason }
      }
      if (approvalRequested) {
        // A later call from the same assistant message must not run before the
        // owner answers the first one.
        traces.push(`approval:deferred:${context.toolCall.name}`)
        return {
          block: true,
          reason: "等待审批，本步未执行；批准后请重新发起该调用。",
        }
      }
      const check = await this.policy.check({
        toolName: context.toolCall.name,
        args: context.args,
        cwd: session.record.cwd,
      })
      if ("blocked" in check && check.blocked) {
        traces.push(`integrity:blocked:${context.toolCall.name}`)
        integrityBlocked = true
        terminationReason ??= check.reason
        return { block: true, terminate: true, reason: check.reason }
      }
      if ("required" in check && check.required) {
        pendingStep = {
          toolCallId: context.toolCall.id,
          toolName: context.toolCall.name,
          args: (context.args ?? {}) as Readonly<Record<string, unknown>>,
          reason: check.reason,
          requestedAt: nowIso(),
        }
        approvalRequested = true
        traces.push(`approval:required:${context.toolCall.name}`)
        return { block: true, terminate: true, reason: check.reason }
      }
      toolCount += 1
      startedAt.set(context.toolCall.id, Date.now())
      return undefined
    }

    agent.afterToolCall = async (context) => {
      const durationMs = Date.now() - (startedAt.get(context.toolCall.id) ?? Date.now())
      const text = resultText(context.result)
      toolCalls.push({
        toolCallId: context.toolCall.id,
        rawName: context.toolCall.name,
        normalizedName: normalizePiToolName(context.toolCall.name),
        args: (context.args ?? {}) as Readonly<Record<string, unknown>>,
        ok: !context.isError,
        durationMs,
        ...(text ? { output: text.slice(0, 2_000) } : {}),
      })
      traces.push(`tool:${context.toolCall.name}:${context.isError ? "error" : "ok"}`)
      const detail = toolTraceDetail(context.toolCall.name, context.args)
      if (detail !== undefined) traces.push(detail)

      const additions: string[] = []
      let verifyFailed = false
      // P14-E：只在 write/edit 批次的最后一个调用后验证一次，避免每条编辑都跑命令。
      if (!context.isError && isLastToolCall(context.assistantMessage, context.toolCall.id)) {
        const verified = await this.verifyAfterWrite(
          context.toolCall.name,
          session.record.cwd,
          traces,
        )
        if (verified !== null && !verified.ok) {
          verifyFailed = true
          additions.push(`\n[verify 失败]\n${verified.output}`)
        }
      }
      // 接近额度上限时提醒模型先落最小改动，避免全部预算耗在探索上。
      const remaining = this.maxToolCalls - toolCount
      const warnWithin = Math.max(1, Math.min(8, Math.ceil(this.maxToolCalls * 0.25)))
      if (remaining > 0 && remaining <= warnWithin) {
        traces.push(`budget:low:${remaining}`)
        additions.push(
          `\n[预算提醒] 工具调用额度还剩 ${remaining} 次：请停止探索，优先用 write/edit 落最小改动并运行必要测试。`,
        )
      }
      if (additions.length === 0) return undefined
      const details = verifyFailed
        ? { ...((context.result.details ?? {}) as Record<string, unknown>), verify: "failed" }
        : context.result.details
      return {
        content: [
          ...context.result.content,
          ...additions.map((entry) => ({ type: "text" as const, text: entry })),
        ],
        ...(details === undefined ? {} : { details }),
        ...(context.isError ? { isError: true } : {}),
      }
    }

    const timeoutMs = opts.timeoutMs
    let timedOut = false
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            terminationReason ??= `任务执行超时（${timeoutMs}ms）`
            agent.abort()
          }, timeoutMs)
        : undefined
    try {
      await agent.prompt(prompt)
    } catch (error) {
      traces.push(`agent:error:${error instanceof Error ? error.message : String(error)}`)
      this.logger.warn(`[pi-task-runner] ${session.record.taskId} turn failed`, error)
    } finally {
      if (timer) clearTimeout(timer)
      session.activeAgent = undefined
    }

    const cancelled = session.cancelRequested
    if (toolBudgetExhausted) terminationReason = toolBudgetReason()
    const pausedByRequest = session.pauseRequested && pendingStep === undefined && !cancelled
    const paused = (pendingStep !== undefined || session.pauseRequested) && !cancelled
    const failed =
      !paused &&
      !cancelled &&
      (Boolean(agent.state.errorMessage) || timedOut || toolBudgetExhausted)
    // 模型偶尔只回一句英文计划（"I'll start by exploring..."）就结束回合，
    // 没有任何工具调用。不能把它当成完成结果推给用户（验收 D6）。
    const draftReply = lastAssistantText(agent.state.messages).trim()
    const planOnly =
      !paused &&
      !cancelled &&
      !failed &&
      !session.closed &&
      toolCalls.length === 0 &&
      isPlanOnlyReply(draftReply)
    const changedSoFar = [
      ...new Set([...(session.record.snapshot.changedFiles ?? []), ...changedFilesOf(toolCalls)]),
    ]
    const hollowDelivery =
      !paused &&
      !cancelled &&
      !failed &&
      !session.closed &&
      !planOnly &&
      isHollowDeliveryReply({
        reply: draftReply,
        toolCallsCount: toolCalls.length,
        changedFilesCount: changedSoFar.length,
        goalContext: taskGoalContext(session.record, prompt),
      })
    const failedFinal = failed || planOnly || integrityBlocked || hollowDelivery
    // close() is final: the record was deleted, so an in-flight turn must not
    // resurrect it with a trailing save.
    const closed = session.closed
    const status: PiTaskSessionStatus = closed
      ? "closed"
      : cancelled
        ? "idle"
        : paused
          ? "paused"
          : failedFinal
            ? "failed"
            : "idle"
    // An aborted batch may leave tool calls without results. Complete them so
    // the persisted transcript is valid and the next turn does not replay them.
    const danglingText = cancelled
      ? "任务已取消，本步未执行。"
      : pendingStep !== undefined
        ? "等待审批，本步未执行；批准后请重新发起该调用。"
        : pausedByRequest
          ? "任务已暂停，本步未执行。"
          : failedFinal
            ? "任务执行失败，本步未执行。"
            : "本步未执行（任务被中断）。"
    const finalMessages = completeDanglingToolResults(agent.state.messages, danglingText)
    // Reason-bearing endings win over an earlier assistant preamble so the
    // owner never receives an empty or stale reply when the turn was blocked.
    const failureReason = timedOut
      ? (terminationReason ?? `任务执行超时（${timeoutMs ?? 0}ms）`)
      : (agent.state.errorMessage ?? terminationReason)
    const reply = closed
      ? "任务已关闭。"
      : cancelled
        ? "已取消当前轮次，可继续。"
        : (pendingStep ? pendingStep.reason : "") ||
          (failedFinal
            ? (failureReason ??
              (planOnly
                ? "模型只给出了执行计划，没有实际执行任何操作；请重试或补充更具体指令。"
                : hollowDelivery
                  ? HOLLOW_DELIVERY_FAILURE_MESSAGE
                  : "任务执行失败"))
            : "") ||
          (pausedByRequest ? "任务已暂停。" : "") ||
          (terminationReason ?? "") ||
          lastAssistantText(finalMessages)
    const changedFiles = [
      ...new Set([...(session.record.snapshot.changedFiles ?? []), ...changedFilesOf(toolCalls)]),
    ]
    const testResult = testResultOf(toolCalls)
    const snapshot: PiTaskSessionSnapshot = {
      ...session.record.snapshot,
      messages: cloneMessages(finalMessages),
      ...(changedFiles.length === 0 ? {} : { changedFiles }),
      lastTrace: traces.slice(-40),
      ...(testResult === undefined ? {} : { tests: testResult }),
      ...(reply.length > 0 ? { lastReply: reply } : {}),
      lastTurn: paused ? "waiting" : failedFinal ? "failed" : cancelled ? "cancelled" : "completed",
      ...(failedFinal ? { lastError: failureReason ?? reply } : { lastError: undefined }),
    }
    const record: PiTaskSessionRecord = {
      ...session.record,
      status,
      snapshot,
      pendingStep: cancelled ? null : (pendingStep ?? null),
      updatedAt: nowIso(),
    }
    if (!closed) await this.save(session, record)

    if (!paused && !closed && !cancelled) {
      const goal =
        record.snapshot.summary?.trim() ||
        (opts.approved === undefined ? prompt.trim() : "") ||
        lastUserText(finalMessages) ||
        record.taskId
      await this.recordMemory(record, toolCalls, reply, status, goal)
    }
    session.cancelRequested = false
    session.pauseRequested = false

    const usage = usageOf(finalMessages.slice(beforeCount))
    return {
      taskId: session.record.taskId,
      status,
      reply,
      toolCalls,
      pendingStep: cancelled ? null : (pendingStep ?? null),
      traces,
      usage,
    }
  }
}

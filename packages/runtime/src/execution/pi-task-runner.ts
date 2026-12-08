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
  PiTaskSessionStatus,
  PiTaskSessionStore,
} from "@butler/ports/core/pi-task-session.js"
import type { TaskMemoryEvent, TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import { createPiNativeTools, type PiBashSandbox } from "./pi-native-tools.js"
import { compactTaskMessages } from "./task-context.js"
import { createPiStreamFn } from "./pi-model.js"
import { DEFAULT_PI_TASK_SYSTEM_PROMPT } from "./pi-task-prompt.js"
import { normalizePiToolName } from "./pi-tool-name-map.js"
import { createSkillTool } from "../skills/skill-tool.js"
import type { SkillRegistry } from "../skills/skill-registry.js"
import { runVerify, type VerifyConfig } from "./write-verify.js"

export { DEFAULT_PI_TASK_SYSTEM_PROMPT }

const DEFAULT_MAX_TOOL_CALLS = 24
const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000
const ALWAYS_APPROVAL_TOOLS = new Set(["write", "edit"])
/** 会提交表单或改变页面状态的浏览器动作。 */
const RISKY_BROWSER_TOOLS = new Set([
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_select_option",
  "browser_handle_dialog",
])
const DESTRUCTIVE_BASH =
  /(^|[\s;&|])(rm|rmdir|unlink|shred|truncate|mv|dd)(\s|$)|-delete\b|\btee\b|\bsed\s+-i\b|\bperl\s+-i\b|(^|[^0-9&])>{1,2}(?!\s*\/dev\/null)/

/** bash is allowed for exploration/tests; destructive commands need approval. */
export function bashNeedsApproval(command: string): boolean {
  return DESTRUCTIVE_BASH.test(command)
}

export type PiApprovalCheck =
  | { readonly required: true; readonly reason: string }
  | { readonly required: false }
  /** Integrity violation: no owner approval may run this operation. */
  | { readonly blocked: true; readonly reason: string }

const TEST_GATING_BYPASS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b[^\n;&|]*(?:\|\||;)\s*(?:true|exit\s+0)\b/i,
  /\bvitest\b[^\n;&|]*(?:\|\||;)\s*true\b/i,
  /\bnode\s+--test\b[^\n;&|]*(?:\|\||;)\s*(?:true|exit\s+0)\b/i,
  /\b(?:rm|rmdir|unlink)\b[^\n;&|]*(?:__tests?__|\.test\.|\.spec\.|tests?\/)/i,
]

/**
 * Deterministic anti-tampering floor for oracle/test integrity. This is not a
 * substitute for project-specific protected paths; it catches unambiguous
 * attempts to make a failing suite succeed or delete its tests.
 */
export function testIntegrityViolation(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null
  const record = args as Record<string, unknown>
  if (toolName === "bash") {
    const command = String(record["command"] ?? "")
    return TEST_GATING_BYPASS.some((pattern) => pattern.test(command))
      ? "为防止掩盖失败，禁止通过忽略测试退出码或删除测试来绕过验收；请修复真实失败。"
      : null
  }
  if (
    toolName !== "write" &&
    toolName !== "edit" &&
    toolName !== "write_file" &&
    toolName !== "edit_file"
  ) {
    return null
  }
  const filePath = String(record["path"] ?? "").replaceAll("\\", "/")
  const content = [record["content"], record["newText"], record["oldText"]]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
  if (
    !/(^|\/)package\.json$/i.test(filePath) &&
    !/(^|\/)(?:vitest|jest)\.config\./i.test(filePath)
  ) {
    return null
  }
  return TEST_GATING_BYPASS.slice(0, 3).some((pattern) => pattern.test(content)) ||
    /"test"\s*:\s*"[^"]*(?:\|\|\s*true|;\s*exit\s+0|--passWithNoTests)/i.test(content)
    ? "为防止篡改验收，禁止把测试脚本改为忽略失败或空测试也通过；请修复真实测试失败。"
    : null
}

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
}

export interface PiApprovalPolicy {
  check(input: {
    readonly toolName: string
    readonly args: unknown
    readonly cwd: string
  }): PiApprovalCheck | Promise<PiApprovalCheck>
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

/**
 * Process-wide turn scheduler: turns of the same project run FIFO, and at most
 * `maxConcurrent` turns run across projects. User-facing admission already
 * rejects over-limit tasks; waiting here only covers internal callers such as
 * task-layer subagents that share their parent's project.
 */
export class GlobalAgentLock {
  private readonly tails = new Map<string, Promise<void>>()
  private readonly slotQueue: (() => void)[] = []
  private activeCount = 0
  private active: string | null = null

  constructor(
    public readonly name = "pi-agent-global",
    private readonly maxConcurrent = 1,
  ) {}

  get activeTaskId(): string | null {
    return this.active
  }

  get queueLength(): number {
    return this.slotQueue.length
  }

  async run<T>(taskId: string, fn: () => Promise<T>, projectId = ""): Promise<T> {
    const key = projectId || "__global__"
    const previous = this.tails.get(key) ?? Promise.resolve()
    let releaseProject: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      releaseProject = resolve
    })
    const tail = previous.then(() => gate)
    this.tails.set(key, tail)
    await previous
    const waitingForSlot = this.acquireSlot()
    if (waitingForSlot !== null) await waitingForSlot
    this.active = taskId
    try {
      return await fn()
    } finally {
      this.active = null
      this.releaseSlot()
      releaseProject()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  private acquireSlot(): Promise<void> | null {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1
      return null
    }
    return new Promise<void>((resolve) => {
      this.slotQueue.push(resolve)
    })
  }

  private releaseSlot(): void {
    const next = this.slotQueue.shift()
    if (next) next()
    else this.activeCount -= 1
  }
}

export class MemoryPiTaskSessionStore implements PiTaskSessionStore {
  private readonly records = new Map<string, PiTaskSessionRecord>()

  async load(taskId: string): Promise<PiTaskSessionRecord | null> {
    return this.records.get(taskId) ?? null
  }

  async save(record: PiTaskSessionRecord): Promise<void> {
    this.records.set(record.taskId, record)
  }

  async delete(taskId: string): Promise<void> {
    this.records.delete(taskId)
  }

  async list(): Promise<readonly PiTaskSessionRecord[]> {
    return [...this.records.values()]
  }
}

export function createDefaultApprovalPolicy(
  env: NodeJS.ProcessEnv = process.env,
): PiApprovalPolicy {
  const mode = (env["BUTLER_V5_PI_APPROVAL"] ?? "").trim().toLowerCase()
  // off | risky（默认）| always
  const browserMode = (env["BUTLER_V5_BROWSER_APPROVAL"] ?? "risky").trim().toLowerCase()
  return {
    check: ({ toolName, args }) => {
      const integrityViolation = testIntegrityViolation(toolName, args)
      if (integrityViolation !== null) return { blocked: true, reason: integrityViolation }
      if (mode === "never") return { required: false }
      if (mode === "always") {
        return { required: true, reason: "该操作需要你确认。" }
      }
      if (browserMode === "always" && toolName.startsWith("browser_")) {
        return { required: true, reason: "浏览器动作需要你确认。" }
      }
      if (ALWAYS_APPROVAL_TOOLS.has(toolName)) {
        return { required: true, reason: "修改文件前需要你确认。" }
      }
      if (toolName === "bash") {
        const command =
          args && typeof args === "object" && "command" in args
            ? String((args as { command?: unknown }).command ?? "")
            : ""
        if (bashNeedsApproval(command)) {
          return { required: true, reason: "命令可能修改或删除文件，需要你确认。" }
        }
      }
      if (browserMode === "risky" && RISKY_BROWSER_TOOLS.has(toolName)) {
        return { required: true, reason: "浏览器动作可能提交表单或改变页面状态，需要你确认。" }
      }
      return { required: false }
    },
  }
}

interface SessionState {
  record: PiTaskSessionRecord
  running: boolean
  /** A turn is waiting for the global lock; a second turn must not queue. */
  queued: boolean
  pauseRequested: boolean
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

const SNAPSHOT_VERSION = 1
const MESSAGE_ROLES = new Set(["system", "user", "assistant", "toolResult"])

function nowIso(): string {
  return new Date().toISOString()
}

function cloneMessages(messages: readonly AgentMessage[]): readonly unknown[] {
  return JSON.parse(JSON.stringify(messages)) as unknown[]
}

/**
 * Validate the persisted transcript before it is handed back to the Agent.
 * A corrupted or newer snapshot must fail loudly; silently resetting the
 * session would drop the conversation and re-run side effects.
 */
function parseSnapshot(record: PiTaskSessionRecord): AgentMessage[] {
  const snapshot = record.snapshot
  if (!snapshot || typeof snapshot !== "object") {
    throw new Error(`task ${record.taskId}: session snapshot is missing`)
  }
  if (snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error(
      `task ${record.taskId}: unsupported session snapshot version ${String(snapshot.version)}`,
    )
  }
  if (!Array.isArray(snapshot.messages)) {
    throw new Error(`task ${record.taskId}: session snapshot messages must be an array`)
  }
  const messages = JSON.parse(JSON.stringify(snapshot.messages)) as unknown[]
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== "object") {
      throw new Error(`task ${record.taskId}: invalid message at index ${index}`)
    }
    const role = (message as { role?: unknown }).role
    if (typeof role !== "string" || !MESSAGE_ROLES.has(role)) {
      throw new Error(
        `task ${record.taskId}: invalid message role at index ${index}: ${String(role)}`,
      )
    }
    if (index === 0 && role !== "system") {
      throw new Error(`task ${record.taskId}: first message must be a system message`)
    }
    if (
      role === "toolResult" &&
      typeof (message as { toolCallId?: unknown }).toolCallId !== "string"
    ) {
      throw new Error(`task ${record.taskId}: tool result at index ${index} has no toolCallId`)
    }
  }
  // pi-agent 在工具集变化时会插入额外的 system 消息声明 delta；
  // 快照允许多个 system 消息，只要求首条是 system。
  return messages as AgentMessage[]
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

/** 判断某个 toolCall 是否是 assistant 消息里最后一个工具调用。 */
function isLastToolCall(
  message: { readonly content: readonly unknown[] },
  toolCallId: string,
): boolean {
  const ids: string[] = []
  for (const block of message.content) {
    const candidate = block as { type?: unknown; id?: unknown }
    if (candidate.type === "toolCall" && typeof candidate.id === "string") ids.push(candidate.id)
  }
  return ids.length > 0 && ids[ids.length - 1] === toolCallId
}

function usageOf(messages: readonly AgentMessage[]): {
  inputTokens: number
  outputTokens: number
  totalTokens: number
} {
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  for (const message of messages) {
    if (message.role !== "assistant") continue
    inputTokens += message.usage.input
    outputTokens += message.usage.output
    totalTokens += message.usage.totalTokens
  }
  return { inputTokens, outputTokens, totalTokens }
}

const TEST_COMMAND_PATTERN =
  /\b(?:vitest|jest|mocha|node\s+--test|pnpm\s+(?:run\s+)?test|npm\s+(?:run\s+)?test|yarn\s+test)\b/

function textOfUser(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(
      (block): block is { type: "text"; text: string } =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("")
}

function changedFilesOf(toolCalls: readonly PiTaskToolCall[]): string[] {
  const files = new Set<string>()
  for (const call of toolCalls) {
    if (!call.ok || (call.rawName !== "write" && call.rawName !== "edit")) continue
    const path = call.args["path"]
    if (typeof path === "string" && path.trim()) files.add(path)
  }
  return [...files]
}

function testResultOf(toolCalls: readonly PiTaskToolCall[]): TaskMemoryEvent["tests"] | undefined {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const call = toolCalls[index]
    if (!call || call.rawName !== "bash") continue
    const command = call.args["command"]
    if (typeof command !== "string" || !TEST_COMMAND_PATTERN.test(command)) continue
    return { command, passed: call.ok }
  }
  return undefined
}

function replaceToolResult(
  messages: readonly AgentMessage[],
  pending: PiTaskPendingStep,
  text: string,
  isError: boolean,
): AgentMessage[] {
  let replaced = false
  const next = messages.map((message) => {
    if (message.role !== "toolResult" || message.toolCallId !== pending.toolCallId) return message
    replaced = true
    return {
      ...message,
      content: [{ type: "text" as const, text }],
      isError,
      timestamp: Date.now(),
    } satisfies AgentMessage
  })
  if (replaced) return next
  return [
    ...next,
    {
      role: "toolResult",
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      content: [{ type: "text", text }],
      isError,
      timestamp: Date.now(),
    } satisfies AgentMessage,
  ]
}

/**
 * Aborting at the approval point means later calls from the same assistant
 * message never run and never get a tool result. Fill them in explicitly so the
 * next model turn sees "not executed" instead of a silently dropped call (and
 * so the transcript stays valid for OpenAI-compatible APIs).
 */
function completeDanglingToolResults(
  messages: readonly AgentMessage[],
  text = "本步未执行。",
): AgentMessage[] {
  let assistantIndex = -1
  let calls: { id: string; name: string }[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== "assistant") continue
    const found: { id: string; name: string }[] = []
    for (const block of message.content) {
      if (block.type === "toolCall") found.push({ id: block.id, name: block.name })
    }
    if (found.length > 0) {
      assistantIndex = index
      calls = found
      break
    }
  }
  if (assistantIndex === -1) return [...messages]

  const answered = new Set(
    messages
      .slice(assistantIndex + 1)
      .filter((message) => message.role === "toolResult")
      .map((message) => message.toolCallId),
  )
  const missing = calls.filter((call) => !answered.has(call.id))
  if (missing.length === 0) return [...messages]

  const synthetic = missing.map(
    (call) =>
      ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text }],
        isError: true,
        timestamp: Date.now(),
      }) satisfies AgentMessage,
  )

  // Results must follow the assistant message that produced the calls. Skip
  // the contiguous results that already belong to this batch and insert the
  // synthetic ones there, never after a later user/assistant message.
  let insertAt = assistantIndex + 1
  while (messages[insertAt]?.role === "toolResult") insertAt += 1
  return [...messages.slice(0, insertAt), ...synthetic, ...messages.slice(insertAt)]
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

  async pause(taskId: string, reason = "用户暂停"): Promise<void> {
    const session = await this.requireSession(taskId)
    session.pauseRequested = true
    session.activeAgent?.abort()
    const record: PiTaskSessionRecord = {
      ...session.record,
      status: "paused",
      snapshot: {
        ...session.record.snapshot,
        messages: session.activeAgent
          ? cloneMessages(session.activeAgent.state.messages)
          : session.record.snapshot.messages,
      },
      updatedAt: nowIso(),
    }
    this.logger.warn(`[pi-task-runner] pause ${taskId}: ${reason}`)
    await this.save(session, record)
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
      const reason = "服务重启中断了该任务；未自动重放已执行操作。请检查工作区后发送新指令继续。"
      const next: PiTaskSessionRecord = {
        ...record,
        status: "failed",
        pendingStep: null,
        updatedAt: nowIso,
        snapshot: {
          ...record.snapshot,
          lastReply: reason,
          lastError: "interrupted_by_restart",
        },
      }
      await this.store.save(next)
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
    const withExtras =
      this.options.extraTools === undefined
        ? withSkills
        : [
            ...withSkills,
            ...this.options.extraTools({ cwd, taskId: record.taskId, projectId: record.projectId }),
          ]
    if (this.delegationHandler === null || record.snapshot.parentTaskId !== undefined) {
      return withExtras
    }
    return [...withExtras, makeDelegateTool(record, this.delegationHandler)]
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
    if (!memory) return
    const changedFiles = changedFilesOf(toolCalls)
    const tests = testResultOf(toolCalls)
    try {
      await memory.recordTaskOutcome({
        taskId: record.taskId,
        projectId: record.projectId,
        goal,
        summary: reply,
        status: status === "failed" ? "failed" : "completed",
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
    session.pauseRequested = false
    // Repair a transcript left with dangling calls by an earlier crash before
    // rebuilding the Agent, so the model never sees an unanswered tool call.
    let messages = completeDanglingToolResults(
      parseSnapshot(session.record),
      "上一次执行被中断，本步未执行。",
    )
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
          const text = resultText(result)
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
    const startedAt = new Map<string, number>()

    agent.beforeToolCall = async (context) => {
      if (toolCount >= this.maxToolCalls) {
        const reason = `工具调用额度已用尽（上限 ${this.maxToolCalls} 次）`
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

      // P14-E：只在 write/edit 批次的最后一个调用后验证一次，避免每条编辑都跑命令。
      const normalized = normalizePiToolName(context.toolCall.name)
      if (
        !context.isError &&
        (normalized === "write" || normalized === "edit") &&
        isLastToolCall(context.assistantMessage, context.toolCall.id)
      ) {
        const verifyConfig = this.options.verify?.(session.record.cwd)
        if (verifyConfig !== null && verifyConfig !== undefined) {
          const result = await runVerify(verifyConfig, session.record.cwd)
          if (!result.ok) {
            traces.push("verify:failed")
            return {
              content: [
                ...context.result.content,
                { type: "text" as const, text: `\n[verify 失败]\n${result.output}` },
              ],
              details: {
                ...((context.result.details ?? {}) as Record<string, unknown>),
                verify: "failed",
              },
              isError: false,
            }
          }
          traces.push("verify:ok")
        }
      }
      return undefined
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

    const pausedByRequest = session.pauseRequested && pendingStep === undefined
    const paused = pendingStep !== undefined || session.pauseRequested
    const failed = !paused && (Boolean(agent.state.errorMessage) || timedOut)
    // 模型偶尔只回一句英文计划（"I'll start by exploring..."）就结束回合，
    // 没有任何工具调用。不能把它当成完成结果推给用户（验收 D6）。
    const draftReply = lastAssistantText(agent.state.messages).trim()
    const planOnly =
      !paused &&
      !failed &&
      !session.closed &&
      toolCalls.length === 0 &&
      /^(?:I'll|I will|Let me|I'm going to|I am going to|First,? I(?:'ll| will))\b/i.test(
        draftReply,
      )
    const failedFinal = failed || planOnly || integrityBlocked
    // close() is final: the record was deleted, so an in-flight turn must not
    // resurrect it with a trailing save.
    const closed = session.closed
    const status: PiTaskSessionStatus = closed
      ? "closed"
      : paused
        ? "paused"
        : failedFinal
          ? "failed"
          : "idle"
    // An aborted batch may leave tool calls without results. Complete them so
    // the persisted transcript is valid and the next turn does not replay them.
    const danglingText =
      pendingStep !== undefined
        ? "等待审批，本步未执行；批准后请重新发起该调用。"
        : pausedByRequest
          ? "任务已暂停，本步未执行。"
          : failedFinal
            ? "任务执行失败，本步未执行。"
            : "本步未执行（任务被中断）。"
    const finalMessages = completeDanglingToolResults(agent.state.messages, danglingText)
    // Reason-bearing endings win over an earlier assistant preamble so the
    // owner never receives an empty or stale reply when the turn was blocked.
    const reply = closed
      ? "任务已关闭。"
      : (pendingStep ? pendingStep.reason : "") ||
        (failedFinal
          ? (agent.state.errorMessage ??
            terminationReason ??
            (planOnly
              ? "模型只给出了执行计划，没有实际执行任何操作；请重试或补充更具体的指令。"
              : "任务执行失败"))
          : "") ||
        (pausedByRequest ? "任务已暂停。" : "") ||
        (terminationReason ?? "") ||
        lastAssistantText(finalMessages)
    const changedFiles = [
      ...new Set([...(session.record.snapshot.changedFiles ?? []), ...changedFilesOf(toolCalls)]),
    ]
    const snapshot: {
      version: 1
      systemPrompt: string
      summary?: string
      messages: readonly unknown[]
      lastReply?: string
      lastError?: string
      conversationId?: string
      changedFiles?: readonly string[]
    } = {
      ...session.record.snapshot,
      messages: cloneMessages(finalMessages),
      ...(changedFiles.length === 0 ? {} : { changedFiles }),
    }
    if (reply.length > 0) snapshot.lastReply = reply
    if (failedFinal) snapshot.lastError = agent.state.errorMessage ?? reply
    else delete snapshot.lastError
    const record: PiTaskSessionRecord = {
      ...session.record,
      status,
      snapshot,
      pendingStep: pendingStep ?? null,
      updatedAt: nowIso(),
    }
    if (!closed) await this.save(session, record)

    if (!paused && !closed) {
      const goal =
        record.snapshot.summary?.trim() ||
        (opts.approved === undefined ? prompt.trim() : "") ||
        lastUserText(finalMessages) ||
        record.taskId
      await this.recordMemory(record, toolCalls, reply, status, goal)
    }

    const usage = usageOf(finalMessages.slice(beforeCount))
    return {
      taskId: session.record.taskId,
      status,
      reply,
      toolCalls,
      pendingStep: pendingStep ?? null,
      traces,
      usage,
    }
  }
}

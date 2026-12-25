/**
 * Minimal Butler Runtime.
 *
 * Two channels share one transcript:
 *   - rule channel: deterministic commands answered without a model call;
 *   - agent channel: a small tool loop over the injected model port.
 *
 * The butler never touches the task layer's internals: work is dispatched
 * through `ButlerTaskPort`, and finished sessions are projected through
 * `ButlerMemoryPort` instead of being written to a memory store directly.
 */
import type {
  ButlerMemoryFact,
  ButlerMemoryPort,
  ButlerSessionSummaryEvent,
} from "@butler/ports/core/butler-memory.js"
import type {
  ButlerContentPart,
  ButlerMessage,
  ButlerSessionRecord,
  ButlerSessionStore,
  ButlerToolCall,
} from "@butler/ports/core/butler-session.js"
import {
  ButlerTaskAdmissionError,
  type ButlerTaskPort,
  type ButlerTaskRef,
} from "@butler/ports/core/butler-task.js"
import {
  ZERO_USAGE,
  type ButlerModelPort,
  type ButlerModelReply,
  type ButlerTokenUsage,
  type ButlerToolSpec,
} from "./model-port.js"
import { matchApprovalWord, matchButlerRule, type ButlerRuleAction } from "./rule-router.js"
import {
  buildSystemPrompt,
  describeCapabilityCatalog,
  oneLineSummary,
  type PromptBuildResult,
} from "./prompt-builder.js"
import {
  buildIdempotencyKey,
  resolveButlerDecision,
  type ButlerDecision,
} from "./butler-decision.js"
import {
  approvalDecisionText,
  buildApprovalNotice,
  continueTaskOutcome,
  taskResultBlock,
} from "./approval-notice.js"
import type { ButlerApprovalNotice } from "./approval-notice.js"
import type { ButlerApprovalResult } from "./approval-result.js"
import { finalizeReplyForChannel, taskStatusLabel } from "./presentation.js"
import { MemoryButlerSessionStore } from "./session-store.js"
import {
  ERROR_CODES,
  formatFailureEnvelope,
  resolveErrorCode,
  type TraceErrorCode,
} from "@butler/domain/observability/error-codes.js"
import {
  MEMORY_LLM_INTAKE_SYSTEM_PROMPT,
  parseMemoryIntakeLlmJson,
} from "@butler/domain/knowledge/memory-llm-intake.js"
import { logTurnTraces } from "./turn-trace-log.js"
import {
  createHookRunner,
  createPreTurnHook,
  type ButlerHook,
  type ButlerHookContext,
  type ButlerToolCallView,
  type HookRunner,
  type PreTurnFn,
} from "./hooks.js"
import { ButlerRunGuard } from "./run-guard.js"
import {
  ToolCallLedger,
  createToolGateway,
  stableToolArgs,
  type ToolGateway,
} from "./tool-gateway.js"
import { buildButlerToolSpecs, resolveToolSideEffect } from "./tool-descriptor.js"
import { isReadOnlyButlerTool } from "./read-only-tools.js"
import { ButlerRetrieval } from "./retrieval.js"
import {
  compactSession,
  foldTurnsForBudget,
  toWindowOptions,
  type ContextWindowOptions,
} from "./context-window.js"

const DEFAULT_MAX_ITERATIONS = 5
/** 最后一轮的系统提示：逼模型收口成文本，别再调工具。 */
const FINAL_ITERATION_NUDGE =
  "这是本轮的最后一轮：不要再调用工具，请直接给出结论，并说明已经完成的操作。"
const DEFAULT_MAX_TOOL_CALLS = 8
const DEFAULT_SUMMARY_EVERY_MESSAGES = 20
const MAX_TRANSCRIPT_CHARS = 6_000

/** 工具分发结果：`background` 表示任务已在后台运行，主循环应直接回执。 */
interface ButlerToolOutcome {
  output: string
  taskId?: string
  failed?: boolean
  decision?: ButlerDecision
  background?: boolean
}

/** `/undo` boundary: the task layer owns file edits and has no undo stack. */
const UNDO_BOUNDARY_TEXT =
  "管家的文件改动由任务层执行，暂不支持自动撤销。可以先用「状态」查看任务结果；需要回滚时，在项目目录用 git diff 确认改动后手工处理。"

const SUMMARY_PROMPT = [
  "你是管家会话复盘助手。阅读会话记录，只输出 JSON（不要 markdown 代码块）：",
  '{"summary":"一句话概括本次会话","profile":{"displayName":"","communicationStyle":"","preferences":[],"commitments":[]},',
  '"facts":[{"kind":"preference|relationship|commitment|convention|note","title":"","text":""}]}',
  "只保留长期有效、以后仍会用到的信息；一次性任务细节不要写进 facts。",
  "没有把握的字段可以省略或用空字符串。",
].join("\n")

const MEMORY_FACT_KINDS = new Set([
  "preference",
  "relationship",
  "commitment",
  "convention",
  "note",
])

/** Phase 1：失败事件交给频道层记录问题编号（运行时不能直接写库）。 */
export interface ButlerIncident {
  readonly stage: "tool" | "llm"
  readonly errorCode: TraceErrorCode
  readonly conversationId: string
  readonly userId: string
  readonly messageId?: string
  readonly projectId?: string
  readonly toolName?: string
  readonly summary: string
  readonly parameterKeys?: readonly string[]
}

export interface ButlerTurnInput {
  readonly conversationId: string
  readonly userId: string
  readonly projectId?: string
  /**
   * `true` when the channel owns the project (e.g. 微信 active project).
   * The channel value then wins over a stale project stored on the session,
   * because conversation ids change with the project and old sessions resurface.
   */
  readonly projectAuthoritative?: boolean
  readonly content: string
  /**
   * 当轮多模态内容（入站图片直通）。只是内存态：`content` 仍带纯文本摘要，
   * 会话持久化前会剥离内容块，避免 base64 落库。
   */
  readonly contentParts?: readonly ButlerContentPart[]
  /** Task awaiting approval; enables the 确认 / 拒绝 rules. */
  readonly activeTaskId?: string
  /** Inbound message id; the idempotency key for task dispatch. */
  readonly messageId?: string
  /** 本次运行的工具白名单；未提供表示不限制（越权调用会被拒绝）。 */
  readonly allowedTools?: readonly string[]
  /**
   * M4 shadow mode: run the decision path without writes, task creation or
   * notifications. Only read-only tools may touch the task port.
   */
  readonly dryRun?: boolean
}

export interface ButlerTurnResult {
  readonly reply: string
  readonly route: "rule" | "agent"
  readonly rule?: string
  readonly taskId?: string
  /** Structured routing conclusion, when one was reached. */
  readonly decision?: ButlerDecision
  readonly traces: readonly string[]
  readonly usage: ButlerTokenUsage
}

/**
 * Channel-owned tool exposed to the butler agent for one turn (e.g. MCP tools
 * or `send_wechat_file`). The executor receives the turn input so per-owner
 * context (userId, conversationId) is available without storing it globally.
 */
/** 工具入参统一为只读的字符串键字典。 */
type ToolArgs = Readonly<Record<string, unknown>>

export interface ButlerExtraTool {
  readonly spec: ButlerToolSpec
  execute(args: ToolArgs, input: ButlerTurnInput, signal?: AbortSignal): Promise<string>
}

export interface ButlerRuntimeOptions {
  readonly model: ButlerModelPort
  readonly tasks?: ButlerTaskPort
  /** 审批恢复后任务结束的通知（推送/WS）；失败不得影响审批回复。 */
  readonly onApprovalSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  /** Host procedure advancement; failures must be visible in the approval reply. */
  readonly onProcedureSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  /** Per-turn extra tools (MCP read-only allowlist, file sending). */
  readonly extraTools?: (input: ButlerTurnInput) => readonly ButlerExtraTool[]
  /**
   * Channel-level commands and shortcuts. The composition root injects them
   * so the channel entry stays protocol-only; the butler runs them first.
   */
  readonly preTurn?: (input: ButlerTurnInput) => Promise<ButlerTurnResult | null>
  readonly memory?: ButlerMemoryPort
  readonly store?: ButlerSessionStore
  readonly systemPrompt?: string
  /** 渠道 profile 摘要（长度上限、媒体能力），作为 S1 的一部分。 */
  readonly channelProfile?: string
  /** P14-C: 按项目解析提示词覆盖；undefined 时回退 systemPrompt / 默认值。 */
  readonly resolveSystemPrompt?: (projectId: string | undefined) => string | undefined
  readonly maxIterations?: number
  readonly maxToolCalls?: number
  readonly recallLimit?: number
  /** Messages accumulated before an automatic memory projection; 0 disables. */
  readonly summaryEveryMessages?: number
  /** Use structured memory LLM intake prompt (domain MEMORY_LLM_INTAKE_SYSTEM_PROMPT). */
  readonly memoryLlmIntakeEnabled?: boolean
  /** E3：同一会话两次自动投影的最小间隔（毫秒）；0 表示不节流。 */
  readonly summaryMinIntervalMs?: number
  /** Raw turns kept verbatim; older turns fold into the rolling summary. */
  readonly windowTurns?: number
  readonly maxSummaryChars?: number
  /** Hard cap on transcript chars sent to the model per turn. */
  readonly maxPromptChars?: number
  /** Recall cache TTL; 0 disables caching. */
  readonly recallCacheTtlMs?: number
  /** Normalizes an owner-supplied project name; `null` means unknown. */
  readonly resolveProjectName?: (raw: string) => string | null
  /** 项目工作区根目录；没有绑定时只读文件工具不可用。 */
  readonly resolveWorkspaceRoot?: (projectId: string | undefined) => string | undefined
  /** 额外 hook；内置 `preTurn` 作为最后一个 beforeTurn hook 执行。 */
  readonly hooks?: readonly ButlerHook[]
  readonly hookTimeoutMs?: number
  /** 传 false 关闭并发/重放守卫（测试或单轮脚本用）。 */
  readonly runGuard?: ButlerRunGuard | false
  readonly toolTimeoutMs?: number
  readonly toolOutputBudgetChars?: number
  /** 文档 / 项目知识检索；未注入时对应工具返回“未接入”。 */
  readonly knowledgeRecall?: {
    readonly document?: (query: string, limit: number) => Promise<readonly string[]>
    readonly projectKnowledge?: (query: string, limit: number) => Promise<readonly string[]>
  }
  /**
   * Q3：显式记忆写候选。返回候选编号；`duplicate` 表示命中相似记忆，
   * 由调用方拼回复。未注入时候选写入不可用。
   */
  readonly stageMemory?: (input: {
    readonly userId: string
    readonly conversationId: string
    readonly text: string
    readonly projectId?: string
  }) => Promise<{ readonly id: string } | { readonly duplicate: string } | null>
  readonly clock?: () => string
  readonly logger?: { info?(message: string): void; warn(message: string, extra?: unknown): void }
  /** Phase 1：失败时上报，由频道层生成问题编号并落库；返回编号用于回复。 */
  readonly onIncident?: (
    input: ButlerIncident,
  ) => string | null | void | Promise<string | null | void>
}

export interface ButlerSummarizeOptions {
  readonly now?: string
}

interface RuleOutcome {
  readonly reply: string
  readonly taskId?: string
}

/** 持久化前剥离当轮多模态内容，避免 base64 进入会话存储。 */
function stripContentParts(message: ButlerMessage): ButlerMessage {
  if (message.contentParts === undefined) return message
  const { contentParts: _ignored, ...rest } = message
  return rest
}

export class ButlerRuntime {
  private readonly store: ButlerSessionStore
  private readonly sessions = new Map<string, ButlerSessionRecord>()
  private readonly summaryMarks = new Map<string, number>()
  private readonly retrieval: ButlerRetrieval
  /** E3：上次投影完成时间（ms），用于同会话写入节流。 */
  private readonly lastSummaryAt = new Map<string, number>()
  private readonly clock: () => string
  private readonly hooks: HookRunner
  private readonly guard: ButlerRunGuard | null
  private readonly gateway: ToolGateway
  private readonly logger: {
    info?(message: string): void
    warn(message: string, extra?: unknown): void
  }

  constructor(private readonly options: ButlerRuntimeOptions) {
    this.store = options.store ?? new MemoryButlerSessionStore()
    this.clock = options.clock ?? (() => new Date().toISOString())
    this.retrieval = new ButlerRetrieval({
      store: this.store,
      ...(options.memory === undefined ? {} : { memory: options.memory }),
      ...(options.tasks === undefined ? {} : { tasks: options.tasks }),
      ...(options.recallLimit === undefined ? {} : { recallLimit: options.recallLimit }),
      ...(options.recallCacheTtlMs === undefined
        ? {}
        : { recallCacheTtlMs: options.recallCacheTtlMs }),
      ...(options.resolveWorkspaceRoot === undefined
        ? {}
        : { resolveWorkspaceRoot: options.resolveWorkspaceRoot }),
      ...(options.knowledgeRecall === undefined
        ? {}
        : { knowledgeRecall: options.knowledgeRecall }),
      clock: this.clock,
      logger: { warn: (message, extra) => this.logger.warn(message, extra) },
      complete: (request) =>
        options.model.complete({
          messages: request.messages,
          ...(request.context === undefined ? {} : { context: request.context }),
        }),
    })
    this.logger = options.logger ?? {
      warn: (message, extra) => {
        // eslint-disable-next-line no-console -- operator-facing warning
        console.warn(message, extra ?? "")
      },
    }
    this.guard = options.runGuard === false ? null : (options.runGuard ?? new ButlerRunGuard())
    this.gateway = createToolGateway({
      ...(options.toolTimeoutMs === undefined ? {} : { timeoutMs: options.toolTimeoutMs }),
      ...(options.toolOutputBudgetChars === undefined
        ? {}
        : { outputBudgetChars: options.toolOutputBudgetChars }),
    })
    // 外部 hook 先跑；内置 preTurn 放最后，保持渠道命令原有优先级。
    const preTurnHook = createPreTurnHook(options.preTurn as PreTurnFn | undefined)
    this.hooks = createHookRunner(
      [...(options.hooks ?? []), ...(preTurnHook === null ? [] : [preTurnHook])],
      options.hookTimeoutMs === undefined ? {} : { timeoutMs: options.hookTimeoutMs },
    )
  }

  async handle(input: ButlerTurnInput): Promise<ButlerTurnResult> {
    const guarded = this.guard?.beginTurn({
      conversationId: input.conversationId,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    }) ?? { kind: "start" as const, lease: { complete: () => {}, abort: () => {} } }
    if (guarded.kind !== "start") {
      return {
        reply: finalizeReplyForChannel(guarded.reply),
        route: "rule",
        rule: `run-${guarded.kind}`,
        traces: [...guarded.traces],
        usage: ZERO_USAGE,
      }
    }
    try {
      const result = await this.handleTurn(input)
      const hookTraces: string[] = []
      const ctx = this.hookContext(input, hookTraces)
      const rewritten = await this.hooks.runAfterTurn(ctx, { reply: result.reply })
      await this.hooks.notifyAfterRoute(ctx, {
        route: result.route,
        ...(result.rule === undefined ? {} : { rule: result.rule }),
      })
      const final: ButlerTurnResult =
        rewritten.reply === result.reply
          ? result
          : { ...result, reply: finalizeReplyForChannel(rewritten.reply) }
      guarded.lease.complete(final.reply)
      return hookTraces.length === 0
        ? final
        : { ...final, traces: [...final.traces, ...hookTraces] }
    } catch (error) {
      guarded.lease.abort()
      throw error
    }
  }

  /** 构造 hook 上下文；`traces` 由调用方持有，hook 追加的 trace 会回流。 */
  private hookContext(
    input: ButlerTurnInput,
    traces: string[],
    projectId?: string,
  ): ButlerHookContext {
    const effectiveProjectId = projectId ?? input.projectId
    return {
      conversationId: input.conversationId,
      userId: input.userId,
      ...(effectiveProjectId === undefined ? {} : { projectId: effectiveProjectId }),
      content: input.content,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      input,
      traces,
    }
  }

  private async handleTurn(input: ButlerTurnInput): Promise<ButlerTurnResult> {
    const now = this.clock()
    const loaded = await this.loadSession(input)
    let session = compactSession(loaded, this.contextWindowOptions(), now)
    // 渠道拥有项目时（微信 active project），每轮以渠道值为准；会话里可能
    // 残留上一次切换前的项目（conversationId 随项目变化，旧会话会被复用）。
    const channelOwnsProject = input.projectAuthoritative === true && input.projectId !== undefined
    if (channelOwnsProject && session.projectId !== input.projectId) {
      session = { ...session, projectId: input.projectId }
    }
    const effectiveProjectId = channelOwnsProject
      ? input.projectId
      : (session.projectId ?? input.projectId)
    const traces: string[] = []
    const userMessage: ButlerMessage = {
      role: "user",
      content: input.content,
      ...(input.contentParts === undefined || input.contentParts.length === 0
        ? {}
        : { contentParts: input.contentParts }),
    }
    const veto = await this.hooks.runBeforeTurn(this.hookContext(input, traces, effectiveProjectId))
    if (veto) {
      const reply = finalizeReplyForChannel(veto.reply)
      traces.push(...(veto.traces ?? []))
      if (veto.rule !== undefined) traces.push(`hook:${veto.rule}`)
      await this.safePersist(
        session,
        [userMessage, { role: "assistant", content: reply }],
        now,
        traces,
        input.dryRun === true,
      )
      return {
        reply,
        route: "rule",
        rule: veto.rule ?? "hook",
        traces,
        usage: ZERO_USAGE,
      }
    }
    const rule = matchButlerRule({
      content: input.content,
      ...(input.activeTaskId === undefined ? {} : { activeTaskId: input.activeTaskId }),
    })
    const resolvedRule = rule ?? (await this.resolveApprovalRule(input))

    if (resolvedRule) {
      let outcome: RuleOutcome
      try {
        if (resolvedRule.kind === "project") {
          const switched = this.applyProjectRule(resolvedRule, session, effectiveProjectId)
          session = switched.session
          outcome = { reply: switched.reply }
        } else {
          outcome = await this.applyRule(resolvedRule, input, session, effectiveProjectId)
        }
      } catch (error) {
        traces.push("rule:error")
        this.logger.warn(`[butler] rule ${resolvedRule.name} failed`, error)
        outcome = {
          reply: describeTaskAdmissionError(error) ?? "这个操作暂时没完成，请稍后再试。",
        }
      }
      const reply = finalizeReplyForChannel(outcome.reply)
      traces.push(`rule:${resolvedRule.name}`)
      await this.safePersist(
        session,
        [userMessage, { role: "assistant", content: reply }],
        now,
        traces,
        input.dryRun === true,
      )
      return {
        reply,
        route: "rule",
        rule: resolvedRule.name,
        ...(outcome.taskId === undefined ? {} : { taskId: outcome.taskId }),
        traces,
        usage: ZERO_USAGE,
      }
    }

    return this.finish(await this.runAgent(session, input, userMessage, traces, now))
  }

  /** Single text exit: sanitize, guarantee non-empty, cap length. */
  private finish(result: ButlerTurnResult): ButlerTurnResult {
    return { ...result, reply: finalizeReplyForChannel(result.reply) }
  }

  /**
   * Projects a finished session into user memory. Unusable model JSON falls
   * back to a deterministic summary so memory never silently loses a session.
   */
  async summarize(
    conversationId: string,
    options: ButlerSummarizeOptions = {},
  ): Promise<ButlerSessionSummaryEvent | null> {
    const session = this.sessions.get(conversationId) ?? (await this.store.load(conversationId))
    if (!session) return null
    const transcript = transcriptOf(session)
    if (!transcript) return null

    const occurredAt = options.now ?? this.clock()
    const parsed = await this.extractSummary(transcript)
    // 摘要模型调用期间用户可能继续发消息；必须合并最新会话，避免旧快照覆盖新消息。
    const latest = this.sessions.get(conversationId) ?? (await this.store.load(conversationId))
    if (!latest) {
      this.retrieval.clearCache()
      return null
    }
    const event: ButlerSessionSummaryEvent = {
      userId: latest.userId,
      sessionId: latest.conversationId,
      summary: parsed.summary,
      ...(parsed.profile === undefined ? {} : { profile: parsed.profile }),
      ...(parsed.facts === undefined ? {} : { facts: parsed.facts }),
      ...(parsed.structuredProposals === undefined
        ? {}
        : { structuredProposals: parsed.structuredProposals }),
      occurredAt,
    }

    if (this.options.memory) {
      try {
        await this.options.memory.recordSessionSummary(event)
      } catch (error) {
        this.logger.warn(`[butler] ${conversationId} memory projection failed`, error)
      }
    }

    const updatedAt = latest.updatedAt > occurredAt ? latest.updatedAt : occurredAt
    const merged: ButlerSessionRecord = { ...latest, summary: event.summary, updatedAt }
    await this.store.save(merged)
    if (this.sessions.has(conversationId)) {
      this.sessions.set(conversationId, merged)
    }
    // Projected memory changed; cached recall blocks are stale.
    this.retrieval.clearCache()
    return event
  }

  /** Projects the session when enough messages accumulated; safe to fire-and-forget. */
  async summarizeIfDue(conversationId: string): Promise<ButlerSessionSummaryEvent | null> {
    const every = this.options.summaryEveryMessages ?? DEFAULT_SUMMARY_EVERY_MESSAGES
    if (every <= 0) return null
    // E3：同会话写入节流——短时间内的重复投影只会制造重复事实。
    const interval = this.options.summaryMinIntervalMs ?? 0
    if (interval > 0) {
      const last = this.lastSummaryAt.get(conversationId)
      if (last !== undefined && Date.parse(this.clock()) - last < interval) return null
    }
    const session = this.sessions.get(conversationId) ?? (await this.store.load(conversationId))
    if (!session) return null
    const mark = this.summaryMarks.get(conversationId) ?? 0
    if (session.messages.length - mark < every) return null
    this.summaryMarks.set(conversationId, session.messages.length)
    try {
      const event = await this.summarize(conversationId)
      if (event !== null) this.lastSummaryAt.set(conversationId, Date.parse(this.clock()))
      return event
    } catch (error) {
      this.logger.warn(`[butler] ${conversationId} automatic summary failed`, error)
      return null
    }
  }

  async forgetSession(conversationId: string): Promise<void> {
    this.sessions.delete(conversationId)
    this.retrieval.clearCache()
    await this.store.delete(conversationId)
  }

  /** Notice a transport renders when a task is waiting for approval. */
  async approvalNotice(taskId: string): Promise<ButlerApprovalNotice | null> {
    const tasks = this.options.tasks
    if (!tasks) return null
    const task = await tasks.status(taskId)
    return task ? buildApprovalNotice(task) : null
  }

  /**
   * P13-C：任务审批单一转发。卡片按钮与文字「确认/拒绝」共用此路径，
   * 统一 not-found/forbidden/duplicate/expired/approved/denied/error 七种结果。
   */
  private async forwardTaskApproval(input: {
    readonly taskId: string
    readonly approved: boolean
    readonly conversationId: string
    readonly projectId?: string
    /** Owner id; lets an approval survive a project switch. */
    readonly userId?: string
    /** 规则路径保留旧的 duplicate 探测；卡片路径不重复调用 approve。 */
    readonly probeDuplicate?: boolean
  }): Promise<ButlerApprovalResult> {
    const tasks = this.options.tasks
    if (!tasks?.approve) {
      return { kind: "error", reply: "任务层尚未接入，暂时无法处理审批。" }
    }
    let current: ButlerTaskRef | null
    try {
      current = await tasks.status(input.taskId)
    } catch (error) {
      this.logger.warn(`[butler] ${input.conversationId} task lookup failed`, error)
      return { kind: "error", reply: "任务操作暂时失败，请稍后再试。" }
    }
    if (!current) {
      return { kind: "not-found", reply: `没有找到任务 ${input.taskId}。` }
    }
    if (!taskBelongsToConversation(current, input.conversationId, input.projectId, input.userId)) {
      return { kind: "forbidden", reply: `任务 ${input.taskId} 不属于当前会话，无法操作。` }
    }
    if (current.status !== "paused" || current.pending === undefined) {
      // 规则路径保留旧的 duplicate 探测；卡片路径直接按已处理返回。
      if (input.probeDuplicate === true && current.status !== "paused") {
        try {
          const duplicate = await tasks.approve(input.taskId, input.approved)
          if (duplicate?.approvalOutcome === "duplicate") {
            return { kind: "duplicate", task: duplicate, reply: "该审批已处理，未重复执行。" }
          }
        } catch {
          // 状态已不是 paused，不把内部错误暴露给 owner。
        }
      }
      return {
        kind: "duplicate",
        task: current,
        reply: `任务 ${input.taskId} 当前没有等待确认的步骤（可能已处理）；如任务已暂停，可发送「继续」或「重试」恢复。`,
      }
    }

    let task: ButlerTaskRef | null
    try {
      task = await tasks.approve(input.taskId, input.approved)
    } catch (error) {
      this.logger.warn(`[butler] ${input.conversationId} approval failed`, error)
      return {
        kind: "error",
        reply: describeTaskAdmissionError(error) ?? "审批暂时没提交成功，请稍后再试。",
      }
    }
    if (!task) {
      return { kind: "not-found", reply: `任务 ${input.taskId} 当前不在等待审批。` }
    }
    if (task.approvalOutcome === "expired") {
      return { kind: "expired", task, reply: "审批已过期，本步未执行。" }
    }
    if (task.approvalOutcome === "duplicate") {
      return { kind: "duplicate", task, reply: "该审批已处理，未重复执行。" }
    }
    let procedureSyncFailed = false
    // pi 任务成功结束后状态是 idle（拒绝终止用 closed）。
    if (task.status !== "paused" && task.status !== "running") {
      if (input.approved && task.approvalOutcome === "approved") {
        try {
          await this.options.onProcedureSettled?.(task)
        } catch {
          procedureSyncFailed = true
        }
      }
      try {
        await this.options.onApprovalSettled?.(task)
      } catch {
        // 通知失败不影响审批结果
      }
    }
    const detail = taskResultBlock(task)
    const notice = buildApprovalNotice(task)
    const decision = approvalDecisionText(input.approved, task.taskId, notice)
    const syncWarning = procedureSyncFailed
      ? "\n\n注意：任务执行已结束，但待办步骤同步失败，请查看任务列表。"
      : ""
    const reply = notice ? `${decision}${detail}\n\n${notice.text}` : `${decision}${detail}`
    return { kind: input.approved ? "approved" : "denied", task, reply: `${reply}${syncWarning}` }
  }

  /**
   * Card callback entry: the WeChat adapter parses a button payload into
   * `{taskId, approved}` and calls this instead of going through the model.
   */
  async handleApprovalCallback(input: {
    readonly conversationId: string
    readonly userId: string
    readonly taskId: string
    readonly approved: boolean
  }): Promise<ButlerTurnResult> {
    const now = this.clock()
    const loaded = await this.loadSession(input)
    const session = compactSession(loaded, this.contextWindowOptions(), now)
    const traces = [`approval-card:${input.approved ? "approve" : "reject"}`]
    const userMessage: ButlerMessage = {
      role: "user",
      content: input.approved ? "确认" : "拒绝",
    }
    const result = await this.forwardTaskApproval({
      taskId: input.taskId,
      approved: input.approved,
      conversationId: input.conversationId,
      userId: input.userId,
      ...(session.projectId === undefined ? {} : { projectId: session.projectId }),
    })
    const reply = finalizeReplyForChannel(result.reply)
    await this.safePersist(
      session,
      [userMessage, { role: "assistant", content: reply }],
      now,
      traces,
    )
    return {
      reply,
      route: "rule",
      rule: "approval-card",
      ...(result.task === undefined ? {} : { taskId: result.task.taskId }),
      traces,
      usage: ZERO_USAGE,
    }
  }

  private async loadSession(input: {
    readonly conversationId: string
    readonly userId: string
    readonly projectId?: string
  }): Promise<ButlerSessionRecord> {
    const cached = this.sessions.get(input.conversationId)
    const existing = cached ?? (await this.store.load(input.conversationId))
    if (existing) {
      if (existing.userId !== input.userId) {
        throw new Error(`conversation ${input.conversationId} belongs to another user`)
      }
      // A /project switch is the conversation default and outranks the
      // caller's per-turn hint; the hint only seeds a fresh conversation.
      const projectId = existing.projectId ?? input.projectId
      const merged: ButlerSessionRecord = {
        ...existing,
        ...(projectId === undefined ? {} : { projectId }),
      }
      this.sessions.set(input.conversationId, merged)
      return merged
    }
    const now = this.clock()
    const created: ButlerSessionRecord = {
      conversationId: input.conversationId,
      userId: input.userId,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      messages: [],
      createdAt: now,
      updatedAt: now,
    }
    this.sessions.set(input.conversationId, created)
    return created
  }

  private async persist(
    session: ButlerSessionRecord,
    messages: readonly ButlerMessage[],
    now: string,
  ): Promise<void> {
    const next: ButlerSessionRecord = {
      ...session,
      // 多模态内容块只在当前调用轮有效；base64 不写入会话存储。
      messages: [...session.messages, ...messages.map(stripContentParts)],
      updatedAt: now,
    }
    this.sessions.set(next.conversationId, next)
    await this.store.save(next)
  }

  /** Resolves a bare "确认/拒绝" to the conversation's single paused task. */
  private async resolveApprovalRule(input: ButlerTurnInput): Promise<ButlerRuleAction | null> {
    const intent = matchApprovalWord(input.content)
    if (!intent) return null
    const tasks = this.options.tasks
    if (!tasks) {
      return { kind: "reply", name: "approve-none", reply: "任务层尚未接入，暂时无法处理审批。" }
    }
    let pending: readonly ButlerTaskRef[]
    try {
      // 任务层内部按 "task" 项目归档，而微信会话的 projectId 是业务项目；
      // 先取全量，再按会话归属筛选，避免 /运行 待办无法用「确认」审批。
      pending = (await tasks.list()).filter((task) => task.status === "paused")
    } catch (error) {
      this.logger.warn(`[butler] ${input.conversationId} pending task lookup failed`, error)
      return {
        kind: "reply",
        name: "approve-error",
        reply: "暂时无法查询待确认任务，请稍后再试。",
      }
    }
    const owned = pending.filter(
      (task) =>
        task.conversationId === input.conversationId ||
        (task.userId !== undefined && task.userId === input.userId),
    )
    const candidates =
      owned.length > 0
        ? owned
        : pending.filter(
            (task) =>
              task.conversationId === undefined &&
              (input.projectId === undefined || task.projectId === input.projectId),
          )
    if (candidates.length === 0) {
      return { kind: "reply", name: "approve-none", reply: "当前没有待确认的任务。" }
    }
    if (intent.index !== undefined) {
      if (intent.index < 1 || intent.index > candidates.length) {
        return {
          kind: "reply",
          name: "approve-range",
          reply: `没有第 ${intent.index} 个待确认的任务。\n\n${formatPendingChoices(candidates)}`,
        }
      }
      const picked = candidates[intent.index - 1]
      if (picked === undefined) {
        return { kind: "reply", name: "approve-none", reply: "当前没有待确认的任务。" }
      }
      return {
        kind: "approve",
        name: intent.approved ? "approve" : "reject",
        taskId: picked.taskId,
        approved: intent.approved,
        index: intent.index,
      }
    }
    if (candidates.length > 1) {
      return {
        kind: "reply",
        name: "approve-many",
        reply: formatPendingChoices(candidates),
      }
    }
    const only = candidates[0]
    if (!only) {
      return { kind: "reply", name: "approve-none", reply: "当前没有待确认的任务。" }
    }
    return {
      kind: "approve",
      name: intent.approved ? "approve" : "reject",
      taskId: only.taskId,
      approved: intent.approved,
    }
  }

  /** Persist best-effort: a store outage must not swallow the reply. */
  private async safePersist(
    session: ButlerSessionRecord,
    messages: readonly ButlerMessage[],
    now: string,
    traces: string[],
    dryRun = false,
  ): Promise<void> {
    if (dryRun) return
    try {
      await this.persist(session, messages, now)
    } catch (error) {
      traces.push("store:error")
      this.logger.warn(`[butler] ${session.conversationId} persist failed`, error)
    }
  }

  private applyProjectRule(
    rule: Extract<ButlerRuleAction, { kind: "project" }>,
    session: ButlerSessionRecord,
    current: string | undefined,
  ): { readonly session: ButlerSessionRecord; readonly reply: string } {
    if (rule.projectId === undefined) {
      return {
        session,
        reply:
          current === undefined
            ? "当前还没有选择项目。说「切到 <项目名>」选择。"
            : `当前项目：${current}。说「切到 <项目名>」切换。`,
      }
    }
    const raw = rule.projectId.trim()
    const resolved = this.options.resolveProjectName ? this.options.resolveProjectName(raw) : raw
    if (resolved === null || resolved.length === 0) {
      return {
        session,
        reply: `没有找到项目 ${raw}。说「项目」查看当前项目。`,
      }
    }
    return { session: { ...session, projectId: resolved }, reply: `已切换到项目 ${resolved}。` }
  }

  private async applyRule(
    rule: ButlerRuleAction,
    input: ButlerTurnInput,
    session: ButlerSessionRecord,
    sessionProjectId?: string,
  ): Promise<RuleOutcome> {
    if (input.dryRun === true) {
      const mutating =
        rule.kind === "start_task" ||
        rule.kind === "continue" ||
        rule.kind === "approve" ||
        rule.kind === "retry" ||
        rule.kind === "quality" ||
        rule.kind === "remember"
      if (mutating) return { reply: `[dry-run] 将执行：${rule.kind}` }
    }
    if (rule.kind === "reply") return { reply: rule.reply }

    if (rule.kind === "remember") {
      // Q3：显式记忆全面候选化——不再直写长期记忆，写候选 + 回执编号，
      // 由 `/确认记忆` 或 sweeper 提升。
      const stage = this.options.stageMemory
      if (!stage) {
        return { reply: "当前没有接入记忆候选队列，这条信息还没有保存。" }
      }
      const projectId = sessionProjectId ?? input.projectId
      try {
        const staged = await stage({
          userId: input.userId,
          conversationId: input.conversationId,
          text: rule.text,
          ...(projectId === undefined ? {} : { projectId }),
        })
        if (staged === null) return { reply: "这条记忆暂时没有保存成功，请稍后再试。" }
        if ("duplicate" in staged) {
          return {
            reply: `这条记忆与已有记忆相似：${staged.duplicate}\n如确需保存，请先确认原记忆是否要更正。`,
          }
        }
        const receipt = staged.id.slice(0, 8)
        const preview = rule.text.length > 120 ? `${rule.text.slice(0, 120)}…` : rule.text
        return { reply: `已记录候选记忆（${receipt}）：${preview}\n回复「/确认记忆」后生效。` }
      } catch (error) {
        this.logger.warn(`[butler] remember failed for ${input.userId}`, error)
        return { reply: "保存这条记忆时出错了，请稍后再试。" }
      }
    }

    if (rule.kind === "undo") return { reply: UNDO_BOUNDARY_TEXT }

    const projectId = sessionProjectId ?? input.projectId
    if (rule.kind === "diagnose") {
      return { reply: await this.diagnose(session, projectId) }
    }

    const tasks = this.options.tasks
    if (rule.kind === "quality") {
      if (!tasks) return { reply: "任务层尚未接入，暂时无法运行质量门禁。" }
      if (!projectId) return { reply: "请先选择项目，再运行质量门禁。" }
      const goal = `运行项目质量门禁${rule.nameFilter === undefined ? "" : `（${rule.nameFilter}）`}，汇总通过/失败项与关键日志。`
      const task = await tasks.start({
        projectId,
        goal,
        conversationId: input.conversationId,
        userId: input.userId,
        ...(this.turnIdempotencyKey(input) === undefined
          ? {}
          : { idempotencyKey: this.turnIdempotencyKey(input) }),
      })
      return {
        reply: `已创建门禁任务 ${task.taskId}（${task.status}），完成后我会汇总结果。`,
        taskId: task.taskId,
      }
    }

    if (rule.kind === "continue") {
      if (!tasks?.continue) return { reply: "任务层尚未接入，暂时无法继续任务。" }
      const target = await this.latestTask(tasks, input.conversationId)
      if (!target) return { reply: "这个会话还没有可继续的任务，可以让我「新建任务：…」。" }
      const continued = await tasks.continue(target.taskId, rule.goal ?? "继续完成任务。")
      if (!continued) return { reply: `没有找到任务 ${target.taskId}。` }
      if (continued.status === "paused") {
        return {
          reply: `任务 ${continued.taskId} 正在等待审批，请先确认或拒绝。`,
          taskId: continued.taskId,
        }
      }
      if (continued.status === "closed") {
        return { reply: `任务 ${continued.taskId} 已结束，不能继续。`, taskId: continued.taskId }
      }
      if (continued.status === "running") {
        return {
          reply: `任务 ${continued.taskId} 正在执行，完成后我会汇报。`,
          taskId: continued.taskId,
        }
      }
      return {
        reply: continued.error
          ? `继续任务 ${continued.taskId} 失败：${continued.error}`
          : continued.lastReply?.trim()
            ? `已继续任务 ${continued.taskId}：\n${continued.lastReply.trim()}`
            : `已继续任务 ${continued.taskId}（${continued.status}）。`,
        taskId: continued.taskId,
      }
    }

    if (rule.kind === "retry") {
      if (!tasks) return { reply: "任务层尚未接入，暂时无法重试。" }
      return this.retryTask(tasks, rule, input, projectId)
    }
    if (!tasks) return { reply: "任务层尚未接入，暂时无法处理这个指令。" }

    switch (rule.kind) {
      case "project": {
        // Handled in `handle` because it mutates the conversation session.
        return { reply: "说「项目」查看当前项目，或说「切到 <项目名>」切换。" }
      }
      case "list_tasks": {
        const items = await tasks.list(projectId)
        return { reply: formatTaskList(items) }
      }
      case "task_status": {
        const task = await tasks.status(rule.taskId)
        if (!task || !taskVisibleToProject(task, projectId)) {
          return { reply: `没有找到任务 ${rule.taskId}，可以说「任务列表」查看项目任务。` }
        }
        const notice = buildApprovalNotice(task)
        return {
          reply: notice
            ? `任务 ${describeTask(task)}\n\n${notice.text}`
            : `任务 ${describeTask(task)}`,
        }
      }
      case "start_task": {
        if (!projectId) return { reply: "请先选择项目，再创建任务。" }
        const running = await this.runningTask(tasks, projectId)
        if (running) {
          return {
            reply: `任务 ${running.taskId} 正在执行，先等它完成再创建新任务。`,
            taskId: running.taskId,
          }
        }
        const task = await tasks.start({
          projectId,
          goal: rule.goal,
          conversationId: input.conversationId,
          userId: input.userId,
          ...(this.turnIdempotencyKey(input) === undefined
            ? {}
            : { idempotencyKey: this.turnIdempotencyKey(input) }),
        })
        const notice = buildApprovalNotice(task)
        const created = `已创建任务 ${task.taskId}（${task.status}），完成后我会汇总改动。`
        const reply =
          task.status === "failed"
            ? `任务 ${task.taskId} 执行失败：${task.error ?? "未知原因"}`
            : task.lastReply && task.status !== "running" && task.status !== "paused"
              ? `任务 ${task.taskId}（${task.status}）：\n${task.lastReply}`
              : created
        return {
          reply: notice ? `${reply}\n\n${notice.text}` : reply,
          taskId: task.taskId,
        }
      }
      case "approve": {
        const projectId = sessionProjectId ?? input.projectId
        const result = await this.forwardTaskApproval({
          taskId: rule.taskId,
          approved: rule.approved,
          conversationId: input.conversationId,
          userId: input.userId,
          ...(projectId === undefined ? {} : { projectId }),
          probeDuplicate: true,
        })
        return {
          reply: result.reply,
          ...(result.task === undefined ? {} : { taskId: result.task.taskId }),
        }
      }
    }
  }

  /** One inbound message maps to at most one task. */
  private turnIdempotencyKey(input: ButlerTurnInput): string | undefined {
    return buildIdempotencyKey({
      conversationId: input.conversationId,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    })
  }

  /** One active task per project; a task in project A must not block project B. */
  private async runningTask(
    tasks: ButlerTaskPort,
    projectId: string,
  ): Promise<ButlerTaskRef | undefined> {
    try {
      const items = await tasks.list(projectId)
      return items.find((task) => task.projectId === projectId && task.status === "running")
    } catch {
      return undefined
    }
  }

  /** Latest non-closed task for follow-ups and bare continuation. */
  private async latestTask(
    tasks: ButlerTaskPort,
    conversationId: string,
  ): Promise<ButlerTaskRef | undefined> {
    try {
      const items = await tasks.list()
      return [...items]
        .reverse()
        .find((task) => task.conversationId === conversationId && task.status !== "closed")
    } catch {
      return undefined
    }
  }

  /** Deterministic self-check: no model call, no state mutation. */
  private async diagnose(
    session: ButlerSessionRecord,
    projectId: string | undefined,
  ): Promise<string> {
    const lines = [
      "【诊断】",
      `项目：${projectId ?? "未绑定"}`,
      `会话：${session.conversationId.slice(0, 8)}`,
    ]
    const tasks = this.options.tasks
    if (!tasks) {
      lines.push("任务层：未接入")
    } else {
      try {
        const items = await tasks.list(projectId)
        const counts = { running: 0, paused: 0, failed: 0, other: 0 }
        for (const item of items) {
          if (item.status === "running") counts.running += 1
          else if (item.status === "paused") counts.paused += 1
          else if (item.status === "failed") counts.failed += 1
          else counts.other += 1
        }
        lines.push(
          `任务：执行中 ${counts.running} / 待审批 ${counts.paused} / 失败 ${counts.failed} / 其他 ${counts.other}`,
        )
        const paused = items.filter((item) => item.status === "paused")
        if (paused.length > 0) {
          lines.push(`待审批：${paused.map((item) => item.taskId).join("、")}`)
        }
        const recent = items.slice(-3).reverse()
        if (recent.length > 0) {
          lines.push(
            `最近任务：${recent
              .map((item) => {
                const reason = item.error?.trim()
                return reason === undefined || reason.length === 0
                  ? `${item.taskId}（${taskStatusLabel(item.status)}）`
                  : `${item.taskId}（${taskStatusLabel(item.status)}）：${clipText(reason, 120)}`
              })
              .join("；")}`,
          )
        }
      } catch (error) {
        this.logger.warn(`[butler] ${session.conversationId} diagnose lookup failed`, error)
        lines.push("任务层：查询失败")
      }
    }
    lines.push(`长期记忆：${this.options.memory ? "已接入" : "未接入"}`)
    lines.push("直接说「状态」查看任务、「任务列表」列出任务、「重试」重试失败任务")
    return lines.join("\n")
  }

  /**
   * Re-runs the conversation's current task (or an explicit one).
   *
   * Approval is never implicit: a task paused on a step must be confirmed
   * through the normal approval path.
   */
  private async retryTask(
    tasks: ButlerTaskPort,
    rule: Extract<ButlerRuleAction, { kind: "retry" }>,
    input: ButlerTurnInput,
    projectId: string | undefined,
  ): Promise<RuleOutcome> {
    if (!tasks.retry) return { reply: "任务层暂不支持重试。" }

    let taskId = rule.taskId
    if (taskId === undefined) {
      const items = await tasks.list(projectId)
      const owned = items.filter((task) => task.conversationId === input.conversationId)
      const last = owned[owned.length - 1]
      if (!last) return { reply: "当前没有可重试的任务。" }
      taskId = last.taskId
    }

    const current = await tasks.status(taskId)
    if (!current) return { reply: `没有找到任务 ${taskId}。` }
    if (current.status === "running") {
      return { reply: `任务 ${taskId} 正在执行，稍后说「状态」查看。` }
    }
    if (current.status === "paused") {
      return { reply: `任务 ${taskId} 正在等待审批，请先确认或拒绝。` }
    }

    const task = await tasks.retry(taskId)
    if (!task) return { reply: `任务 ${taskId} 当前无法重试。` }

    const notice = buildApprovalNotice(task)
    const detail = taskResultBlock(task)
    const reply = `已重新执行任务 ${task.taskId}（${taskStatusLabel(task.status)}）。${detail}`
    return {
      reply: notice ? `${reply}\n\n${notice.text}` : reply,
      taskId: task.taskId,
    }
  }

  private async runAgent(
    session: ButlerSessionRecord,
    input: ButlerTurnInput,
    userMessage: ButlerMessage,
    traces: string[],
    now: string,
  ): Promise<ButlerTurnResult> {
    const projectId = session.projectId ?? input.projectId
    const memoryBlock = await this.recallBlock(session, input.content, traces, projectId)
    const toolSpecs = this.toolSpecs(input)
    const catalog = describeCapabilityCatalog(
      toolSpecs.map((spec) => ({ name: spec.name, summary: oneLineSummary(spec.description) })),
    )
    const build = (current: ButlerSessionRecord): PromptBuildResult =>
      buildSystemPrompt({
        now,
        ...(projectId === undefined ? {} : { projectId }),
        ...(catalog.length === 0 ? {} : { capabilityCatalog: catalog }),
        ...(memoryBlock.length === 0 ? {} : { memoryBlock }),
        ...(current.summary === undefined ? {} : { summary: current.summary }),
        ...(this.options.channelProfile === undefined
          ? {}
          : { channelProfile: this.options.channelProfile }),
        ...(this.options.resolveSystemPrompt === undefined &&
        this.options.systemPrompt === undefined
          ? {}
          : {
              override:
                this.options.resolveSystemPrompt?.(projectId) ?? this.options.systemPrompt ?? "",
            }),
      })
    let prompt = build(session)
    const bounded = foldTurnsForBudget(
      session,
      this.contextWindowOptions(),
      prompt.chars,
      input.content.length,
      now,
    )
    if (bounded !== session) prompt = build(bounded)
    traces.push(...prompt.traces)
    const messages: ButlerMessage[] = [
      { role: "system", content: prompt.text },
      ...bounded.messages.filter((message) => message.role !== "system"),
      userMessage,
    ]
    const maxIterations = this.options.maxIterations ?? DEFAULT_MAX_ITERATIONS
    const maxToolCalls = this.options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    let usage = ZERO_USAGE
    let executed = 0
    let reply = ""
    let taskId: string | undefined
    let decision: ButlerDecision | undefined
    let backgroundTaskId: string | undefined
    /** Latest `send_wechat_file` failure; overrides a fake "sent" reply. */
    let deliveryError: string | undefined
    /** 至少有一次 `send_wechat_file` 成功：用于迭代耗尽时的收尾文案。 */
    let delivered = false
    const ledger = new ToolCallLedger()
    const hookCtx = this.hookContext(input, traces, projectId)
    const seenCalls = new Set<string>()

    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      traces.push(`agent:iteration:${iteration + 1}`)
      // 最后一轮提前叫停工具，避免「图片发出去了却只回一句步骤较多」。
      if (iteration === maxIterations - 1 && toolSpecs.length > 0) {
        messages.push({ role: "system", content: FINAL_ITERATION_NUDGE })
        traces.push("agent:final-iteration")
      }
      let completion: ButlerModelReply
      await this.hooks.notifyBeforeModel(hookCtx, {
        toolNames: toolSpecs.map((tool) => tool.name),
      })
      try {
        completion = await this.options.model.complete({
          messages,
          ...(toolSpecs.length > 0 ? { tools: toolSpecs } : {}),
          context: { conversationId: input.conversationId },
        })
      } catch (error) {
        const errorCode = resolveErrorCode(error)
        let incidentId: string | null = null
        try {
          const recorded = await this.options.onIncident?.({
            stage: "llm",
            errorCode,
            conversationId: input.conversationId,
            userId: input.userId,
            ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            summary: ERROR_CODES[errorCode].title,
          })
          incidentId = typeof recorded === "string" ? recorded : null
        } catch {
          // 记录失败不得影响本轮回复。
        }
        traces.push(`agent:error:${error instanceof Error ? error.message : String(error)}`)
        this.logger.warn(`[butler] ${input.conversationId} model call failed`, error)
        reply = formatFailureEnvelope({ code: errorCode, incidentId })
        break
      }
      usage = addUsage(usage, completion.usage)
      if (completion.usage?.cacheReadTokens !== undefined) {
        traces.push(`cache:read:${completion.usage.cacheReadTokens}`)
      }
      if (completion.usage?.cacheCreationTokens !== undefined) {
        traces.push(`cache:write:${completion.usage.cacheCreationTokens}`)
      }
      traces.push(`agent:reply:${completion.toolCalls?.length ? "tools" : "text"}`)

      if (!completion.toolCalls || completion.toolCalls.length === 0) {
        reply = completion.content.trim() || "我先记下了，需要我继续处理时告诉我。"
        break
      }

      messages.push({
        role: "assistant",
        content: completion.content,
        toolCalls: completion.toolCalls,
      })
      for (const call of completion.toolCalls) {
        const signature = `${call.name}\u0000${stableToolArgs(call.args)}`
        if (seenCalls.has(signature)) {
          messages.push({
            role: "tool",
            content: "同名同参工具已经调用过，请直接使用上次结果或给出结论。",
            toolCallId: call.id,
            toolName: call.name,
          })
          traces.push(`tool:${call.name}:duplicate`)
          continue
        }
        seenCalls.add(signature)
        if (executed >= maxToolCalls) {
          messages.push({
            role: "tool",
            content: "工具调用预算已用完，请直接给出结论。",
            toolCallId: call.id,
            toolName: call.name,
          })
          traces.push(`tool:${call.name}:budget`)
          continue
        }
        executed += 1
        const outcome = await this.executeTool(call, input, projectId, ledger, hookCtx)
        traces.push(`tool:${call.name}:${outcome.failed ? "error" : "ok"}`)
        if (call.name === "send_wechat_file") {
          deliveryError = outcome.failed
            ? outcome.output.trimStart().replace(/^\[error\]\s*/, "")
            : undefined
          delivered = delivered || !outcome.failed
        }
        if (outcome.taskId) taskId = outcome.taskId
        if (outcome.decision) decision = outcome.decision
        if (outcome.background && outcome.taskId) backgroundTaskId = outcome.taskId
        messages.push({
          role: "tool",
          content: outcome.output,
          toolCallId: call.id,
          toolName: call.name,
        })
      }
      if (backgroundTaskId !== undefined) {
        reply = `已把任务 ${backgroundTaskId} 交给任务层在后台执行；完成后我会主动通知你结果。`
        traces.push("agent:background-task")
        break
      }
    }

    if (!reply) {
      // 媒体已发出时不能说“步骤较多”，否则主人会以为没发成功。
      reply = delivered ? "已发送。" : "这轮处理步骤较多，我先停在这里。你可以继续追问或让我重试。"
      traces.push(delivered ? "agent:iteration-limit-delivered" : "agent:iteration-limit")
    }
    // 媒体外发失败必须让主人看到真实原因，绝不能沿用模型的“已发送”。
    if (deliveryError !== undefined) {
      const reason = deliveryError.replace(/^发送失败[:：]?\s*/, "").trim() || "未知原因"
      reply = `发送失败：${reason}，请稍后重试。`
      traces.push("agent:delivery-failed")
    }

    await this.safePersist(
      bounded,
      [userMessage, { role: "assistant", content: reply }],
      now,
      traces,
      input.dryRun === true,
    )
    logTurnTraces(this.logger, input.conversationId, traces)
    return {
      reply,
      route: "agent",
      ...(taskId === undefined ? {} : { taskId }),
      ...(decision === undefined ? {} : { decision }),
      traces,
      usage,
    }
  }

  private toolSpecs(input: ButlerTurnInput): readonly ButlerToolSpec[] {
    const specs = buildButlerToolSpecs({
      hasTasks: this.options.tasks !== undefined,
      memoryRecall: this.options.memory?.recallUserMemory !== undefined,
      workspaceRead: this.options.resolveWorkspaceRoot !== undefined,
      documentRecall: this.options.knowledgeRecall?.document !== undefined,
      projectKnowledgeRecall: this.options.knowledgeRecall?.projectKnowledge !== undefined,
      extras: (this.options.extraTools?.(input) ?? []).map((tool) => tool.spec),
    })
    const allowed = input.allowedTools
    return allowed === undefined ? specs : specs.filter((spec) => allowed.includes(spec.name))
  }

  /**
   * 工具调用统一入口：hook 门禁 → 网关（拒绝清单 / 参数 / 预算 / 超时 / 截断）
   * → 实际分发 → afterTool hook。
   */
  private async executeTool(
    call: ButlerToolCall,
    input: ButlerTurnInput,
    projectId: string | undefined,
    ledger: ToolCallLedger,
    hookCtx: ButlerHookContext,
  ): Promise<ButlerToolOutcome> {
    const view: ButlerToolCallView = {
      id: call.id,
      name: call.name,
      args: call.args,
      sideEffect: resolveToolSideEffect(call.name),
    }
    if (input.dryRun === true && (view.sideEffect === "write" || view.sideEffect === "external")) {
      return { output: `[dry-run] 将执行：${call.name}`, failed: false }
    }
    if (input.allowedTools !== undefined && !input.allowedTools.includes(call.name)) {
      hookCtx.traces.push(`tool:${call.name}:denied`)
      return { output: "[error] 该工具不在本次运行的允许清单内", failed: true }
    }
    const veto = await this.hooks.runBeforeTool(hookCtx, view)
    if (veto) {
      hookCtx.traces.push(...(veto.traces ?? []))
      return { output: `[error] ${veto.reason}`, failed: true }
    }
    const authorized = this.gateway.authorize(call, ledger)
    if (authorized.reason !== null) {
      return { output: `[error] ${authorized.reason}`, failed: true }
    }
    let outcome: ButlerToolOutcome
    try {
      const result = await this.gateway.run(call, (signal) =>
        this.dispatchTool(call, input, projectId, signal),
      )
      outcome = result.timedOut === true ? { output: result.output, failed: true } : result
    } catch (error) {
      // dispatchTool 内部已做失败归因；这里只兜住网关/hook 层的意外。
      this.logger.warn(`[butler] tool ${call.name} gate failed`, error)
      outcome = {
        output: `工具执行失败：${error instanceof Error ? error.message : String(error)}`,
        failed: true,
      }
    }
    const hooked = await this.hooks.runAfterTool(hookCtx, view, {
      output: outcome.output,
      ...(outcome.failed === undefined ? {} : { failed: outcome.failed }),
      ...(outcome.taskId === undefined ? {} : { taskId: outcome.taskId }),
    })
    return {
      ...outcome,
      output: hooked.output,
      ...(hooked.failed === undefined ? {} : { failed: hooked.failed }),
    }
  }

  private async dispatchTool(
    call: ButlerToolCall,
    input: ButlerTurnInput,
    projectId: string | undefined,
    signal?: AbortSignal,
  ): Promise<ButlerToolOutcome> {
    try {
      const extra = this.options.extraTools?.(input).find((tool) => tool.spec.name === call.name)
      if (extra) {
        const output = await extra.execute(call.args, input, signal)
        // 渠道工具的失败以 `[error]` 前缀返回；标记 failed，便于上层对
        // 外发类动作做“失败可见”，而不是让模型自行宣称成功（D3）。
        const failed = output.trimStart().startsWith("[error]")
        return failed ? { output, failed: true } : { output }
      }
      if (call.name === "session_search") {
        return { output: await this.runSessionSearch(call.args, input, projectId) }
      }
      if (isReadOnlyButlerTool(call.name)) {
        return { output: await this.runReadOnlyTool(call.name, call.args, input, projectId) }
      }

      const idempotencyKey = this.turnIdempotencyKey(input)
      const decision = resolveButlerDecision(call, {
        ...(projectId === undefined ? {} : { projectId }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        sourceRef: `conversation:${input.conversationId}`,
      })
      if (decision === null) {
        return { output: `未知工具：${call.name}`, failed: true }
      }

      switch (decision.kind) {
        case "reply":
          return { output: decision.reply, decision }
        case "clarify":
          return { output: decision.question, decision }
        case "stop_task":
        case "approve":
          return { output: "这个动作需要由主人直接确认，不能在模型循环里执行。", failed: true }
        case "task_status": {
          const tasks = this.options.tasks
          if (!tasks) return { output: "任务层尚未接入。", failed: true }
          if (decision.taskId === undefined) {
            const items = await tasks.list(projectId)
            return { output: formatTaskList(items), decision }
          }
          const task = await tasks.status(decision.taskId)
          if (!task || !taskVisibleToProject(task, projectId)) {
            return { output: `没有找到任务 ${decision.taskId}。`, failed: true }
          }
          return { output: describeTask(task), decision }
        }
        case "continue_task": {
          const tasks = this.options.tasks
          if (!tasks?.continue) return { output: "任务层不支持继续任务。", failed: true }
          const target =
            decision.taskId === undefined
              ? await this.latestTask(tasks, input.conversationId)
              : await tasks.status(decision.taskId)
          if (!target) return { output: "这个会话还没有可继续的任务。", failed: true }
          if (target.status === "closed") return continueTaskOutcome(target)
          const continued = await tasks.continue(target.taskId, decision.goal, decision.constraints)
          if (!continued) return { output: `没有找到任务 ${target.taskId}。`, failed: true }
          return { ...continueTaskOutcome(continued), taskId: continued.taskId, decision }
        }
        case "cancel_task": {
          const tasks = this.options.tasks
          if (!tasks) return { output: "任务层尚未接入。", failed: true }
          if (!tasks.cancel) return { output: "任务层暂不支持取消任务。", failed: true }
          const target =
            decision.taskId === undefined
              ? await this.latestTask(tasks, input.conversationId)
              : await tasks.status(decision.taskId)
          if (!target) {
            return {
              output:
                decision.taskId === undefined
                  ? "这个会话还没有可取消的任务。"
                  : `没有找到任务 ${decision.taskId}。`,
              failed: true,
            }
          }
          if (target.status === "closed") {
            return { output: `任务 ${target.taskId} 已经结束。`, taskId: target.taskId, decision }
          }
          const cancelled = await tasks.cancel(target.taskId)
          if (!cancelled) return { output: `任务 ${target.taskId} 当前无法取消。`, failed: true }
          return {
            output: `已取消任务 ${cancelled.taskId}，本轮已中止，可 /continue 继续或 /retry 重试。`,
            taskId: cancelled.taskId,
            decision,
          }
        }
        case "project_status": {
          const tasks = this.options.tasks
          if (!tasks) return { output: "任务层尚未接入。", failed: true }
          return { output: await this.describeProjectStatus(tasks, projectId), decision }
        }
        case "task_log": {
          const tasks = this.options.tasks
          if (!tasks) return { output: "任务层尚未接入。", failed: true }
          const target =
            decision.taskId === undefined
              ? await this.latestTask(tasks, input.conversationId)
              : await tasks.status(decision.taskId)
          if (!target || !taskVisibleToProject(target, projectId)) {
            return { output: `没有找到任务 ${decision.taskId ?? ""}。`, failed: true }
          }
          const lines = decision.lines ?? 20
          const rows = target.lastTrace ?? (target.lastReply ?? "").split("\n")
          const tail = rows.slice(-lines).join("\n").trim() || "（没有可显示的日志）"
          const error = target.error?.trim()
          const changed = target.changedFiles?.join("、") ?? ""
          return {
            output: `任务 ${target.taskId}（${taskStatusLabel(target.status, target.outcome)}）最近日志：\n${tail}${
              changed.length === 0 ? "" : `\n改动：${changed}`
            }${error === undefined || error.length === 0 ? "" : `\n失败原因：${error}`}`,
            decision,
          }
        }
        case "start_task": {
          const tasks = this.options.tasks
          if (!tasks) return { output: "任务层尚未接入。", failed: true }
          const running = await this.runningTask(tasks, decision.projectId)
          if (running) {
            return {
              output: `任务 ${running.taskId} 正在执行，先等它完成再创建新任务。`,
              taskId: running.taskId,
              failed: true,
            }
          }
          const task = await tasks.start({
            projectId: decision.projectId,
            goal: decision.goal,
            conversationId: input.conversationId,
            userId: input.userId,
            ...(decision.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: decision.idempotencyKey }),
            ...(decision.constraints === undefined ? {} : { constraints: decision.constraints }),
            ...(decision.mode === undefined ? {} : { mode: decision.mode }),
          })
          const output =
            task.status === "failed"
              ? `任务 ${task.taskId} 执行失败：${task.error ?? "未知原因"}`
              : task.lastReply && task.status !== "running" && task.status !== "paused"
                ? `任务 ${task.taskId}（${task.status}）：\n${task.lastReply}`
                : `已创建任务 ${task.taskId}（${task.status}）。`
          return {
            output,
            taskId: task.taskId,
            decision,
            ...(task.status === "running" ? { background: true } : {}),
          }
        }
      }
    } catch (error) {
      this.logger.warn(`[butler] tool ${call.name} failed`, error)
      const errorCode = resolveErrorCode(error)
      try {
        await this.options.onIncident?.({
          stage: "tool",
          toolName: call.name,
          errorCode,
          conversationId: input.conversationId,
          userId: input.userId,
          ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          summary: ERROR_CODES[errorCode].title,
          parameterKeys: Object.keys(call.args),
        })
      } catch {
        // 记录失败不得影响本轮回复。
      }
      return {
        output:
          describeTaskAdmissionError(error) ??
          `工具执行失败：${error instanceof Error ? error.message : String(error)}`,
        failed: true,
      }
    }
  }

  /** 读侧实现见 `retrieval.ts`；这里只保留编排需要的薄委托。 */
  private async runReadOnlyTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    input: ButlerTurnInput,
    projectId: string | undefined,
  ): Promise<string> {
    return this.retrieval.readOnly(name, args, input, projectId)
  }

  private async describeProjectStatus(
    tasks: ButlerTaskPort,
    projectId: string | undefined,
  ): Promise<string> {
    return this.retrieval.projectStatus(tasks, projectId)
  }

  private async runSessionSearch(
    args: Readonly<Record<string, unknown>>,
    input: ButlerTurnInput,
    projectId: string | undefined,
  ): Promise<string> {
    return this.retrieval.sessionSearch({
      input: args,
      userId: input.userId,
      conversationId: input.conversationId,
      projectId,
    })
  }

  private async recallBlock(
    session: ButlerSessionRecord,
    query: string,
    traces: string[],
    projectId: string | undefined,
  ): Promise<string> {
    return this.retrieval.recallBlock(session, query, traces, projectId)
  }

  /** 上下文窗口参数：单实现位于 `context-window.ts`。 */
  private contextWindowOptions(): ContextWindowOptions {
    return toWindowOptions(this.options)
  }

  private async extractSummary(transcript: string): Promise<{
    summary: string
    profile?: ButlerSessionSummaryEvent["profile"]
    facts?: readonly ButlerMemoryFact[]
    structuredProposals?: ButlerSessionSummaryEvent["structuredProposals"]
  }> {
    const fallback = transcriptFallback(transcript)
    let raw = ""
    try {
      const intakePrompt =
        this.options.memoryLlmIntakeEnabled === true
          ? MEMORY_LLM_INTAKE_SYSTEM_PROMPT
          : SUMMARY_PROMPT
      const completion = await this.options.model.complete({
        messages: [
          { role: "system", content: intakePrompt },
          { role: "user", content: transcript },
        ],
      })
      raw = completion.content
    } catch (error) {
      this.logger.warn("[butler] summary model call failed", error)
      return { summary: fallback }
    }

    if (this.options.memoryLlmIntakeEnabled === true) {
      const intake = parseMemoryIntakeLlmJson(raw)
      if (intake.ok) {
        const structuredProposals = intake.value.proposals.map((row) => ({
          memoryKind: row.memoryKind,
          content: row.content,
          ...(row.canonicalKey === undefined ? {} : { canonicalKey: row.canonicalKey }),
          ...(row.title === undefined ? {} : { title: row.title }),
          ...(row.payload === undefined
            ? {}
            : {
                payload: Object.fromEntries(
                  Object.entries(row.payload).filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
                ),
              }),
        }))
        return {
          summary: intake.value.summary,
          ...(intake.value.profile === undefined
            ? {}
            : { profile: intake.value.profile }),
          ...(structuredProposals.length > 0 ? { structuredProposals } : {}),
        }
      }
      this.logger.warn("[butler] memory llm intake parse failed", intake.reason)
    }

    const parsed = firstJsonObject(raw)
    if (!parsed) return { summary: fallback }
    const summary = asNonEmptyString(parsed["summary"]) ?? fallback
    const profile = normalizeProfile(parsed["profile"])
    const facts = normalizeFacts(parsed["facts"])
    return {
      summary,
      ...(profile === undefined ? {} : { profile }),
      ...(facts === undefined ? {} : { facts }),
    }
  }
}

/** 文本裁剪；空串与短文本原样返回。 */
function clipText(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/** Keeps the newest part of a rolling summary. */
function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => item !== undefined)
  return items.length > 0 ? items : undefined
}

function normalizeProfile(value: unknown): ButlerSessionSummaryEvent["profile"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const displayName = asNonEmptyString(raw["displayName"])
  const communicationStyle = asNonEmptyString(raw["communicationStyle"])
  const preferences = asStringList(raw["preferences"])
  const commitments = asStringList(raw["commitments"])
  const profile: NonNullable<ButlerSessionSummaryEvent["profile"]> = {
    ...(displayName === undefined ? {} : { displayName }),
    ...(communicationStyle === undefined ? {} : { communicationStyle }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(commitments === undefined ? {} : { commitments }),
  }
  return Object.keys(profile).length > 0 ? profile : undefined
}

function normalizeFacts(value: unknown): readonly ButlerMemoryFact[] | undefined {
  if (!Array.isArray(value)) return undefined
  const facts: ButlerMemoryFact[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    const title = asNonEmptyString(raw["title"])
    const text = asNonEmptyString(raw["text"])
    if (!title || !text) continue
    const kind = asNonEmptyString(raw["kind"])
    const tags = asStringList(raw["tags"])
    facts.push({
      title,
      text,
      ...(kind && MEMORY_FACT_KINDS.has(kind) ? { kind: kind as ButlerMemoryFact["kind"] } : {}),
      ...(tags === undefined ? {} : { tags }),
    })
  }
  return facts.length > 0 ? facts : undefined
}

/** Extract the first balanced `{...}` block so prose around JSON is tolerated. */
function firstJsonObject(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) {
        try {
          const parsed = JSON.parse(raw.slice(start, index + 1)) as unknown
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function transcriptOf(session: ButlerSessionRecord): string {
  const lines: string[] = []
  for (const message of session.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue
    const content = message.content.trim()
    if (!content) continue
    lines.push(`${message.role === "user" ? "用户" : "管家"}：${content}`)
  }
  const transcript = lines.join("\n")
  return transcript.length > MAX_TRANSCRIPT_CHARS
    ? transcript.slice(transcript.length - MAX_TRANSCRIPT_CHARS)
    : transcript
}

function transcriptFallback(transcript: string): string {
  const last = transcript.split("\n").filter(Boolean).pop()
  const fallback = last ? last.replace(/^(?:用户|管家)：/, "") : "本次会话没有形成有效结论。"
  return fallback.length > 200 ? `${fallback.slice(0, 200)}…` : fallback
}

function taskVisibleToProject(task: ButlerTaskRef, projectId: string | undefined): boolean {
  return projectId === undefined || task.projectId === projectId
}

/** Turn an admission rejection into owner-facing copy; null for other errors. */
function describeTaskAdmissionError(error: unknown): string | null {
  if (!(error instanceof ButlerTaskAdmissionError)) return null
  if (error.reason === "project-busy") {
    const running = error.runningTaskId ? ` ${error.runningTaskId.slice(0, 8)}` : ""
    return `项目 ${error.projectId} 已有任务${running}在执行，等它完成或切换到其他项目再创建。`
  }
  return "当前并行任务已达上限，先等已有任务完成再创建。"
}

function taskBelongsToConversation(
  task: ButlerTaskRef,
  conversationId: string,
  projectId: string | undefined,
  userId?: string,
): boolean {
  if (userId !== undefined && task.userId !== undefined && task.userId === userId) return true
  if (task.conversationId !== undefined) return task.conversationId === conversationId
  // Tasks created before conversation binding fall back to project scope.
  return projectId === undefined || task.projectId === projectId
}

function describeTask(task: ButlerTaskRef): string {
  const suffix = task.summary ? `：${task.summary}` : ""
  const result =
    task.status === "paused"
      ? ""
      : task.error
        ? `\n失败原因：${task.error}`
        : task.lastReply
          ? `\n结果：${task.lastReply}`
          : ""
  return `${task.taskId}（${taskStatusLabel(task.status, task.outcome)}${suffix}）${result}`
}

function formatTaskList(items: readonly ButlerTaskRef[]): string {
  if (items.length === 0) return "当前没有任务。"
  return `共 ${items.length} 个任务：\n${items.map((item) => `- ${describeTask(item)}`).join("\n")}`
}

/** Numbered approval list so the owner can answer「确认 2」. */
function formatPendingChoices(items: readonly ButlerTaskRef[]): string {
  const lines = items.map((item, index) => {
    const summary = item.summary?.trim() ?? ""
    const label =
      summary.length === 0 ? "" : `：${summary.slice(0, 40)}${summary.length > 40 ? "…" : ""}`
    return `${index + 1}. ${item.taskId}（项目 ${item.projectId}）${label}`
  })
  return `有 ${items.length} 个待确认的任务：\n${lines.join("\n")}\n回复「确认 序号」继续，或「拒绝 序号」取消。`
}

function addUsage(base: ButlerTokenUsage, extra: ButlerTokenUsage | undefined): ButlerTokenUsage {
  if (!extra) return base
  const cacheReadTokens = (base.cacheReadTokens ?? 0) + (extra.cacheReadTokens ?? 0)
  const cacheCreationTokens = (base.cacheCreationTokens ?? 0) + (extra.cacheCreationTokens ?? 0)
  return {
    inputTokens: base.inputTokens + extra.inputTokens,
    outputTokens: base.outputTokens + extra.outputTokens,
    totalTokens: base.totalTokens + extra.totalTokens,
    ...(cacheReadTokens === 0 ? {} : { cacheReadTokens }),
    ...(cacheCreationTokens === 0 ? {} : { cacheCreationTokens }),
  }
}

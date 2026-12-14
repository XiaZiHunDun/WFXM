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
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type {
  ButlerContentPart,
  ButlerMessage,
  ButlerSessionRecord,
  ButlerSessionSearchHit,
  ButlerSessionStore,
  ButlerToolCall,
} from "@butler/ports/core/butler-session.js"
import {
  ButlerTaskAdmissionError,
  type ButlerTaskPort,
  type ButlerTaskRef,
} from "@butler/ports/core/butler-task.js"
import {
  DEFAULT_BUTLER_SYSTEM_PROMPT,
  ZERO_USAGE,
  type ButlerModelPort,
  type ButlerModelReply,
  type ButlerTokenUsage,
  type ButlerToolSpec,
} from "./model-port.js"
import { matchApprovalWord, matchButlerRule, type ButlerRuleAction } from "./rule-router.js"
import {
  buildIdempotencyKey,
  resolveButlerDecision,
  type ButlerDecision,
} from "./butler-decision.js"
import { buildApprovalNotice, type ButlerApprovalNotice } from "./approval-notice.js"
import type { ButlerApprovalResult } from "./approval-result.js"
import { finalizeReply, taskStatusLabel } from "./presentation.js"
import { MemoryButlerSessionStore } from "./session-store.js"
import {
  ERROR_CODES,
  formatFailureEnvelope,
  resolveErrorCode,
  type TraceErrorCode,
} from "@butler/domain/observability/error-codes.js"
import { logTurnTraces } from "./turn-trace-log.js"

const DEFAULT_MAX_ITERATIONS = 5
/** 最后一轮的系统提示：逼模型收口成文本，别再调工具。 */
const FINAL_ITERATION_NUDGE =
  "这是本轮的最后一轮：不要再调用工具，请直接给出结论，并说明已经完成的操作。"
const DEFAULT_MAX_TOOL_CALLS = 8

/**
 * 把当前时间写进系统提示。提醒工具需要绝对时间，模型缺日期时会反问
 * 「今天几号」（验收 D12），这里直接给 Asia/Shanghai 时间。
 */
function shanghaiNowLine(now: Date): string {
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).format(now)
  return `当前时间（Asia/Shanghai）：${formatted}。用户说“今天/明早/明天”时以此为准，不要反问日期。`
}
const DEFAULT_RECALL_LIMIT = 4
const DEFAULT_SESSION_SEARCH_LIMIT = 5
const MAX_SESSION_SEARCH_LIMIT = 10
/** 检索片段注入总量上限，避免历史检索把上下文预算吃回去。 */
const SESSION_SEARCH_SNIPPET_BUDGET = 1_500
const DEFAULT_SUMMARY_EVERY_MESSAGES = 20
const MAX_TRANSCRIPT_CHARS = 6_000
const DEFAULT_WINDOW_TURNS = 12
const DEFAULT_MAX_SUMMARY_CHARS = 2_000
const DEFAULT_MAX_PROMPT_CHARS = 24_000
const DEFAULT_RECALL_CACHE_TTL_MS = 300_000
const MAX_RECALL_CACHE_ENTRIES = 100
/** Questions that cannot be retrieved on their own. */
const REWRITE_HINT = /这个|那个|它|刚才|上面|之前|那次|该|此/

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
export interface ButlerExtraTool {
  readonly spec: ButlerToolSpec
  execute(args: Readonly<Record<string, unknown>>, input: ButlerTurnInput): Promise<string>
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
  /** P14-C: 按项目解析提示词覆盖；undefined 时回退 systemPrompt / 默认值。 */
  readonly resolveSystemPrompt?: (projectId: string | undefined) => string | undefined
  readonly maxIterations?: number
  readonly maxToolCalls?: number
  readonly recallLimit?: number
  /** Messages accumulated before an automatic memory projection; 0 disables. */
  readonly summaryEveryMessages?: number
  /** Raw turns kept verbatim; older turns fold into the rolling summary. */
  readonly windowTurns?: number
  readonly maxSummaryChars?: number
  /** Hard cap on transcript chars sent to the model per turn. */
  readonly maxPromptChars?: number
  /** Recall cache TTL; 0 disables caching. */
  readonly recallCacheTtlMs?: number
  /** Normalizes an owner-supplied project name; `null` means unknown. */
  readonly resolveProjectName?: (raw: string) => string | null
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
  private readonly recallCache = new Map<string, { block: string; expiresAt: string }>()
  private readonly summaryMarks = new Map<string, number>()
  private readonly clock: () => string
  private readonly logger: {
    info?(message: string): void
    warn(message: string, extra?: unknown): void
  }

  constructor(private readonly options: ButlerRuntimeOptions) {
    this.store = options.store ?? new MemoryButlerSessionStore()
    this.clock = options.clock ?? (() => new Date().toISOString())
    this.logger = options.logger ?? {
      warn: (message, extra) => {
        // eslint-disable-next-line no-console -- operator-facing warning
        console.warn(message, extra ?? "")
      },
    }
  }

  async handle(input: ButlerTurnInput): Promise<ButlerTurnResult> {
    const now = this.clock()
    const loaded = await this.loadSession(input)
    let session = this.compactSession(loaded, now)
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
    const pre = await this.options.preTurn?.(input).catch((error: unknown) => {
      this.logger.warn(`[butler] ${input.conversationId} pre-turn handler failed`, error)
      return null
    })
    if (pre) {
      const reply = finalizeReply(pre.reply)
      await this.safePersist(
        session,
        [userMessage, { role: "assistant", content: reply }],
        now,
        [...pre.traces],
        input.dryRun === true,
      )
      return { ...pre, reply }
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
      const reply = finalizeReply(outcome.reply)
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
    return { ...result, reply: finalizeReply(result.reply) }
  }

  /**
   * Projects a finished session into user memory.
   *
   * The model is asked for structured long-term facts; when it returns
   * unusable JSON the runtime falls back to a deterministic summary so memory
   * never silently loses the session.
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
    const event: ButlerSessionSummaryEvent = {
      userId: session.userId,
      sessionId: session.conversationId,
      summary: parsed.summary,
      ...(parsed.profile === undefined ? {} : { profile: parsed.profile }),
      ...(parsed.facts === undefined ? {} : { facts: parsed.facts }),
      occurredAt,
    }

    if (this.options.memory) {
      try {
        await this.options.memory.recordSessionSummary(event)
      } catch (error) {
        this.logger.warn(`[butler] ${conversationId} memory projection failed`, error)
      }
    }

    await this.store.save({
      ...session,
      summary: event.summary,
      updatedAt: occurredAt,
    })
    if (this.sessions.has(conversationId)) {
      this.sessions.set(conversationId, {
        ...session,
        summary: event.summary,
        updatedAt: occurredAt,
      })
    }
    // Projected memory changed; cached recall blocks are stale.
    this.recallCache.clear()
    return event
  }

  /**
   * Projects the session when enough messages accumulated since the last one.
   * Callers can fire-and-forget: failures are logged and swallowed.
   */
  async summarizeIfDue(conversationId: string): Promise<ButlerSessionSummaryEvent | null> {
    const every = this.options.summaryEveryMessages ?? DEFAULT_SUMMARY_EVERY_MESSAGES
    if (every <= 0) return null
    const session = this.sessions.get(conversationId) ?? (await this.store.load(conversationId))
    if (!session) return null
    const mark = this.summaryMarks.get(conversationId) ?? 0
    if (session.messages.length - mark < every) return null
    this.summaryMarks.set(conversationId, session.messages.length)
    try {
      return await this.summarize(conversationId)
    } catch (error) {
      this.logger.warn(`[butler] ${conversationId} automatic summary failed`, error)
      return null
    }
  }

  async forgetSession(conversationId: string): Promise<void> {
    this.sessions.delete(conversationId)
    this.recallCache.clear()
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
    if (current.status !== "paused") {
      // 规则路径保留旧的 duplicate 探测；卡片路径直接按已处理返回。
      if (input.probeDuplicate === true) {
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
        reply: `任务 ${input.taskId} 当前不在等待审批（可能已处理）。`,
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
    const detail =
      task.status === "paused"
        ? ""
        : task.error
          ? `\n执行失败：${task.error}`
          : task.lastReply
            ? `\n${task.lastReply}`
            : ""
    const decision = input.approved
      ? `已确认，继续执行 ${task.taskId}。`
      : `已拒绝 ${task.taskId} 的待执行步骤。`
    const notice = buildApprovalNotice(task)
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
    const session = this.compactSession(loaded, now)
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
    const reply = finalizeReply(result.reply)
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
        rule.kind === "approve" ||
        rule.kind === "retry" ||
        rule.kind === "quality" ||
        rule.kind === "remember"
      if (mutating) return { reply: `[dry-run] 将执行：${rule.kind}` }
    }
    if (rule.kind === "reply") return { reply: rule.reply }

    if (rule.kind === "remember") {
      const memory = this.options.memory
      if (!memory?.rememberUserMemory) {
        return { reply: "当前没有接入长期记忆，这条信息还没有保存。" }
      }
      try {
        await memory.rememberUserMemory({
          userId: input.userId,
          fact: { kind: "note", title: rule.text.slice(0, 30), text: rule.text },
        })
      } catch (error) {
        this.logger.warn(`[butler] remember failed for ${input.userId}`, error)
        return { reply: "保存这条记忆时出错了，请稍后再试。" }
      }
      return { reply: `已记住：${rule.text}` }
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
        reply: continued.lastReply?.trim()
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

  /**
   * Deterministic self-check: no model call, no state mutation. Reports what
   * the conversation can act on right now so the owner can pick a command.
   */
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
                  : `${item.taskId}（${taskStatusLabel(item.status)}）：${clip(reason, 120)}`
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
    const detail =
      task.status === "paused"
        ? ""
        : task.error
          ? `\n执行失败：${task.error}`
          : task.lastReply
            ? `\n${task.lastReply}`
            : ""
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
    const memoryBlock = await this.recallBlock(session, input.content, traces)
    const projectId = session.projectId ?? input.projectId
    const basePrompt =
      this.options.resolveSystemPrompt?.(projectId) ??
      this.options.systemPrompt ??
      DEFAULT_BUTLER_SYSTEM_PROMPT
    const clockLine = shanghaiNowLine(new Date(now))
    // 会话会跨项目复用（conversationId 按项目重建），历史里可能残留旧项目名。
    // 明确当前项目，避免模型把任务目标写成上一个项目（S6）。
    const projectLine =
      projectId === undefined
        ? ""
        : `\n当前项目：${projectId}。创建任务或写文件时只面向当前项目；历史消息里出现的其他项目名已经过时，不要把任务目标写成其他项目。`
    const bounded = this.enforcePromptBudget(session, memoryBlock, input.content, now, basePrompt)
    const summaryBlock = bounded.summary ? `\n\n[此前对话摘要]\n${bounded.summary}` : ""
    const messages: ButlerMessage[] = [
      {
        role: "system",
        content: `${basePrompt}\n\n${clockLine}${projectLine}${memoryBlock}${summaryBlock}`,
      },
      ...bounded.messages.filter((message) => message.role !== "system"),
      userMessage,
    ]
    const toolSpecs = this.toolSpecs(input)
    const maxIterations = this.options.maxIterations ?? DEFAULT_MAX_ITERATIONS
    const maxToolCalls = this.options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS
    let usage = ZERO_USAGE
    let executed = 0
    let reply = ""
    let taskId: string | undefined
    let decision: ButlerDecision | undefined
    /** Latest `send_wechat_file` failure; overrides a fake "sent" reply. */
    let deliveryError: string | undefined
    /** 至少有一次 `send_wechat_file` 成功：用于迭代耗尽时的收尾文案。 */
    let delivered = false

    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      traces.push(`agent:iteration:${iteration + 1}`)
      // 最后一轮提前叫停工具，避免「图片发出去了却只回一句步骤较多」。
      if (iteration === maxIterations - 1 && toolSpecs.length > 0) {
        messages.push({ role: "system", content: FINAL_ITERATION_NUDGE })
        traces.push("agent:final-iteration")
      }
      let completion: ButlerModelReply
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
        const outcome = await this.executeTool(call, input, projectId)
        traces.push(`tool:${call.name}:${outcome.failed ? "error" : "ok"}`)
        if (call.name === "send_wechat_file") {
          deliveryError = outcome.failed
            ? outcome.output.trimStart().replace(/^\[error\]\s*/, "")
            : undefined
          delivered = delivered || !outcome.failed
        }
        if (outcome.taskId) taskId = outcome.taskId
        if (outcome.decision) decision = outcome.decision
        messages.push({
          role: "tool",
          content: outcome.output,
          toolCallId: call.id,
          toolName: call.name,
        })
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
    const specs: ButlerToolSpec[] = [
      {
        name: "session_search",
        description:
          "检索本用户过去的会话历史，用于回答“上次那个问题怎么处理的”这类问题。只读，不修改任何状态。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "检索关键词或短句" },
            limit: { type: "number", description: "最多返回几条，默认 5" },
          },
          required: ["query"],
        },
      },
    ]
    if (this.options.tasks) {
      specs.push(
        {
          name: "start_task",
          description: "把编码任务交给任务层执行。目标需要具体、可验证。",
          parameters: {
            type: "object",
            properties: {
              goal: { type: "string", description: "任务目标" },
              constraints: {
                type: "array",
                items: { type: "string" },
                description: "用户明确提出的约束，可选",
              },
            },
            required: ["goal"],
          },
        },
        {
          name: "continue_task",
          description: "在最近的任务上继续追加要求，复用该任务的上下文。",
          parameters: {
            type: "object",
            properties: {
              goal: { type: "string", description: "追加要求；缺省表示继续完成原任务" },
              taskId: { type: "string", description: "可选任务 ID，缺省用最近任务" },
              constraints: {
                type: "array",
                items: { type: "string" },
                description: "新增约束，可选",
              },
            },
          },
        },
        {
          name: "list_tasks",
          description: "列出当前项目的任务及状态。",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "task_status",
          description: "查询单个任务的状态。",
          parameters: {
            type: "object",
            properties: {
              taskId: { type: "string", description: "任务 ID" },
            },
            required: ["taskId"],
          },
        },
      )
    }
    for (const tool of this.options.extraTools?.(input) ?? []) {
      specs.push(tool.spec)
    }
    return specs
  }

  private async executeTool(
    call: ButlerToolCall,
    input: ButlerTurnInput,
    sessionProjectId?: string,
  ): Promise<{
    output: string
    taskId?: string
    failed?: boolean
    decision?: ButlerDecision
  }> {
    const projectId = sessionProjectId ?? input.projectId
    try {
      const extra = this.options.extraTools?.(input).find((tool) => tool.spec.name === call.name)
      if (extra) {
        const output = await extra.execute(call.args, input)
        // 渠道工具的失败以 `[error]` 前缀返回；标记 failed，便于上层对
        // 外发类动作做“失败可见”，而不是让模型自行宣称成功（D3）。
        const failed = output.trimStart().startsWith("[error]")
        return failed ? { output, failed: true } : { output }
      }
      if (call.name === "session_search") {
        return { output: await this.runSessionSearch(call.args, input, projectId) }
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
          const continued = await tasks.continue(target.taskId, decision.goal, decision.constraints)
          if (!continued) return { output: `没有找到任务 ${target.taskId}。`, failed: true }
          return {
            output:
              continued.status === "paused"
                ? `任务 ${continued.taskId} 正在等待审批，请先确认或拒绝。`
                : continued.status === "running"
                  ? `任务 ${continued.taskId} 正在执行，完成后我会汇报。`
                  : `已继续任务 ${continued.taskId}（${continued.status}）。`,
            taskId: continued.taskId,
            decision,
          }
        }
        case "start_task": {
          if (input.dryRun === true) {
            return { output: `[dry-run] 将创建任务：${decision.goal}`, decision }
          }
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
          })
          const output =
            task.status === "failed"
              ? `任务 ${task.taskId} 执行失败：${task.error ?? "未知原因"}`
              : task.lastReply && task.status !== "running" && task.status !== "paused"
                ? `任务 ${task.taskId}（${task.status}）：\n${task.lastReply}`
                : `已创建任务 ${task.taskId}（${task.status}）。`
          return { output, taskId: task.taskId, decision }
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

  /**
   * P14-B：只读历史检索。按当前 owner 隔离，注入片段受总预算限制；
   * 检索失败只降级为“不可用”，不影响本轮回复。
   */
  private async runSessionSearch(
    args: Readonly<Record<string, unknown>>,
    input: ButlerTurnInput,
    projectId: string | undefined,
  ): Promise<string> {
    const query = typeof args["query"] === "string" ? args["query"].trim() : ""
    if (query.length === 0) return "请提供检索关键词。"

    const rawLimit = args["limit"]
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), MAX_SESSION_SEARCH_LIMIT)
        : DEFAULT_SESSION_SEARCH_LIMIT

    let hits: readonly ButlerSessionSearchHit[]
    try {
      hits = await this.store.search({
        userId: input.userId,
        query,
        limit,
        ...(projectId === undefined ? {} : { projectId }),
      })
    } catch (error) {
      this.logger.warn(`[butler] ${input.conversationId} session search failed`, error)
      return "会话历史检索暂时不可用，先按当前上下文处理。"
    }
    if (hits.length === 0) return "没有找到相关的历史会话。"

    const lines: string[] = ["历史会话检索结果（只读，仅供参考）："]
    let budget = SESSION_SEARCH_SNIPPET_BUDGET
    for (const hit of hits) {
      if (budget <= 0) break
      const snippet = hit.snippet.slice(0, budget)
      if (snippet.length === 0) continue
      const project = hit.projectId === null ? "" : ` / ${hit.projectId}`
      const date = hit.updatedAt.slice(0, 10)
      const line = `- [${hit.conversationId.slice(0, 8)}${project} ${date}] ${snippet}`
      lines.push(line)
      budget -= line.length
    }
    return lines.join("\n")
  }

  private async recallBlock(
    session: ButlerSessionRecord,
    query: string,
    traces: string[],
  ): Promise<string> {
    const memory = this.options.memory
    if (!memory?.recallUserMemory) return ""
    const limit = this.options.recallLimit ?? DEFAULT_RECALL_LIMIT
    const cacheKey = `${session.userId}|${limit}|${query.trim()}`
    const cached = this.readRecallCache(cacheKey)
    if (cached !== undefined) {
      traces.push("memory:recall:cache")
      return cached.block
    }

    let hits = await this.safeRecall(query, limit, traces, session.userId)
    if (hits.length === 0 && this.shouldRewrite(query, session)) {
      const rewritten = await this.rewriteQuery(session, query, traces)
      if (rewritten !== null) {
        traces.push("memory:rewrite")
        hits = await this.safeRecall(rewritten, limit, traces, session.userId)
        if (hits.length === 0) {
          // 改写仍空时退回最近有效记忆，避免整轮丢掉画像。
          hits = await this.safeRecall("", limit, traces, session.userId)
          if (hits.length > 0) traces.push("memory:recall:fallback")
        }
      }
    }

    const block =
      hits.length === 0
        ? ""
        : `\n\n已知长期记忆（用户与项目，仅供参考）：\n${hits
            .map((hit) => `- ${hit.title}：${hit.text}`)
            .join("\n")}`
    this.writeRecallCache(cacheKey, block)
    return block
  }

  private async safeRecall(
    query: string,
    limit: number,
    traces: string[],
    userId: string,
  ): Promise<readonly RecalledUserMemory[]> {
    const recall = this.options.memory?.recallUserMemory
    if (!recall) return []
    try {
      const hits = await recall(query, limit, userId)
      traces.push(`memory:recall:${hits.length}`)
      return hits
    } catch (error) {
      traces.push("memory:recall:error")
      this.logger.warn("[butler] memory recall failed", error)
      return []
    }
  }

  private readRecallCache(key: string): { block: string } | undefined {
    const ttl = this.options.recallCacheTtlMs ?? DEFAULT_RECALL_CACHE_TTL_MS
    if (ttl <= 0) return undefined
    const entry = this.recallCache.get(key)
    if (!entry) return undefined
    if (Date.parse(entry.expiresAt) <= Date.parse(this.clock())) {
      this.recallCache.delete(key)
      return undefined
    }
    return { block: entry.block }
  }

  private writeRecallCache(key: string, block: string): void {
    const ttl = this.options.recallCacheTtlMs ?? DEFAULT_RECALL_CACHE_TTL_MS
    if (ttl <= 0) return
    if (this.recallCache.size >= MAX_RECALL_CACHE_ENTRIES) {
      const oldest = this.recallCache.keys().next()
      if (!oldest.done) this.recallCache.delete(oldest.value)
    }
    this.recallCache.set(key, {
      block,
      expiresAt: new Date(Date.parse(this.clock()) + ttl).toISOString(),
    })
  }

  /** Ambiguous follow-ups cannot be retrieved without rewriting. */
  private shouldRewrite(query: string, session: ButlerSessionRecord): boolean {
    const trimmed = query.trim()
    if (trimmed.length === 0) return false
    if (session.messages.length === 0) return false
    return trimmed.length <= 8 || REWRITE_HINT.test(trimmed)
  }

  private async rewriteQuery(
    session: ButlerSessionRecord,
    query: string,
    traces: string[],
  ): Promise<string | null> {
    const history = session.messages
      .filter((message) => message.role !== "system")
      .slice(-6)
      .map((message) => `${roleLabel(message.role)}：${clip(message.content, 160)}`)
      .join("\n")
    try {
      const completion = await this.options.model.complete({
        messages: [
          {
            role: "system",
            content:
              "把当前问题改写成一个不依赖上下文、可直接检索的短句。只输出改写后的查询，不要解释，不要引号。",
          },
          { role: "user", content: `最近对话：\n${history}\n\n当前问题：${query}` },
        ],
        context: { conversationId: session.conversationId },
      })
      const rewritten = completion.content
        .trim()
        .replace(/^["'「『]|["'」』]$/g, "")
        .slice(0, 120)
      return rewritten.length > 0 ? rewritten : null
    } catch (error) {
      traces.push("memory:rewrite:error")
      this.logger.warn("[butler] query rewrite failed", error)
      return null
    }
  }

  private compactSession(session: ButlerSessionRecord, now: string): ButlerSessionRecord {
    // Keep window-1 prior turns so that after this turn is persisted the
    // transcript still holds exactly `windowTurns` turns.
    const keepPrev = Math.max(1, this.options.windowTurns ?? DEFAULT_WINDOW_TURNS) - 1
    const turns = splitTurns(session.messages)
    if (turns.length <= keepPrev) return session
    const overflow = turns.slice(0, turns.length - keepPrev)
    let summary = session.summary
    for (const turn of overflow) summary = this.mergeSummary(summary, turn)
    const kept = keepPrev === 0 ? [] : turns.slice(-keepPrev).flat()
    return {
      ...session,
      messages: kept,
      ...(summary === undefined ? {} : { summary }),
      updatedAt: now,
    }
  }

  /** Folds the oldest turns into the summary until the prompt fits. */
  private enforcePromptBudget(
    session: ButlerSessionRecord,
    memoryBlock: string,
    current: string,
    now: string,
    basePrompt?: string,
  ): ButlerSessionRecord {
    const max = this.options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS
    const base =
      (basePrompt ?? this.options.systemPrompt ?? DEFAULT_BUTLER_SYSTEM_PROMPT).length +
      memoryBlock.length
    let turns = splitTurns(session.messages)
    let summary = session.summary
    let size = turns.reduce((total, turn) => total + turnChars(turn), 0)
    let changed = false
    while (size + base + current.length + (summary?.length ?? 0) > max && turns.length > 1) {
      const oldest = turns[0]
      if (!oldest) break
      summary = this.mergeSummary(summary, oldest)
      size -= turnChars(oldest)
      turns = turns.slice(1)
      changed = true
    }
    if (!changed) return session
    return {
      ...session,
      messages: turns.flat(),
      ...(summary === undefined ? {} : { summary }),
      updatedAt: now,
    }
  }

  private mergeSummary(
    summary: string | undefined,
    turn: readonly ButlerMessage[],
  ): string | undefined {
    const digest = turnDigest(turn)
    if (digest.length === 0) return summary
    const merged = summary === undefined || summary.length === 0 ? digest : `${summary}\n${digest}`
    return truncateTail(merged, this.options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  }

  private async extractSummary(transcript: string): Promise<{
    summary: string
    profile?: ButlerSessionSummaryEvent["profile"]
    facts?: readonly ButlerMemoryFact[]
  }> {
    const fallback = transcriptFallback(transcript)
    let raw = ""
    try {
      const completion = await this.options.model.complete({
        messages: [
          { role: "system", content: SUMMARY_PROMPT },
          { role: "user", content: transcript },
        ],
      })
      raw = completion.content
    } catch (error) {
      this.logger.warn("[butler] summary model call failed", error)
      return { summary: fallback }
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

function roleLabel(role: ButlerMessage["role"]): string {
  switch (role) {
    case "user":
      return "用户"
    case "assistant":
      return "助手"
    case "tool":
      return "工具"
    default:
      return "系统"
  }
}

/** One turn = a user message plus the assistant/tool messages it produced. */
function splitTurns(messages: readonly ButlerMessage[]): ButlerMessage[][] {
  const turns: ButlerMessage[][] = []
  for (const message of messages) {
    const current = turns[turns.length - 1]
    if (message.role === "user" || current === undefined) {
      turns.push([message])
    } else {
      current.push(message)
    }
  }
  return turns
}

function turnChars(turn: readonly ButlerMessage[]): number {
  return turn.reduce((total, message) => total + message.content.length, 0)
}

function turnDigest(turn: readonly ButlerMessage[]): string {
  const user = turn.find((message) => message.role === "user")?.content ?? ""
  const assistant = turn
    .filter((message) => message.role === "assistant")
    .map((message) => message.content.trim())
    .filter((text) => text.length > 0)
    .join(" ")
  const parts: string[] = []
  if (user.trim().length > 0) parts.push(`用户：${clip(user, 120)}`)
  if (assistant.length > 0) parts.push(`助手：${clip(assistant, 180)}`)
  return parts.join("｜")
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

/** Keeps the newest part of a rolling summary. */
function truncateTail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max)}`
}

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
  return `${task.taskId}（${taskStatusLabel(task.status)}${suffix}）${result}`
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

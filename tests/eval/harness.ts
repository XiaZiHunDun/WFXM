/**
 * Eval scenario harness — runs a scripted `LLMAdapter` through `ButlerRuntime`
 * and captures metrics per scenario.
 *
 * Each scenario is a vitest test that calls `runEvalScenario({...})`,
 * asserts expectations, and reads `result.metrics` + `result.painPoints`.
 * The harness produces deterministic metrics for the same scripted adapter.
 */
import { Effect } from "effect"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createRuntimeStore } from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import { makeWiring, type Wiring } from "@butler/api/bootstrap/wiring.js"
import {
  ButlerRuntime,
  MemoryButlerSessionStore,
  type ButlerModelPort,
  type ButlerTaskPort,
  type ButlerTaskRef,
} from "@butler/runtime/butler/index.js"
import type { ButlerMessage, ButlerSessionStore } from "@butler/ports/core/butler-session.js"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { LLMAdapter, LLMMessage, LLMTool } from "@butler/adapters"
import type { ModelDecisionTag } from "@butler/domain/runtime.js"
import { detectPainPoints, type EvalMetrics, type EvalResult } from "./metrics.js"

/** Adapter that exposes call counters — extends LLMAdapter with introspection. */
export interface InstrumentedAdapter {
  readonly adapter: LLMAdapter
  readonly callCount: () => number
  readonly getCalls: () => readonly { messagesCount: number; toolsCount: number }[]
  readonly latencyByCall?: () => readonly number[]
}

export interface RunScenarioInput {
  readonly name: string
  readonly content: string
  readonly fromUserId?: string
  readonly projectId?: string
  readonly conversationId?: string
  readonly env?: Readonly<Record<string, string>>
  readonly adapter: InstrumentedAdapter
  readonly allowedToolNames?: readonly string[]
  /** Optional hook: runs after wiring setup but before the butler turn. Use to
   *  pre-seed conversation state for long-history / conflict scenarios. */
  readonly beforeLoop?: (ctx: { readonly wiring: Wiring }) => Promise<void>
  /** Reuse an existing DB + session store across turns in the same test. */
  readonly harness?: EvalHarness
}

export interface EvalHarness {
  readonly wiring: Wiring
  readonly db: Awaited<ReturnType<typeof makeTestDb>>
  /** 跨轮复用的管家会话存储；长历史场景直接检查压缩结果。 */
  readonly store: ButlerSessionStore
}

/** Build a shared DB + wiring once and reuse it across turns in a multi-turn
 *  eval scenario. The caller is responsible for `closeEvalHarness` in afterEach. */
export async function makeEvalHarness(): Promise<EvalHarness> {
  const db = await makeTestDb()
  const bridge = new EventBridge({ db: db.db, workerId: "w-eval" })
  const runtimeStore = createRuntimeStore(db.db)
  const runEngine = new RunEngine(runtimeStore)
  const wiring: Wiring = makeWiring({
    bridge,
    workerId: "w-eval",
    runtimeStore,
    runEngine,
    db: db.db,
    backfillConversation: async () => undefined,
  })
  return { wiring, db, store: new MemoryButlerSessionStore() }
}

export async function closeEvalHarness(harness: EvalHarness): Promise<void> {
  await harness.db.close()
}

/** Butler 会话里有一小段长期记忆，`recall_history` 才会出现在工具清单里。 */
function memoryPort(): ButlerMemoryPort {
  return {
    async recordSessionSummary() {
      /* no-op */
    },
    async rememberUserMemory() {
      /* no-op */
    },
    async recallUserMemory() {
      return [{ title: "用户画像", text: "偏好先结论后细节" }]
    },
  }
}

/** 任务端口只维护内存状态；评测不真正启动任务层。 */
function taskPort(): ButlerTaskPort {
  const tasks: ButlerTaskRef[] = []
  return {
    async start(input) {
      const ref: ButlerTaskRef = {
        taskId: `task-${tasks.length + 1}`,
        projectId: input.projectId,
        status: "idle",
      }
      tasks.push(ref)
      return ref
    },
    async status(taskId) {
      return tasks.find((task) => task.taskId === taskId) ?? null
    },
    async list(projectId) {
      return projectId === undefined ? tasks : tasks.filter((task) => task.projectId === projectId)
    },
  }
}

function toLlmMessages(messages: readonly ButlerMessage[]): readonly LLMMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.contentParts === undefined
      ? {}
      : { contentParts: message.contentParts as LLMMessage["contentParts"] }),
    ...(message.toolCalls === undefined
      ? {}
      : {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: { ...call.args },
          })),
        }),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolName === undefined ? {} : { toolName: message.toolName }),
  }))
}

/** 跨多次 LLM 调用累计 token 用量（供体验指标使用）。 */
interface UsageAccumulator {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/** 把脚本化 `LLMAdapter` 桥接成管家模型端口（Effect → Promise）。 */
function toModelPort(adapter: LLMAdapter, usageAcc: UsageAccumulator): ButlerModelPort {
  return {
    async complete({ messages, tools }) {
      const opts: { tools?: readonly LLMTool[] } | undefined =
        tools === undefined
          ? undefined
          : {
              tools: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: {
                  type: "object",
                  ...(tool.parameters.properties === undefined
                    ? {}
                    : { properties: tool.parameters.properties }),
                  ...(tool.parameters.required === undefined
                    ? {}
                    : { required: tool.parameters.required }),
                },
              })),
            }
      const response = await Effect.runPromise(adapter.complete(toLlmMessages(messages), opts))
      if (response.usage !== undefined) {
        usageAcc.inputTokens += response.usage.inputTokens
        usageAcc.outputTokens += response.usage.outputTokens
        usageAcc.totalTokens += response.usage.totalTokens
      }
      return {
        content: response.content,
        ...(response.toolCalls.length === 0
          ? {}
          : {
              toolCalls: response.toolCalls.map((call) => ({
                id: call.id,
                name: call.name,
                args: { ...call.args },
              })),
            }),
        ...(response.usage === undefined ? {} : { usage: { ...response.usage } }),
      }
    },
  }
}

/** 从管家 trace 中取本轮迭代次数与已执行的工具调用。 */
function summarizeTraces(traces: readonly string[]): {
  readonly iterations: number
  readonly capabilityCalls: readonly string[]
} {
  const capabilityCalls: string[] = []
  let iterations = 0
  for (const trace of traces) {
    if (trace.startsWith("agent:iteration:")) iterations += 1
    const tool = /^tool:([a-z][a-z_0-9]*):(ok|error)$/.exec(trace)
    if (tool?.[1]) capabilityCalls.push(tool[1])
  }
  return { iterations, capabilityCalls }
}

interface ScenarioRun {
  readonly reply: string
  readonly traces: readonly string[]
  readonly route: "rule" | "agent"
  readonly usage: UsageAccumulator
}

async function runButlerTurn(
  input: RunScenarioInput,
  store: ButlerSessionStore,
  conversationId: string,
): Promise<ScenarioRun> {
  const usageAcc: UsageAccumulator = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const butler = new ButlerRuntime({
    model: toModelPort(input.adapter.adapter, usageAcc),
    tasks: taskPort(),
    memory: memoryPort(),
    store,
    clock: () => "2026-12-16T10:00:00.000Z",
    logger: { warn: () => undefined },
  })
  const result = await butler.handle({
    conversationId,
    userId: input.fromUserId ?? "owner-eval",
    projectId: input.projectId ?? "p-eval",
    content: input.content,
    ...(input.allowedToolNames === undefined ? {} : { allowedTools: input.allowedToolNames }),
  })
  return { reply: result.reply, traces: result.traces, route: result.route, usage: usageAcc }
}

function metricsFromRun(args: {
  readonly scenario: string
  readonly setupMs: number
  readonly loopStart: number
  readonly totalStart: number
  readonly adapter: InstrumentedAdapter
  readonly run: ScenarioRun
}): EvalMetrics {
  const { iterations, capabilityCalls } = summarizeTraces(args.run.traces)
  const capabilitiesByName: Record<string, number> = {}
  for (const name of capabilityCalls) {
    capabilitiesByName[name] = (capabilitiesByName[name] ?? 0) + 1
  }
  return {
    scenario: args.scenario,
    setupMs: args.setupMs,
    loopMs: Date.now() - args.loopStart,
    totalMs: Date.now() - args.totalStart,
    iterations,
    llmCalls: args.adapter.callCount(),
    capabilityCalls,
    capabilitiesByName,
    // 管家只有 rule / agent 两条路由：rule 视为确定性收口（Finish），
    // agent 视为模型给出的 Respond。
    finalDecision: (args.run.route === "agent" ? "Respond" : "Finish") as ModelDecisionTag,
    reply: args.run.reply,
    replyLength: args.run.reply.length,
    errors: [],
    traces: args.run.traces,
    success: false,
    inputTokens: args.run.usage.inputTokens,
    outputTokens: args.run.usage.outputTokens,
    totalTokens: args.run.usage.totalTokens,
  }
}

function failedMetrics(args: {
  readonly scenario: string
  readonly setupMs: number
  readonly loopStart: number
  readonly totalStart: number
  readonly adapter: InstrumentedAdapter
  readonly errors: readonly string[]
}): EvalMetrics {
  return {
    scenario: args.scenario,
    setupMs: args.setupMs,
    loopMs: Date.now() - args.loopStart,
    totalMs: Date.now() - args.totalStart,
    iterations: 0,
    llmCalls: args.adapter.callCount(),
    capabilityCalls: [],
    capabilitiesByName: {},
    finalDecision: null,
    reply: "",
    replyLength: 0,
    errors: args.errors,
    traces: [],
    success: false,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  }
}

export async function runEvalScenario(input: RunScenarioInput): Promise<EvalResult> {
  const totalStart = Date.now()
  const harness = input.harness
  const db = harness ? harness.db : await makeTestDb()
  const bridge = harness?.wiring.eventBridge ?? new EventBridge({ db: db.db, workerId: "w-eval" })
  const runtimeStore = harness?.wiring.runtimeStore ?? createRuntimeStore(db.db)
  const runEngine = harness?.wiring.runEngine ?? new RunEngine(runtimeStore)
  const wiring: Wiring =
    harness?.wiring ??
    makeWiring({
      bridge,
      workerId: "w-eval",
      runtimeStore,
      runEngine,
      db: db.db,
      backfillConversation: async () => undefined,
    })
  const store = harness?.store ?? new MemoryButlerSessionStore()
  const setupMs = Date.now() - totalStart
  const conversationId = input.conversationId ?? `c-eval-${Math.random().toString(36).slice(2, 10)}`

  const loopStart = Date.now()
  let metrics: EvalMetrics
  let successFlag = false
  try {
    if (input.beforeLoop) {
      await input.beforeLoop({ wiring })
    }
    const run = await runButlerTurn(input, store, conversationId)
    metrics = metricsFromRun({
      scenario: input.name,
      setupMs,
      loopStart,
      totalStart,
      adapter: input.adapter,
      run,
    })
    if (!harness) await db.close()
    successFlag = true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (process.env["EVAL_DEBUG"]) {
      // eslint-disable-next-line no-console -- optional debug output behind EVAL_DEBUG=1
      console.error(`[eval:${input.name}] throw:`, msg)
      if (err instanceof Error && err.stack) {
        // eslint-disable-next-line no-console -- optional debug output behind EVAL_DEBUG=1
        console.error(err.stack)
      }
    }
    metrics = failedMetrics({
      scenario: input.name,
      setupMs,
      loopStart,
      totalStart,
      adapter: input.adapter,
      errors: [msg],
    })
    if (!harness) await db.close()
  }

  const finalMetrics: EvalMetrics = { ...metrics, success: successFlag }
  const painPoints = detectPainPoints(finalMetrics)
  return { metrics: finalMetrics, painPoints }
}

/** Shape returned by `runEvalConcurrent`. */
export interface ConcurrentEvalResult {
  readonly results: readonly EvalResult[]
  readonly wallClockMs: number
}

/** Run multiple butler turns in parallel against ONE session store — use for
 *  cross-conversation concurrency tests. Each input must use a distinct
 *  conversationId. */
export async function runEvalConcurrent(
  name: string,
  inputs: readonly RunScenarioInput[],
): Promise<ConcurrentEvalResult> {
  const totalStart = Date.now()
  const db = await makeTestDb()
  const bridge = new EventBridge({ db: db.db, workerId: "w-eval-conc" })
  const runtimeStore = createRuntimeStore(db.db)
  const runEngine = new RunEngine(runtimeStore)
  const wiring: Wiring = makeWiring({
    bridge,
    workerId: "w-eval-conc",
    runtimeStore,
    runEngine,
    db: db.db,
    backfillConversation: async () => undefined,
  })
  const store = new MemoryButlerSessionStore()

  const tasks = inputs.map(async (input, idx): Promise<EvalMetrics> => {
    const loopStart = Date.now()
    let metrics: EvalMetrics
    let successFlag = false
    try {
      if (input.beforeLoop) {
        await input.beforeLoop({ wiring })
      }
      const conversationId =
        input.conversationId ?? `c-eval-conc-${idx}-${Math.random().toString(36).slice(2, 8)}`
      const run = await runButlerTurn(input, store, conversationId)
      metrics = metricsFromRun({
        scenario: `${name}:${idx}`,
        setupMs: 0,
        loopStart,
        totalStart,
        adapter: input.adapter,
        run,
      })
      successFlag = true
    } catch (err) {
      metrics = failedMetrics({
        scenario: `${name}:${idx}`,
        setupMs: 0,
        loopStart,
        totalStart,
        adapter: input.adapter,
        errors: [err instanceof Error ? err.message : String(err)],
      })
    }
    return { ...metrics, success: successFlag }
  })

  const results = await Promise.all(tasks)
  await db.close()

  const wallClockMs = Date.now() - totalStart
  const envelope: EvalResult[] = results.map((metrics) => ({
    metrics,
    painPoints: detectPainPoints(metrics),
  }))
  // eslint-disable-next-line no-console -- optional concurrency timing
  if (process.env["EVAL_DEBUG"]) console.error(`[eval:concurrent:${name}] wall=${wallClockMs}ms`)
  return { results: envelope, wallClockMs }
}

/** Format a one-line metric summary for console output during pnpm test runs. */
export function formatMetricLine(metrics: EvalMetrics): string {
  const cap = Object.entries(metrics.capabilitiesByName)
    .map(([n, c]) => `${n}×${c}`)
    .join(",")
  const errSuffix = metrics.errors.length > 0 ? ` ERR=${metrics.errors.length}` : ""
  return [
    `[eval:${metrics.scenario}]`,
    `setup=${metrics.setupMs}ms`,
    `loop=${metrics.loopMs}ms`,
    `iter=${metrics.iterations}`,
    `llm=${metrics.llmCalls}`,
    `cap=${cap || "none"}`,
    `decision=${metrics.finalDecision ?? "(none)"}`,
    `success=${metrics.success}${errSuffix}`,
  ].join(" ")
}

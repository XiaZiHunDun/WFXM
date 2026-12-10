import type { RunTrigger } from "@butler/domain/runtime.js"
import { envTruthy } from "../bootstrap/env-util.js"
import {
  parsePendingCapabilityInput,
  type ApprovalDecision,
} from "@butler/runtime/approval-runtime.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { AgentKernel } from "@butler/runtime/agent-kernel.js"
import {
  DEFAULT_MAX_LOOP_ITERATIONS,
  runConversationLoop,
  type ConversationLoopResult,
} from "@butler/runtime/execution/index.js"
import { RunPauseForApproval } from "@butler/runtime/run-engine.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { redactTraceText } from "@butler/domain/observability/local-trace.js"
import type { ToolExecutionOutcome } from "@butler/runtime/capability-boundary.js"
import {
  computeCostUsd,
  parseLlmPricing,
  resolveCurrentLlmModel,
} from "../observability/llm-pricing.js"
import type { RunResult } from "@butler/runtime/tool-runtime.js"
import { Effect } from "effect"
import { pickLLMForRole } from "@butler/adapters"
import { findTool, llmToolsForButler, makeWeibutlerTools } from "../project/tools.js"
import { makeToolExecutor, toolTimeoutMs } from "../project/tool-boundary.js"
import { markGrantConsumed, resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import { stubReply } from "../wechat/inbound-llm.js"
import type { Wiring } from "../bootstrap/wiring.js"

export { approveWaitingStep, denyWaitingStep } from "@butler/runtime/approval-runtime.js"

export function isPendingApprovalOutcome(
  outcome: ToolExecutionOutcome,
): outcome is Extract<ToolExecutionOutcome, { pendingApproval: unknown }> {
  return (
    outcome.ok === false && "pendingApproval" in outcome && outcome.pendingApproval !== undefined
  )
}

export function toRunResult(outcome: ToolExecutionOutcome): RunResult {
  if (outcome.ok) return outcome
  return "exitCode" in outcome && typeof outcome.exitCode === "number"
    ? { ok: false, reason: outcome.reason, exitCode: outcome.exitCode }
    : { ok: false, reason: outcome.reason }
}

export function capabilityStepOutput(result: RunResult): {
  readonly output?: string
  readonly reason?: string
} {
  return result.ok
    ? { output: redactTraceText(String(result.output)) }
    : { reason: redactTraceText(result.reason) }
}

async function persistCapabilityStep(
  store: RuntimeStore,
  args: {
    readonly runId: string
    readonly capability: string
    readonly toolArgs: Readonly<Record<string, unknown>>
    readonly approvalStepId: string
    readonly grantId: string
    readonly result: RunResult
  },
): Promise<void> {
  const now = new Date()
  const stepId = crypto.randomUUID()
  await store.createStep({
    id: stepId,
    runId: args.runId,
    kind: "capability",
    status: args.result.ok ? "succeeded" : "failed",
    input: {
      capability: args.capability,
      args: args.toolArgs,
      approvalStepId: args.approvalStepId,
      grantId: args.grantId,
      resumed: true,
    },
    createdAt: now,
  })
  await store.updateStep({
    stepId,
    output: capabilityStepOutput(args.result),
    updatedAt: now,
  })
}

export function isLoopResult(value: unknown): value is ConversationLoopResult {
  return (
    !!value &&
    typeof value === "object" &&
    "reply" in value &&
    typeof (value as ConversationLoopResult).reply === "string" &&
    !("ok" in value)
  )
}

// D63 T1 (audit #9 F-08): extend formatPostExecReply with explicit per-capability
// ack prefixes. The default-branch returned raw toolOutput with no `✅` prefix,
// so owner-approved send_wechat_file / delegate_to_subagent / mcp_* returned
// raw tool output without any acknowledgement. Use the existing owner-jargon
// capabilityLabel map; fallback to the raw capability name (rare).
const CAPABILITY_LABEL: Record<string, string> = {
  write_file: "文件已写入",
  edit_file: "文件已修改",
  run_command: "命令已执行",
  send_wechat_file: "文件已发送",
  delegate_to_subagent: "已委派子代理",
  summarize_today: "今日已汇总",
  recall_history: "历史已召回",
  read_file: "文件已读取",
  get_current_time: "时间已获取",
}

function formatPostExecReply(capability: string, toolOutput: string): string {
  if (capability === "write_file") {
    return `✅ 文件已写入\n${toolOutput}`
  }
  if (capability === "run_command") {
    return `✅ 命令已执行\n\`\`\`\n${toolOutput.trim()}\n\`\`\``
  }
  const label = CAPABILITY_LABEL[capability] ?? "操作已完成"
  return `✅ ${label}\n${toolOutput}`
}

function postApprovalLoopEnabled(env: NodeJS.ProcessEnv): boolean {
  return envTruthy(env["BUTLER_V5_POST_APPROVAL_LOOP"])
}

/** 写类能力：审批通过后应继续同一轮任务，而不是只回一句「已写入」。 */
const WRITE_CAPABILITIES: ReadonlySet<string> = new Set(["write_file", "edit_file"])

/**
 * After an approved write or failed command, keep the repair/verify path.
 * Follow-up calls still pass through makeToolExecutor's normal policy and
 * require separate owner approval; the consumed grant is never reused for a
 * different capability or arguments.
 */
export function allowWriteToolsAfterApproval(capability: string): boolean {
  // A successful diagnostic command may reveal the exact edit needed next.
  // This only advertises write tools; each new write still needs its own grant.
  return capability === "run_command" || WRITE_CAPABILITIES.has(capability)
}

export function allowCommandToolsAfterApproval(capability: string, execFailed: boolean): boolean {
  // Successful commands keep the legacy no-immediate-shell behavior. Failed
  // commands need one bounded repair/verification path; deferTesting can still
  // remove commands independently of write access.
  return (
    (WRITE_CAPABILITIES.has(capability) && !execFailed) ||
    (capability === "run_command" && execFailed)
  )
}

export function allowExecToolsAfterApproval(capability: string, execFailed: boolean): boolean {
  return (
    allowWriteToolsAfterApproval(capability) &&
    allowCommandToolsAfterApproval(capability, execFailed)
  )
}

function substantiveUserGoals(messages: readonly string[]): string[] {
  return (
    messages
      .map((text) => text.trim())
      .filter((text) => text !== "" && !/^(?:确认|拒绝|同意|取消|y|yes|n|no)$/i.test(text))
      // Continuation prompts are synthesized by this module and persisted as
      // user turns; they must not become the next "latest owner instruction".
      .filter((text) => !text.startsWith("已批准并执行该步"))
  )
}

/** A later explicit request to run tests supersedes an earlier "not yet". */
export function shouldDeferTesting(messages: readonly string[]): boolean {
  const latest = substantiveUserGoals(messages).at(-1) ?? ""
  return /(?:暂时不要|暂时不|暂不|先不要|先别|先勿|先不)\s*(?:(?:运行|执行|跑|启动|进行)[^。；\n]{0,8})?(?:测试|pytest|node\s+--test)/.test(
    latest,
  )
}

export function formatPriorUserGoals(messages: readonly string[]): string {
  const priorUserMessages = substantiveUserGoals(messages).slice(-2)
  if (priorUserMessages.length === 0) return ""
  return (
    `\n此前用户请求（按时间顺序，最后一条是最新要求并覆盖与之冲突的旧限制；` +
    `例如旧的“暂时不要测试/不要修改”可被后续“修复后运行测试/开始修改”覆盖）：\n` +
    priorUserMessages.map((text, index) => `${index + 1}. ${text}`).join("\n") +
    `\n必须继续完成最新目标，不要只重复建议。\n`
  )
}

export function buildPostApprovalUserContent(args: {
  readonly toolOutput: string
  readonly execFailed: boolean
  readonly originalGoal?: string
  readonly deferTesting?: boolean
  readonly commandsAllowed?: boolean
  readonly capability?: string
}): string {
  const originalGoal = args.originalGoal ?? ""
  if (args.deferTesting === true) {
    return (
      `已批准并执行该步，结果：\n${args.toolOutput}\n${originalGoal}` +
      `最新用户目标明确要求暂时不要运行测试。本轮不要再申请 run_command 或任何测试命令；` +
      `如还需修复，只做必要的源码读取和最小 edit_file/write_file（仍需 owner 确认），` +
      `完成当前修改或说明阻塞后用中文 Respond，等待用户下一步明确指令。`
    )
  }
  return args.execFailed
    ? `已批准并执行该步，但操作失败或命令以非零状态结束，输出：\n${args.toolOutput}\n` +
        `${originalGoal}` +
        (args.capability === undefined || args.capability === "run_command"
          ? `请继续完成用户目标：先定位真实失败，再用最小修改修复并重新验证。` +
            `在本轮尚未成功修改文件之前，禁止再次请求刚才已经失败的同一测试/命令；` +
            `如果已经能从输出和源码确定修复，直接发起 edit_file（或必要时 write_file），不要先重复测试。` +
            `语法/导出错误按首个报错的文件和行号做最小编辑，不要再枚举目录或搜索无关历史。` +
            `重新验证时沿用用户明确指定的测试文件和命令，不要自行换成更宽泛的测试目录。`
          : args.capability === "write_file" || args.capability === "edit_file"
            ? `写入/编辑未成功。请根据失败原因用正确参数重试必要的最小修改，或如实说明阻塞；` +
              `本轮不要申请 run_command，也不要声称修改已经生效。`
            : `刚才的操作未成功。请根据失败原因和该能力的正确参数决定是否重试，或如实说明阻塞；` +
              `不要声称操作已经生效，本轮不要申请 run_command。`) +
        `新的 write_file/edit_file/run_command 仍需 owner 单独确认。`
    : `已批准并执行该步，结果：\n${args.toolOutput}\n${originalGoal}` +
        `请用中文继续完成用户目标；需要时可调用工具。` +
        `命令退出码为 0 或脚本能运行，不等于用户要求的修改、修复或验证已经完成；` +
        `先对照最新真实目标和命令实际输出判断产物是否已达成。` +
        `如果该命令只是探测、打印、空写或没有产生目标改动，不得直接宣称完成；` +
        `应继续发起必要的 read_file/edit_file/write_file，或如实说明尚未完成及阻塞。` +
        (args.commandsAllowed === false
          ? `本轮不要再次申请 run_command；如需修复，直接发起必要的 write_file/edit_file（仍需 owner 确认），然后 Respond，测试留给下一步或由驱动独立执行。`
          : `如果用户已给出测试命令且尚未验证，直接申请执行该命令。`) +
        `不要重复读取刚修改的文件、重读测试、查历史或 recall。` +
        `如需重新验证，沿用用户明确指定的测试文件和命令，不要自行换成更宽泛的测试目录。`
}

/**
 * Phase 7 fix F15: the resumed loop used to hard-code DEFAULT_MAX_LOOP_ITERATIONS
 * (5) even when the main loop ran with a larger budget, so an approved write was
 * followed by "本轮不能再调用工具" mid-task. Read the same env override.
 */
export function resolvePostApprovalIterations(env: NodeJS.ProcessEnv): number {
  const raw = (env["BUTLER_V5_MAX_LOOP_ITERATIONS"] ?? "").trim()
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_MAX_LOOP_ITERATIONS
}

/**
 * After the approved capability succeeds, continue with the full multi-turn
 * conversation loop (tools allowed) so resume is not limited to a single
 * phrasing Step.
 */
async function continueLoopAfterCapability(args: {
  readonly wiring: Wiring
  readonly runId: string
  readonly conversationId: string
  readonly subject: string
  readonly capability: string
  readonly toolOutput: string
  /** 审批执行的 exec 以非零退出结束：必须继续对话，让模型解释/给下一步。 */
  readonly execFailed?: boolean
  readonly turnId?: string | null
  readonly env: NodeJS.ProcessEnv
  readonly wechatUserId?: string
  readonly wechatContextToken?: string
}): Promise<string> {
  /** F-10: approval replies must be replayable like any other assistant turn. */
  const persistReply = async (content: string): Promise<void> => {
    try {
      await args.wiring.runtimeStore.appendMessage({
        messageId: crypto.randomUUID(),
        conversationId: args.conversationId,
        role: "assistant",
        content: { text: content },
        triggerSource: "api",
        idempotencyKey: `assistant:approval:${args.runId}:${crypto.randomUUID()}`,
        createdAt: new Date(),
      })
    } catch (err) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[approval-resume] appendMessage failed:", err)
    }
  }

  if (args.capability === "run_command" && !args.execFailed && !postApprovalLoopEnabled(args.env)) {
    const reply = formatPostExecReply(args.capability, args.toolOutput)
    const now = new Date()
    const stepId = crypto.randomUUID()
    await args.wiring.runtimeStore.createStep({
      id: stepId,
      runId: args.runId,
      kind: "result",
      status: "succeeded",
      input: { afterCapability: args.capability, source: "exec_direct" },
      createdAt: now,
    })
    await args.wiring.runtimeStore.updateStep({
      stepId,
      output: { reply },
      updatedAt: now,
    })
    await persistReply(reply)
    return reply
  }

  const adapter = pickLLMForRole(args.env, "plan")
  if (!adapter) {
    const reply = args.execFailed ? `操作没有完成：${args.toolOutput}` : args.toolOutput
    const now = new Date()
    const stepId = crypto.randomUUID()
    await args.wiring.runtimeStore.createStep({
      id: stepId,
      runId: args.runId,
      kind: "result",
      status: "succeeded",
      input: { afterCapability: args.capability, source: "tool_fallback" },
      createdAt: now,
    })
    await args.wiring.runtimeStore.updateStep({
      stepId,
      output: { reply },
      updatedAt: now,
    })
    await persistReply(reply)
    return reply
  }
  const kernel = new AgentKernel({
    bridge: args.wiring.eventBridge,
    conversationId: args.conversationId,
    projectId: "approval-resume",
    actor: { kind: "agent", id: "approval-resume" },
  })
  // D60 T2.7 (audit #3 F-11): the raw capability name stays in the kernel
  // user_content (LLM uses it to know context) but the kernel output is no
  // longer echoing the operator tool id to the owner via the LLM reply.
  // Approval trace (`approval-resume: approved ${stepId} cap=${args.capability}`)
  // preserves it for §14 observability.
  let originalGoal = ""
  let userGoalMessages: string[] = []
  try {
    const history = await args.wiring.runtimeStore.listMessages(args.conversationId)
    userGoalMessages = history
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content["text"] === "string" ? message.content["text"] : "",
      )
    originalGoal = formatPriorUserGoals(userGoalMessages)
  } catch {
    // Context enrichment is best-effort; the approved tool result must still
    // reach the model when the read model is temporarily unavailable.
  }

  const deferTesting = shouldDeferTesting(userGoalMessages)
  const execFailed = args.execFailed === true
  const allowWrites = allowWriteToolsAfterApproval(args.capability)
  const allowCommands = allowCommandToolsAfterApproval(args.capability, execFailed) && !deferTesting
  const userContent = buildPostApprovalUserContent({
    toolOutput: args.toolOutput,
    execFailed,
    originalGoal,
    deferTesting,
    commandsAllowed: allowCommands,
    capability: args.capability,
  })
  try {
    await kernel.openTurn({ userMessage: { role: "user", content: userContent } })
  } catch (err) {
    // D61 T4 (audit #1 F-07): keep the original fallback behavior (return
    // toolOutput so the owner still sees the capability result), but log
    // the kernel init failure so operators can diagnose why a follow-up
    // LLM turn never ran.
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[approval-resume] kernel.openTurn failed:", err)
    return args.toolOutput
  }

  const allTools = makeWeibutlerTools({
    bridge: args.wiring.eventBridge,
    conversationId: args.conversationId,
    actor: { kind: "agent", id: "approval-resume" },
    ...(args.wechatUserId ? { wechatUserId: args.wechatUserId } : {}),
    ...(args.wechatContextToken ? { wechatContextToken: args.wechatContextToken } : {}),
    // 审批恢复说明 owner 已批准，发送类工具不再二次索要「确认发送」。
    ownerConfirmed: true,
    runtimeStore: args.wiring.runtimeStore,
    runId: args.runId,
    env: args.env,
    mcpBundle: args.wiring.mcp,
    artifactService: args.wiring.artifactService,
    // Phase 1：审批恢复后的媒体发送失败同样带问题编号。
    recordIncident: async (payload) => {
      const recorded = await args.wiring.incidentService?.record({
        stage: "media",
        errorCode: "E-TOOL-01",
        conversationId: args.conversationId,
        subject: resolveOwnerSubject(args.env, args.subject),
        runId: args.runId,
        toolName: payload.toolName ?? "send_wechat_file",
        summary: payload.summary,
        detail: payload.detail,
      })
      return recorded?.incidentId ?? null
    },
  })
  const blockedCapabilities = new Set<string>([
    ...(!allowWrites ? ["write_file", "edit_file"] : []),
    ...(!allowCommands ? ["run_command"] : []),
  ])
  const tools = allTools.filter((t) => !blockedCapabilities.has(String(t.name)))
  const allLlmTools = llmToolsForButler({ env: args.env, mcpBundle: args.wiring.mcp })
  const llmTools = allLlmTools.filter((t) => !blockedCapabilities.has(t.name))
  const toolExecutor = makeToolExecutor({
    tools,
    store: args.wiring.runtimeStore,
    runId: args.runId,
    ownerSubject: resolveOwnerSubject(args.env, args.subject),
    subject: args.subject,
    conversationId: args.conversationId,
    timeoutMsFor: toolTimeoutMs,
    ...(args.wechatUserId ? { wechatUserId: args.wechatUserId } : {}),
    mcpServerIdByCapability: args.wiring.mcp.serverIdByCapability,
  })

  const systemContent = !allowWrites
    ? "You are a helpful butler. An Owner-approved capability already ran. " +
      "Continue the task in Chinese. You may call read-only tools only in this turn."
    : deferTesting
      ? "You are a helpful butler. The latest user goal explicitly says not to run tests yet. " +
        "Do not request run_command or another test in this continuation. " +
        "Make only necessary source edits or read-only checks, then Respond and wait for the next instruction. " +
        "Every new write_file/edit_file call still requires owner confirmation."
      : "You are a helpful butler. An Owner-approved operation already ran. " +
        "Continue the original task in Chinese and finish the remaining repair and verification. " +
        (allowCommands
          ? "Use the test command already supplied by the user when verification is needed. "
          : "Do not request another run_command in this continuation; request any necessary write/edit now. ") +
        "Choose write_file or edit_file according to the requested artifact contract and never rewrite a whole large file unnecessarily. " +
        "Preserve existing export names, signatures, and caller contracts. " +
        "Avoid redundant reads, history, recall, and git inspection. " +
        "Every new write_file/edit_file/run_command call still requires owner confirmation; " +
        "when approval is required, issue exactly the needed call and stop for that approval."
  const loopResult = await runConversationLoop({
    kernel,
    messages: [
      {
        role: "system",
        content: systemContent,
      },
      { role: "user", content: userContent },
    ],
    llmTools,
    maxIterations: resolvePostApprovalIterations(args.env),
    initialTraces: [`post-approval-loop after ${args.capability}`],
    ports: {
      stubReply: () => stubReply(userContent, args.subject, "approval-resume"),
      findTool: (name) => findTool(tools, name),
      persistAssistantReply: async (content) => {
        try {
          await args.wiring.runtimeStore.appendMessage({
            messageId: crypto.randomUUID(),
            conversationId: args.conversationId,
            role: "assistant",
            content: { text: content },
            triggerSource: "api",
            idempotencyKey: `assistant:approval:${args.runId}:${Date.now()}`,
            createdAt: new Date(),
          })
        } catch (err) {
          // D61 T4 (audit #1 F-08): persist failure of the assistant
          // approval-resume message used to be silently swallowed.
          // Keep the non-fatal behavior (we still return the approval
          // result to the owner) but log the failure so operators
          // can spot conversation-history drift.
          // eslint-disable-next-line no-console -- operator log when no logger injected
          console.error("[approval-resume] appendMessage failed:", err)
        }
      },
      complete: async (msgs, toolsForLlm) => {
        const llmStartedAt = Date.now()
        // D24: pricing lookup is best-effort; missing pricing leaves
        // costUsd as null (aligned with the field's "unknown" semantics).
        const pricing = parseLlmPricing(args.env)
        const currentModel = resolveCurrentLlmModel(args.env)
        return Effect.runPromise(
          adapter.complete(msgs, { tools: toolsForLlm }).pipe(
            Effect.match({
              onFailure: (err) => {
                // D23: error trace (no usage when the call never reached the model).
                getSharedLocalTracer().record({
                  kind: "step",
                  name: "llm_call",
                  status: "error",
                  conversationId: args.conversationId,
                  runId: args.runId,
                  turnId: args.turnId ?? null,
                  subject: args.subject,
                  durationMs: Date.now() - llmStartedAt,
                  detail: {
                    reason: err instanceof Error ? err.message : String(err),
                    model: currentModel,
                    request: {
                      messages: msgs.length,
                      tools: toolsForLlm.length,
                      promptChars: msgs.reduce((sum, m) => sum + m.content.length, 0),
                    },
                  },
                })
                return {
                  ok: false as const,
                  reason: err instanceof Error ? err.message : String(err),
                }
              },
              onSuccess: (resp) => {
                // D23: success trace carries first-class `token`.
                // D24: fills costUsd when env-driven pricing is available.
                const costUsd =
                  resp.usage !== undefined && currentModel !== null
                    ? computeCostUsd(resp.usage, currentModel, pricing)
                    : null
                getSharedLocalTracer().record({
                  kind: "step",
                  name: "llm_call",
                  status: "ok",
                  conversationId: args.conversationId,
                  runId: args.runId,
                  turnId: args.turnId ?? null,
                  subject: args.subject,
                  durationMs: Date.now() - llmStartedAt,
                  ...(resp.usage !== undefined ? { token: resp.usage } : {}),
                  costUsd,
                  detail: {
                    model: currentModel,
                    request: {
                      messages: msgs.length,
                      tools: toolsForLlm.length,
                      promptChars: msgs.reduce((sum, m) => sum + m.content.length, 0),
                    },
                    response: {
                      contentChars: resp.content.length,
                      toolCallCount: resp.toolCalls.length,
                    },
                  },
                })
                return {
                  ok: true as const,
                  response: {
                    content: resp.content,
                    toolCalls: resp.toolCalls,
                    ...(resp.usage !== undefined ? { usage: resp.usage } : {}),
                  },
                }
              },
            }),
          ),
        )
      },
      executeTool: async (def, toolArgs) => {
        const outcome = await toolExecutor.execute(def, toolArgs)
        if (isPendingApprovalOutcome(outcome)) {
          throw new RunPauseForApproval({
            // D59 T3 (audit #3 F-06): drop the stepId UUID from the
            // owner-facing reply. inline-approval logic ignores the UUID
            // and resolves the pending step via
            // listWaitingApprovalStepsForConversation(...).at(-1), so the
            // UUID was misleading to the owner. stepId remains in the
            // trace below for §14 observability.
            reply: `${outcome.reason}\n回复「确认」批准，或「拒绝」取消。`,
            iterations: 0,
            toolCalls: 0,
            finalDecision: "WaitForApproval",
            traces: [`post-approval waiting ${outcome.pendingApproval.stepId}`],
          } satisfies ConversationLoopResult)
        }
        return toRunResult(outcome)
      },
    },
  })

  const now = new Date()
  const stepId = crypto.randomUUID()
  await args.wiring.runtimeStore.createStep({
    id: stepId,
    runId: args.runId,
    kind: "result",
    status: "succeeded",
    input: {
      afterCapability: args.capability,
      source: "conversation_loop",
      iterations: loopResult.iterations,
      toolCalls: loopResult.toolCalls,
    },
    createdAt: now,
  })
  await args.wiring.runtimeStore.updateStep({
    stepId,
    output: { reply: loopResult.reply, traces: loopResult.traces },
    updatedAt: now,
  })
  return loopResult.reply
}

/**
 * Resume the same Run after Owner approval: execute the pending capability
 * under the issued ScopedGrant, persist capability Step, then continue with
 * the full multi-turn conversation loop (A7+).
 */
export async function resumeApprovedCapability(
  wiring: Wiring,
  decision: ApprovalDecision,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly trigger?: RunTrigger
    readonly content?: string
    /** Phase 5 P0: inbound turn id carrying the approval reply. */
    readonly turnId?: string | null
  } = {},
): Promise<RunResult | ConversationLoopResult> {
  const env = options.env ?? process.env
  const pending = parsePendingCapabilityInput(decision.step.input)
  if (!pending) {
    return { ok: false, reason: "invalid pending capability step" }
  }
  getSharedLocalTracer().record({
    kind: "approval",
    name: "approval_resume",
    status: "ok",
    turnId: options.turnId ?? null,
    conversationId: pending.conversationId,
    runId: decision.runId,
    stepId: decision.step.id,
    capability: pending.capability,
    detail: { grantId: decision.grant.id },
  })

  const out = await wiring.runEngine.resumeRun(
    {
      runId: decision.runId,
      conversationId: pending.conversationId,
      content: options.content ?? "确认",
      messageId: `approval-resume:${decision.step.id}`,
      ...(options.turnId ? { turnId: options.turnId } : {}),
    },
    async (ctx) => {
      const failRun = async (reason: string): Promise<RunResult> => {
        const current = await wiring.runtimeStore.getRun(ctx.runId)
        if (current?.status === "running") {
          await wiring.runtimeStore.transitionRunStatus(
            current.id,
            current.version,
            "failed",
            new Date(),
          )
        }
        return { ok: false, reason }
      }

      const tools = makeWeibutlerTools({
        bridge: wiring.eventBridge,
        conversationId: pending.conversationId,
        actor: { kind: "agent", id: "approval-resume" },
        ...(pending.wechatUserId ? { wechatUserId: pending.wechatUserId } : {}),
        ...(pending.wechatContextToken ? { wechatContextToken: pending.wechatContextToken } : {}),
        ownerConfirmed: true,
        runtimeStore: wiring.runtimeStore,
        runId: ctx.runId,
        env,
        mcpBundle: wiring.mcp,
        artifactService: wiring.artifactService,
        // Phase 1：审批恢复后的媒体发送失败同样带问题编号。
        recordIncident: async (payload) => {
          const recorded = await wiring.incidentService?.record({
            stage: "media",
            errorCode: "E-TOOL-01",
            conversationId: pending.conversationId,
            subject: resolveOwnerSubject(env, pending.subject),
            runId: ctx.runId,
            toolName: payload.toolName ?? "send_wechat_file",
            summary: payload.summary,
            detail: payload.detail,
          })
          return recorded?.incidentId ?? null
        },
      })
      const def = findTool(tools, pending.capability)
      if (!def) {
        return failRun(`unknown capability: ${pending.capability}`)
      }
      const executor = makeToolExecutor({
        tools,
        store: wiring.runtimeStore,
        runId: ctx.runId,
        ownerSubject: resolveOwnerSubject(env, pending.subject),
        subject: pending.subject,
        conversationId: pending.conversationId,
        timeoutMsFor: toolTimeoutMs,
        grant: decision.grant,
        mcpServerIdByCapability: wiring.mcp.serverIdByCapability,
      })
      const outcome = await executor.execute(def, pending.args)
      if (isPendingApprovalOutcome(outcome)) {
        return failRun(outcome.reason)
      }
      const result = toRunResult(outcome)
      await persistCapabilityStep(wiring.runtimeStore, {
        runId: ctx.runId,
        capability: pending.capability,
        toolArgs: pending.args,
        approvalStepId: decision.step.id,
        grantId: decision.grant.id,
        result,
      })

      if (options.trigger) {
        await wiring.runtimeStore.appendAuditEvent({
          auditId: crypto.randomUUID(),
          runId: decision.runId,
          conversationId: pending.conversationId,
          // D66 T1b-apps-api: thread request-scoped correlation. Approval
          // resume is part of an existing run; reuse the runId as the
          // correlation context so audit queries can group all resume/exec
          // events by the originating run.
          correlationId: ctx.runId ?? decision.runId ?? null,
          action: "approval.resume",
          subject: options.trigger.subject,
          detail: {
            stepId: decision.step.id,
            triggerSource: options.trigger.source,
            trustLevel: options.trigger.trustLevel,
            idempotencyKey: options.trigger.idempotencyKey,
            triggerPayload: options.trigger.payload,
            sameRun: true,
          },
          createdAt: new Date(),
        })
      }

      // D61 T4 (audit #1 F-06): consume the grant BEFORE the result.ok
      // check + continueLoopAfterCapability. Previously a transient
      // downstream failure (e.g. continueLoopAfterCapability throwing)
      // could leave the grant unconsumed, allowing a duplicate capability
      // execution on owner-driven retry. Consuming up-front is safe because
      // persistCapabilityStep already recorded the attempt.
      await markGrantConsumed(wiring.runtimeStore, decision.grant)
      // F-09: a failed capability is handed back to the model below instead of
      // terminalizing the Run, so the owner gets an explanation and a next step.

      // 非零退出（exitCode 存在）走这里：Run 继续，模型拿到命令输出。
      const reply = await continueLoopAfterCapability({
        wiring,
        runId: ctx.runId,
        conversationId: pending.conversationId,
        subject: pending.subject,
        capability: pending.capability,
        toolOutput: result.ok ? String(result.output) : result.reason,
        execFailed: !result.ok,
        turnId: options.turnId ?? null,
        env,
        ...(pending.wechatUserId ? { wechatUserId: pending.wechatUserId } : {}),
        ...(pending.wechatContextToken ? { wechatContextToken: pending.wechatContextToken } : {}),
      })
      await wiring.runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: decision.runId,
        conversationId: pending.conversationId,
        // D66 T1b-apps-api: thread request-scoped correlation. Approval
        // executed is part of an existing run; reuse the runId as the
        // correlation context so audit queries can group all resume/exec
        // events by the originating run.
        correlationId: ctx.runId ?? decision.runId ?? null,
        action: "approval.executed",
        subject: pending.subject,
        detail: {
          stepId: decision.step.id,
          capability: pending.capability,
          output: reply,
          sameRun: true,
          continuedLoop: true,
        },
        createdAt: new Date(),
      })
      return { ok: true as const, output: reply }
    },
  )

  // Preserve a nested approval's decision and traces for the inbound channel;
  // collapsing it to RunResult made a new WaitForApproval look like Respond.
  return out
}

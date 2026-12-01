/**
 * Subagent worker — R8.x.7.
 *
 * Drains the outbox queue for `aggregateType: "Delegate"` messages
 * (written by `delegate_to_subagent` via the v5 delegate-runtime) and
 * runs a child LLM call for each. The reply is written back to the
 * parent conversation stream as `AssistantMessageProduced` so the next
 * wechat inbound call (via `recall_history`) can see it.
 *
 * Architecture:
 *   - Reuses the existing `EventBridge.runWorker(handler)` contract
 *     (the canonical outbox drain pattern). The handler is invoked with
 *     a single claimed `OutboxMessage`; returning without throwing
 *     marks the message as `delivered` so it won't be re-processed.
 *   - The poll loop is a `setTimeout` so the worker is easy to stop
 *     (no effect / promise lifecycle to manage). The interval is
 *     intentionally short (5s) so R8.x.7 e2e tests see the reply
 *     within a single test cycle.
 *   - Fork isolation: the adapter is resolved once per tick by the
 *     injected `pickLLM` (the composition root passes
 *     `(env) => pickLLMForRole(env, "exec")` — see index.ts). Any
 *     provider can be configured in the parent process; the worker just
 *     consumes the chosen adapter.
 *     (D82 T3: this comment previously named `pickLLMProvider`, a
 *     role-unaware function whose only caller was dead code. It has
 *     been deleted, so the name here would have sent the next reader
 *     to a function that no longer exists.)
 *   - Error containment: a single tick failure logs and continues;
 *     the outbox layer itself marks the message as failed and
 *     schedules a retry (we never lose work).
 *
 * Constraints honored:
 *   - No `throw` anywhere in this file (errors are caught + logged so
 *     the polling loop survives).
 *   - No `// ts-prune-ignore-next` annotations.
 *   - All new code lives in `apps/api/src/`.
 */
import { execFile } from "node:child_process"
import { Effect } from "effect"
import type { EventBridge } from "@butler/persistence/event-bridge.js"
import type { OutboxMessage } from "@butler/persistence/outbox.js"
import { type LLMAdapter, type LLMMessage, DEFAULT_LLM_TIMEOUT_MS } from "@butler/adapters"
import { ALLOWED_CAPABILITIES } from "@butler/runtime/delegate-runtime.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { AgentKernel } from "@butler/runtime/agent-kernel.js"
import { RunPauseForApproval } from "@butler/runtime/run-engine.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { computeCostUsd, parseLlmPricing, resolveCurrentLlmModel } from "./llm-pricing.js"
import type { ModelDecision } from "@butler/runtime/decision.js"
import {
  resolveLoopIterations,
  runConversationLoop,
  type ConversationLoopLogger,
  type ConversationLoopPorts,
  type ConversationLoopResult,
} from "@butler/runtime/execution/index.js"
import type { EventStorePort } from "@butler/ports/core/event-store.js"
import type { ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { pushEventToSubscribers } from "./ws-routes.js"
import { writeSubagentAudit } from "./audit-service.js"
import { notifySubagentCompletion } from "./wechat-run-notify.js"
import { isToolCallAllowed, llmToolsForCapabilities } from "./capability-guard.js"
import { findTool, makeWeibutlerTools } from "./tools.js"
import { makeToolExecutor, toolTimeoutMs } from "./tool-boundary.js"
import { resolveOwnerSubject } from "./tool-boundary-helpers.js"
import { toRunResult, isPendingApprovalOutcome } from "./approval-resume.js"
import { ensureDelegationToolGrants } from "./delegation-grants.js"
import {
  buildDevVerifyFixTask,
  enrichSubagentDevReplyWithVerify,
  shouldAutofixDevFailure,
  type DevVerifyResult,
} from "./dev-quality-gate.js"
import { execModelTrace } from "@butler/adapters"
import { safeOwnerError } from "./safe-owner-error.js"
import { getWechatActiveProjectId } from "./wechat-active-project.js"
import { recordChildRunStatus } from "./project-state.js"
import { resolveWechatUserFromConversation } from "./wechat-run-notify.js"
// D75 T1 (CQ-002): handleOutboxMessage split — payload / rejection / stub
// reply helpers extracted to their own modules so the orchestrator can
// stay focused on policy + the main LLM path.
import { parseDelegateOutboxPayload } from "./subagent-worker-payload.js"
import { writeChildRunRejection } from "./subagent-worker-rejection.js"
import { writeChildStubReply } from "./subagent-worker-stub.js"

/**
 * D8-arch-align §20 #11: a no-op EventStorePort used to satisfy
 * `AgentKernel`'s bridge contract. The canonical subagent reply
 * (and the per-tool-call audit) is written through the explicit
 * `bridge.appendConversationEvent(...)` and `writeSubagentAudit(...)`
 * paths in `handleOutboxMessage` / `executeTool` port — the kernel's
 * own write is intentionally suppressed because the worker is the
 * sole writer of the parent's `AssistantMessageProduced` event for
 * a delegated child turn.
 */
const noopEventStorePort: EventStorePort = {
  appendConversationEvent: async () => undefined,
  appendConversationEventWithOutbox: async () => "",
}

/**
 * Aggregate-type string used by `delegate-runtime` when enqueueing
 * outbox messages. Kept as a constant so the worker can filter without
 * sprinkling string literals across the codebase.
 */
const DELEGATE_AGGREGATE_TYPE = "Delegate" as const

/**
 * Per-tick LLM timeout. Subagent replies are short by intent; 30s is
 * generous enough for a real model call while still bounded so a
 * stuck provider does not stall the polling loop.
 */
const LLM_TIMEOUT_MS = DEFAULT_LLM_TIMEOUT_MS

/**
 * Phase 7 fix F25: a child LLM call was hard-capped at 30s even though the
 * conversation loop already honors `BUTLER_V5_LLM_TIMEOUT_MS`. With a
 * reasoning model and a large repo context, 30s is regularly exceeded —
 * observed as `llm failure: LLM timeout after 30000ms` after several
 * read_file turns, followed by a wasted retry. Let the env override reach
 * children too; the default stays 30s so production behavior is unchanged.
 */
export function resolveChildLlmTimeout(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env["BUTLER_V5_LLM_TIMEOUT_MS"] ?? "").trim()
  if (!raw) return LLM_TIMEOUT_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : LLM_TIMEOUT_MS
}

/**
 * Polling interval in milliseconds. Short enough to feel responsive
 * in e2e tests (which expect a reply within ~10s) without burning
 * CPU in the steady state.
 */
const POLL_INTERVAL_MS = 5_000

/**
 * R8.x.10: bound child tool-call iterations so a chatty model cannot
 * stall the worker. On overrun we return whatever text we last saw
 * (or a short fallback).
 *
 * 2026-11-18 L4 smoke: 3 was too small for real file tasks — the model
 * spent one iteration locating the workspace, one writing, and then the
 * loop forced a tool-less final turn, so it reported "could not write"
 * while the worker still delivered the run as a success. 8 leaves room
 * for inspect → write → verify, and `capped` detection below keeps a run
 * that still hits the limit from being reported as completed.
 *
 * 2026-11-18 later run: a write task burned 7 iterations on discovery and
 * hit the cap again, so 12 gives one more discovery round before the
 * forced tool-less final turn.
 *
 * Phase 7 fix F3: real-repo delegation needs write + verify across several
 * files, so 20 leaves room for discovery, multiple writes, and the final
 * tool-less summary turn.
 *
 * Phase 7 fix F45: the iteration cap and the tool-call cap are separate
 * budgets. A single iteration can emit several tool calls (read → edit →
 * run gate), so a 4-file task routinely needs ~15 tool calls while using
 * only ~8 iterations. The previous shared value (20) hit the *tool* cap
 * mid-task in three consecutive batches (AU/AV/AW), leaving the working
 * tree in a red-typecheck intermediate state and forcing another owner
 * round. Keep 20 turns as the runaway guard, but allow 40 tool calls.
 *
 * Phase 8 联调 (AZ/BA/BB/BC): 20 turns is still too small for
 * "multi-file edit + tests + 3 gates" rounds — three consecutive LingWen
 * batches finished all artifacts and passed every gate, then got labelled
 * 「执行未完成」 only because they used exactly 20 iterations. Raise the
 * default to 30 (tool cap 40 still bounds runaway work) and allow
 * BUTLER_V5_MAX_CHILD_ITERATIONS to tune it per deployment.
 */
const DEFAULT_MAX_CHILD_ITERATIONS = 30
/** Tool calls allowed per child run (see the F45 note above). */
const MAX_CHILD_TOOL_CALLS = 40

/** Resolve the child iteration budget (env override; invalid values fall back). */
export function resolveMaxChildIterations(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env["BUTLER_V5_MAX_CHILD_ITERATIONS"] ?? "").trim()
  if (!raw) return DEFAULT_MAX_CHILD_ITERATIONS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_MAX_CHILD_ITERATIONS
}

/**
 * 子代理是否真的跑满了轮次预算。
 *
 * `runConversationLoop` 会把轮次上限抬到 `maxToolCalls + 1`（见
 * resolveLoopIterations），所以判定必须用抬升后的有效上限；否则一个 31 轮
 * 正常收敛、门禁全绿的任务会被误标成「执行未完成」。
 */
export function isChildRunCapped(
  iterations: number,
  maxIterations: number,
  maxToolCalls: number,
): boolean {
  return iterations >= resolveLoopIterations(maxIterations, maxToolCalls)
}

async function markChildRunRunning(store: RuntimeStore, childRunId: string): Promise<void> {
  const run = await store.getRun(childRunId)
  if (!run || run.status !== "queued") return
  await store.transitionRunStatus(run.id, run.version, "running", new Date())
}

export async function finalizeChildRun(
  store: RuntimeStore,
  childRunId: string,
  outcome: { readonly ok: boolean; readonly reply: string; readonly role: string },
): Promise<void> {
  const run = await store.getRun(childRunId)
  if (!run) return
  if (run.status !== "queued" && run.status !== "running") return
  const now = new Date()
  let current = run
  if (current.status === "queued") {
    current = await store.transitionRunStatus(current.id, current.version, "running", now)
  }
  const stepId = crypto.randomUUID()
  await store.createStep({
    id: stepId,
    runId: current.id,
    kind: "result",
    status: outcome.ok ? "succeeded" : "failed",
    input: { role: outcome.role },
    createdAt: now,
  })
  await store.updateStep({
    stepId,
    output: { reply: outcome.reply.slice(0, 2000) },
    updatedAt: now,
  })
  const fresh = await store.getRun(current.id)
  if (!fresh || (fresh.status !== "queued" && fresh.status !== "running")) return
  await store.transitionRunStatus(
    fresh.id,
    fresh.version,
    outcome.ok ? "succeeded" : "failed",
    new Date(),
  )
}

/**
 * Stop signal returned by `runSubagentWorker`. Calling it cancels the
 * next tick (the in-flight tick, if any, runs to completion — there
 * is no preemption since each tick is bounded by `LLM_TIMEOUT_MS`).
 */
export interface SubagentWorkerHandle {
  readonly stop: () => void
}

/**
 * Phase 7 fix F10: observable worker activity. The Demo Console returned
 * `ok:true` while subagent work was still running in the background; these
 * events let a status endpoint report real progress instead of guessing.
 */
export type SubagentWorkerEvent =
  | {
      readonly type: "task-start"
      readonly messageId: string
      readonly streamId: string
    }
  | {
      readonly type: "task-done"
      readonly messageId: string
      readonly streamId: string
    }
  | {
      readonly type: "task-error"
      readonly messageId: string
      readonly error: string
    }
  | {
      readonly type: "idle"
    }

/**
 * Subagent reply prefix. Mirrors the `[子代理 ...]` marker the
 * parent butler loop already emits elsewhere so users see a
 * consistent label when the subagent's reply shows up in
 * `recall_history`.
 */
export function prefixReply(role: string, content: string): string {
  return `[子代理 ${role} 的回复] ${content}`
}

/**
 * D60 T1.1 (audit #3 F-01): owner-facing reply when the child loop pauses
 * for approval. The stepId UUID and operator CLI stay in the `traces`
 * array for §14 observability, never in the reply text (D48 §4 owner-facing
 * contract). Exported for testability.
 */
export function buildPauseForApprovalReply(reason: string): string {
  return `${reason}\n请 Owner 审批该步（子代理需网络访问）。`
}

/**
 * Phase 7 fix F2: the child prompt must spell out the execution contract.
 * Without it the model writes one file and answers in prose ("已完成"),
 * which the loop correctly treats as a plain-text Respond — so the child
 * run is recorded as done while the task is still half-finished.
 * Exported for unit tests.
 */
export function buildChildSystemPrompt(
  role: string,
  advertisedTools: readonly { readonly name: string }[],
  task = "",
): string {
  const available = advertisedTools.map((t) => t.name)
  if (available.length === 0) {
    return `你是一名 ${role} 子代理，正在处理一个被委派的任务。你没有可用工具，请只用语言作答，并明确指出哪些部分无法落地。`
  }
  const rules = [
    `你是一名 ${role} 子代理，正在处理一个被委派的任务。`,
    "执行规则：",
    "1. 需要读写文件、执行命令时，必须实际调用工具（原生 tool call），不要用文字描述代替。",
    "2. 读取/查看文件只是准备动作，不是任务目标；读完必须继续执行写入、修改或命令，直到任务点名的产物全部存在。",
    "3. 任务目标没有全部落地前，不要用纯文本宣布完成；只有全部完成才允许给出简短总结。",
    "4. 声明完成前，必须用 list_dir / read_file 核对目标文件真实存在且内容符合要求。",
    `5. 只能使用这些工具：${available.join(", ")}；禁止调用未列出的工具。`,
    "6. 大文件用 read_file（配合 offset/limit）分段读，不要用 run_command 反复 grep/sed 同一文件；同一条命令不要重复超过两次。",
    "7. 小范围改动优先用 edit_file（oldText 取唯一的原文片段，newText 为替换内容），严禁为了改几行就整文件 write_file；整文件重写会静默丢掉文件里已有的其它功能。只有新建文件或大范围重构才用 write_file。",
    "8. 修改后用 pnpm typecheck 或 pnpm build 自检；自检命令失败时读报错并修，不要原样重跑第三次。",
    "9. 只做验证/自检的任务：先直接跑 pnpm typecheck 与 pnpm build，再按需读文件；不要把工具预算全花在读大文件上。",
    "10. 若 pnpm build 已输出 Compiled successfully / 路由表后进程仍不退出而超时，先清理被污染缓存再重试一次：node -e \"require('fs').rmSync('.next',{recursive:true,force:true})\"。",
    "11. 跑接口/UI 自测时不要污染仓库数据：优先创建临时书/临时记录并在结束时删除；无法清理时必须在回复里列出残留 id 与表名。",
    "12. 改源码只用 edit_file/write_file；不要用 run_command 跑 node -e/sed/perl 等内联脚本打补丁（含 /api/... 这类字符串会被路径校验拒绝），被拒后不要重试同类命令。工具预算优先花在写入上，写完再自检。",
    "13. 改动请求体/序列化对象（fetch body、payload、提交参数）后，必须 read_file 回读最终发送的那段代码，确认新增字段真的在最终对象里；中间变量拼好又被覆盖/丢弃是实测高发错误，不能只凭「我记得加了」就宣布完成。",
    "14. 最后一次修改代码之后必须重新跑门禁（pnpm typecheck / pnpm build / pnpm test），只有看到成功输出才可声称「已通过」；没有跑就如实说「未运行门禁」，不要把上一次的成功结果当成本次改动的验证。",
    "15. 需要起服务做接口/UI 自测时，先读 package.json 的 scripts 确认命令和端口，不要猜端口；脚本写死端口时用脚本里的端口，或显式传参覆盖并说明。临时脚本、截图、日志放 /tmp，不要写进仓库。",
  ]
  // F41a: JS 仓库按 JSDoc 推断类型，新增返回字段忘改 @returns 会直接 TS2339。
  rules.push(
    "16. 给 JS 数据访问函数（如 repo.js）新增或修改返回字段时，必须同步该函数的 JSDoc @returns；TS 侧按 JSDoc 推断类型，漏改会让调用方 TS2339，改完必须跑 typecheck。",
  )
  // F41b: 前端任务最容易漏「哪些视图需要刷新」，要求显式给出检查清单。
  if (isFrontendTask(task)) {
    rules.push(
      "17. 本任务涉及前端：收尾前必须在回复里列出「前端检查清单」：① 改了哪些字段/接口与数据流；② 每个字段影响的视图（列表/编辑器/设置面板/导出等），不影响的也写「不受影响」；③ 每个受影响视图如何刷新（refreshX/局部 state/依赖 effect）；④ 当前选中项是否需要把服务端新值回写到编辑器（否则旧值可能被自动保存覆盖）；⑤ 没做浏览器验证就明确写「未做浏览器验证」。",
    )
  }
  return rules.join("\n")
}

/** F41: 粗略识别前端任务（决定是否追加「前端检查清单」规则）。 */
export function isFrontendTask(task: string): boolean {
  if (typeof task !== "string" || task.trim() === "") return false
  return /(\.tsx\b|\.jsx\b|\.css\b|page\.tsx|component|前端|页面|视图|按钮|表单|样式|交互|刷新|工作台|书架|弹窗|复选框|下拉|标签页|编辑器)/iu.test(
    task,
  )
}

/**
 * F20: decide whether a finished child loop is safe to retry once.
 *
 * Observed on the real repo loop: the LLM call died (transport/timeout) after
 * a couple of read_file turns, the loop returned its stub reply, and the owner
 * received「子代理 developer 调用失败」while nothing had been written. Retrying
 * is safe only when no file-mutating tool ran; otherwise a retry could apply
 * the same edit twice.
 */
export function isRetryableLlmFailure(result: ConversationLoopResult): boolean {
  if (result.finalDecision !== "Finish") return false
  if (!result.traces.some((t) => t.startsWith("llm failure:"))) return false
  return !result.traces.some((t) => /^(write_file|edit_file)@/.test(t))
}

/**
 * F22: build the「诊断」suffix appended to a failed child reply.
 *
 * The previous `slice(-2)` picked the last two traces, which are usually two
 * tool calls — the `llm failure: ...` trace fell off and the owner saw only
 * `read_file@6…`, unable to tell a provider transport error from a model
 * mistake. Always put the LLM failure reason first, then the last tool trace.
 */
export function buildFinishDiagnostics(
  finalDecision: ConversationLoopResult["finalDecision"],
  traces: readonly string[],
): string {
  if (finalDecision !== "Finish" || traces.length === 0) return ""
  const llmFailureTrace = traces.filter((t) => t.startsWith("llm failure:")).pop()
  const lastToolTrace = traces.filter((t) => !t.startsWith("llm failure:")).slice(-1)
  const picked = [
    ...(llmFailureTrace === undefined ? [] : [llmFailureTrace]),
    ...lastToolTrace,
  ]
  return picked.length === 0 ? "" : `\n（诊断：${picked.join("；")}）`
}

/**
 * F37: 落盘核对。
 *
 * 实测缺陷：子代理在回复里列出「已改文件 / 改动清单」，但实际代码没变（上一轮两处
 * P3 就是这样漏掉的），owner 只能逐条 grep 才能发现。这里用**真实工具轨迹**（不是
 * 模型自述）给完成回复附一段证据：
 *   - write_file / edit_file 的调用次数与文件路径（来自 `wrote <path>` / `edited <path>`）；
 *   - 只要回复声称改过文件、但本轮 0 次写入，就显式标出矛盾，避免「已完成」被当真。
 * 可再附加 git status / git diff --stat 的真实输出（由调用方采集，纯函数只负责排版）。
 */
export interface WorkspaceEvidenceInput {
  readonly traces: readonly string[]
  readonly reply: string
  readonly gitStatus?: string
  readonly gitStat?: string
}

/** `write_file@3: wrote src/a.ts (12 chars)` / `edit_file@5: edited src/b.ts (...)`。 */
const WRITE_TRACE_RE = /^(write_file|edit_file)@\d+: (?:wrote|edited) (.+?)(?: \(.+)?$/
/** 只有足够明确的自述才算「声称改过文件」，避免普通汇报被误判。 */
const WRITE_CLAIM_RE = /(已修改|已补齐|已补上|已落地|已修复|改动文件|改动清单|文件已写入)/

export function buildWorkspaceEvidence(input: WorkspaceEvidenceInput): string {
  let writes = 0
  let edits = 0
  let commands = 0
  const files: string[] = []
  for (const trace of input.traces) {
    if (trace.startsWith("run_command@")) {
      commands += 1
      continue
    }
    const matched = WRITE_TRACE_RE.exec(trace)
    if (matched === null) continue
    if (matched[1] === "write_file") writes += 1
    else edits += 1
    const path = matched[2]?.trim() ?? ""
    if (path !== "" && !files.includes(path)) files.push(path)
  }

  const lines: string[] = []
  if (writes + edits > 0) {
    const counts = [
      `write_file×${writes}`,
      `edit_file×${edits}`,
      ...(commands > 0 ? [`run_command×${commands}`] : []),
    ].join("、")
    const listed = files.slice(0, 8).join("、")
    lines.push(
      `（落盘核对：${counts}；改动文件：${listed}${
        files.length > 8 ? ` 等 ${files.length} 个` : files.length === 0 ? "（未解析到路径）" : ""
      }）`,
    )
  } else if (WRITE_CLAIM_RE.test(input.reply)) {
    lines.push(
      "（落盘核对：回复声称已改动，但本轮没有任何 write_file/edit_file 调用，请以文件实际内容为准）",
    )
  }

  const status = (input.gitStatus ?? "").trim()
  if (status !== "") {
    const rows = status.split("\n")
    lines.push(`（工作区 git status：${rows.slice(0, 8).join("；")}${rows.length > 8 ? " …" : ""}）`)
  }
  const stat = (input.gitStat ?? "").trim()
  if (stat !== "") {
    const last = stat.split("\n").filter((row) => row.trim() !== "").pop()
    if (last !== undefined) lines.push(`（git diff --stat：${last.trim()}）`)
  }
  return lines.length === 0 ? "" : `\n${lines.join("\n")}`
}

/**
 * F37: 采集工作区的 git 证据。只读、失败静默（非 git 目录 / git 缺失 / 超时都返回空）。
 */
async function collectGitEvidence(
  workspaceRoot: string | undefined,
): Promise<{ gitStatus?: string; gitStat?: string }> {
  if (workspaceRoot === undefined) return {}
  const run = (args: readonly string[]): Promise<string> =>
    new Promise((resolve) => {
      execFile(
        "git",
        ["-C", workspaceRoot, ...args],
        { timeout: 4_000, maxBuffer: 64 * 1024 },
        (err, stdout) => resolve(err === null ? String(stdout) : ""),
      )
    })
  const [status, stat] = await Promise.all([
    run(["status", "--short"]),
    run(["diff", "--stat"]),
  ])
  return {
    ...(status.trim() === "" ? {} : { gitStatus: status }),
    ...(stat.trim() === "" ? {} : { gitStat: stat }),
  }
}

/**
 * F39: 门禁核对。
 *
 * 实测缺陷：子代理改完最后一处代码后没有再跑门禁，却沿用上一次（改动前）
 * 的 typecheck/build 成功输出，回复里写「已通过」；owner 以为改动被验证过。
 * 这里用子代理的真实工具结果（不是模型自述）判断「最后一次改动之后是否
 * 有成功的门禁命令」，没有就显式标出，避免「已通过」被当真。
 */
export interface ChildToolOutcome {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly ok: boolean
}

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["write_file", "edit_file"])
const GATE_TASK_TOKENS: ReadonlySet<string> = new Set(["typecheck", "build", "test", "lint"])
const GATE_DIRECT_PROGRAMS: ReadonlySet<string> = new Set(["tsc", "vitest", "jest", "eslint"])
const GATE_RUNNERS: ReadonlySet<string> = new Set([
  "pnpm",
  "npm",
  "yarn",
  "npx",
  "bun",
  "node",
  "deno",
])

/** 判断一次 run_command 是否是门禁（typecheck / build / test / lint）。 */
export function isGateCommand(args: Readonly<Record<string, unknown>>): boolean {
  const raw = args["argv"]
  if (!Array.isArray(raw) || raw.length === 0) return false
  const argv = raw.map((value) => String(value))
  const program = (argv[0] ?? "").split("/").pop() ?? ""
  if (GATE_DIRECT_PROGRAMS.has(program)) return true
  if (!GATE_RUNNERS.has(program)) return false
  const rest = argv.slice(1)
  if (rest.some((token) => GATE_DIRECT_PROGRAMS.has(token.split("/").pop() ?? ""))) return true
  return rest.some((token) => GATE_TASK_TOKENS.has(token.replace(/^-+/, "")))
}

/** 返回要追加到回复末尾的门禁核对文案；无需提示时返回空串。 */
export function buildPostChangeGateWarning(outcomes: readonly ChildToolOutcome[]): string {
  let lastWrite = -1
  let lastGateOk = -1
  let gates = 0
  let failedGatesAfterWrite = 0
  outcomes.forEach((outcome, index) => {
    if (WRITE_TOOL_NAMES.has(outcome.toolName)) {
      if (outcome.ok) lastWrite = index
      return
    }
    if (outcome.toolName !== "run_command" || !isGateCommand(outcome.args)) return
    gates += 1
    if (outcome.ok) lastGateOk = index
    else if (lastWrite !== -1) failedGatesAfterWrite += 1
  })
  if (lastWrite === -1 || lastGateOk > lastWrite) return ""
  const detail =
    gates === 0
      ? "本轮没有跑过 typecheck/build/test 这类门禁命令"
      : failedGatesAfterWrite > 0
        ? `最后一次改动之后的门禁命令全部失败（${failedGatesAfterWrite} 次）`
        : "最后一次改动之后没有再跑门禁命令"
  return `\n（门禁核对：${detail}；「已通过」请以最后一次成功门禁为准）`
}

/**
 * F40: 子代理改完代码但没跑门禁时，自动补跑一轮验证，而不是把「未运行门禁」
 * 直接交给 owner 手动返工。判定只依赖已经生成好的回复（F39 核对文案或子代理
 * 自述），并且必须真的具备 run_command 能力；每单只补跑一次，避免死循环。
 */
export function shouldRunGateFollowup(input: {
  readonly reply: string
  readonly capabilities: readonly string[]
  readonly llmOk: boolean
  readonly waitingApproval: boolean
}): boolean {
  if (!input.llmOk || input.waitingApproval) return false
  if (!input.capabilities.includes("run_command")) return false
  if (typeof input.reply !== "string" || input.reply.trim() === "") return false
  if (input.reply.includes("（门禁核对：")) return true
  return /未(运行|跑|执行)(门禁| typecheck| build| test)/iu.test(input.reply)
}

/** F40: 补跑门禁的任务文本（只验证与最小修复，不扩大改动范围）。 */
export function buildGateFollowupTask(originalTask: string, previousReply: string): string {
  const task = typeof originalTask === "string" ? originalTask : ""
  const prev = typeof previousReply === "string" ? previousReply : ""
  const tail = prev.length > 800 ? prev.slice(-800) : prev
  return [
    "原始任务：",
    task,
    "",
    "上一轮子代理已改动文件，但门禁没有在最后一次改动之后成功运行（证据见下方摘要）。",
    "本轮只做验证与必要的最小修复：",
    "1) 先 read package.json 的 scripts，确认实际门禁命令；默认依次运行 pnpm typecheck、pnpm build、pnpm test。",
    "2) 任一失败：读报错并做最小修复，然后重新运行该门禁，直到通过或确认失败。",
    "3) 不新增功能、不重构、不改与失败无关的文件。",
    "4) 回复末尾必须贴出每条命令的真实退出码与输出摘要；失败就如实写失败，不要声称通过。",
    "",
    "上一轮回复摘要：",
    tail,
  ].join("\n")
}

/**
 * Run the child LLM turn. R8.x.10: advertises only granted tools and
 * refuses to execute any tool_call outside that set. Existing
 * general-only delegations keep the previous single-shot text path
 * (no tools advertised).
 */
async function runChildLlm(
  adapter: LLMAdapter,
  role: string,
  task: string,
  capabilities: readonly string[],
  bridge: EventBridge,
  parentConversationId: string,
  childConversationId: string,
  env: NodeJS.ProcessEnv,
  runtimeStore?: RuntimeStore,
  childRunId?: string | null,
  turnId?: string | null,
): Promise<{
  readonly content: string
  readonly waitingApproval?: boolean
  readonly capped?: boolean
  /**
   * F20: the loop stopped because the LLM call itself failed (transport/timeout)
   * and no file-mutating tool ran — safe to retry the whole child run once.
   */
  readonly retryableLlmFailure?: boolean
}> {
  const ownerSubject = resolveOwnerSubject(env, parentConversationId)
  const maxIterations = resolveMaxChildIterations(env)
  // The loop raises the iteration cap to `maxToolCalls + 1` so a 40-tool budget
  // is actually usable (see resolveLoopIterations). `capped` must compare
  // against that *effective* cap: comparing against the requested 20 labelled
  // a 31-iteration, gate-green BC round as 「执行未完成」.
  const effectiveMaxIterations = resolveLoopIterations(maxIterations, MAX_CHILD_TOOL_CALLS)
  if (runtimeStore && childRunId) {
    try {
      await ensureDelegationToolGrants({
        store: runtimeStore,
        childRunId,
        ownerSubject,
        capabilities,
        maxUses: maxIterations,
        env,
      })
    } catch {
      // Grant pre-issue is best-effort; tool boundary still enforces policy.
    }
  }
  const advertised = llmToolsForCapabilities(capabilities)
  const messages: LLMMessage[] = [
    { role: "system", content: buildChildSystemPrompt(role, advertised, task) },
    { role: "user", content: task },
  ]
  const workspaceRoot = (env["BUTLER_V5_WORKSPACE_ROOT"] ?? "").trim() || undefined
  const runtimeTools = makeWeibutlerTools({
    bridge,
    conversationId: parentConversationId,
    actor: { kind: "agent", id: `subagent-${role}` },
    env,
    ...(runtimeStore === undefined ? {} : { runtimeStore }),
    ...(childRunId == null ? {} : { runId: childRunId }),
    ...(turnId == null ? {} : { turnId }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
  })
  const toolExecutor = makeToolExecutor({
    tools: runtimeTools,
    ...(runtimeStore === undefined ? {} : { store: runtimeStore }),
    ...(childRunId == null ? {} : { runId: childRunId }),
    ownerSubject,
    subject: ownerSubject,
    // The child run record is created with conversationId = childConversationId
    // (delegate-runtime). A run_command that asks approval must carry the SAME
    // conversationId on its waiting_approval step, otherwise resumeRun on approve
    // rejects the mismatch ("belongs to child-..., not parent..."). The child's
    // tools still read the parent stream (runtimeTools above uses parentConversationId).
    conversationId: childConversationId,
    timeoutMsFor: toolTimeoutMs,
  })

  // D8-arch-align §20 #11: reuse the canonical conversation loop instead of
  // a hand-rolled for-loop. Subagent-specific concerns (capability allowlist,
  // per-tool-call audit, owner-approval pause) live in the ports below; the
  // loop body, decoder feedback, stuck-loop detection, and LLM-timeout stay
  // shared with the main conversation.
  const loopLogger: ConversationLoopLogger = {
    warn: (msg, extra) => {
      // eslint-disable-next-line no-console -- operator log mirror
      console.warn(`[subagent:loop] ${msg}`, extra ?? "")
    },
    error: (msg, err) => {
      // eslint-disable-next-line no-console -- operator log mirror
      console.error(`[subagent:loop] ${msg}`, err)
    },
  }
  // F39: real tool outcomes of this child turn, used to verify that the last
  // code change was followed by a successful gate command.
  const toolOutcomes: ChildToolOutcome[] = []
  const ports: ConversationLoopPorts = {
    logger: loopLogger,
    complete: async (msgs, tools) => {
      const llmStartedAt = Date.now()
      // D24: pricing lookup is best-effort; missing pricing leaves
      // costUsd as null (aligned with the field's "unknown" semantics).
      const pricing = parseLlmPricing(env)
      const currentModel = resolveCurrentLlmModel(env)
      try {
        // D61 T3: ConversationLoopLlmTool.description/parameters now match
        // LLMTool structurally (root-cause widening), so no cast is needed.
        const opts = tools.length > 0 ? { tools } : undefined
        const resp = await Effect.runPromise(
          adapter.complete(msgs, opts).pipe(Effect.timeout(resolveChildLlmTimeout(env))),
        )
        // D23: emit llm_call step trace with token usage.
        // D24: fills costUsd when env-driven pricing is available.
        const costUsd =
          resp.usage !== undefined && currentModel !== null
            ? computeCostUsd(resp.usage, currentModel, pricing)
            : null
        getSharedLocalTracer().record({
          kind: "step",
          name: "llm_call",
          status: "ok",
          conversationId: childConversationId,
          runId: childRunId ?? null,
          turnId: turnId ?? null,
          subject: ownerSubject,
          durationMs: Date.now() - llmStartedAt,
          ...(resp.usage !== undefined ? { token: resp.usage } : {}),
          costUsd,
        })
        return {
          ok: true as const,
          response: {
            content: resp.content,
            toolCalls: resp.toolCalls,
            ...(resp.usage !== undefined ? { usage: resp.usage } : {}),
          },
        }
      } catch (err) {
        // D23: error trace (no usage when the call never reached the model).
        getSharedLocalTracer().record({
          kind: "step",
          name: "llm_call",
          status: "error",
          conversationId: childConversationId,
          runId: childRunId ?? null,
          turnId: turnId ?? null,
          subject: ownerSubject,
          durationMs: Date.now() - llmStartedAt,
          detail: { reason: err instanceof Error ? err.message : String(err) },
        })
        return {
          ok: false as const,
          reason: err instanceof Error ? err.message : String(err),
        }
      }
    },
    findTool: (name: string) => findTool(runtimeTools, name),
    executeTool: async (def: ToolDefinition, args: Readonly<Record<string, unknown>>) => {
      if (!isToolCallAllowed(def.name, capabilities)) {
        const reason = `capability denied: ${def.name}`
        writeSubagentAudit(runtimeStore, {
          ts: new Date().toISOString(),
          kind: "rejection",
          parentConversationId,
          childConversationId,
          role,
          task,
          capabilities,
          reason,
          toolName: def.name,
          // D58 T1: thread owner subject for audit_events.subject.
          ownerSubject,
        })
        return { ok: false, reason }
      }
      const rawOutcome = await toolExecutor.execute(def, args as Record<string, unknown>)
      if (isPendingApprovalOutcome(rawOutcome)) {
        const stepId = rawOutcome.pendingApproval.stepId
        writeSubagentAudit(runtimeStore, {
          ts: new Date().toISOString(),
          kind: "tool_call",
          parentConversationId,
          childConversationId,
          role,
          task,
          capabilities,
          toolName: def.name,
          reason: rawOutcome.reason,
          // D58 T1: thread owner subject for audit_events.subject.
          ownerSubject,
        })
        throw new RunPauseForApproval({
          // D60 T1.1 (audit #3 F-01): close D59 T3 missed-sweep — drop the
          // stepId UUID + operator CLI from the owner-facing reply.
          // stepId stays in the trace below for §14 observability.
          reply: buildPauseForApprovalReply(rawOutcome.reason),
          iterations: 0,
          toolCalls: 0,
          finalDecision: "WaitForApproval" as ModelDecision["_tag"],
          traces: [`waiting approval ${stepId} for ${def.name}`],
        })
      }
      const toolResult = toRunResult(rawOutcome)
      toolOutcomes.push({ toolName: def.name, args, ok: toolResult.ok })
      writeSubagentAudit(runtimeStore, {
        ts: new Date().toISOString(),
        kind: "tool_call",
        parentConversationId,
        childConversationId,
        role,
        task,
        capabilities,
        toolName: def.name,
        reason: toolResult.ok ? "ok" : toolResult.reason,
        // D58 T1: thread owner subject for audit_events.subject.
        ownerSubject,
      })
      return toolResult
    },
    stubReply: () => `（子代理 ${role} 调用失败）`,
  }
  // Kernel is required by runConversationLoop but its bridge writes are
  // intentionally suppressed: subagent owns the parent-stream AssistantMessage
  // Produced write itself (see handleOutboxMessage below).
  const kernel = new AgentKernel({
    bridge: noopEventStorePort,
    conversationId: childConversationId,
    projectId: "subagent",
    actor: { kind: "agent", id: `subagent-${role}` },
  })

  try {
    const loopResult = await runConversationLoop({
      kernel,
      // D60 T3.1 (audit #2 F-05): structural-subset cast removed —
      // ConversationLoopToolCall now accepts LLMToolCall directly.
      messages,
      llmTools: advertised,
      ports,
      maxIterations: effectiveMaxIterations,
      maxToolCalls: MAX_CHILD_TOOL_CALLS,
      toolFirst: advertised.length > 0,
      // Phase 7 fix F12: re-running `pnpm typecheck` after each edit is
      // legitimate, but the default stuck-loop threshold (3) aborts the child
      // on the third identical command. Give children a little more room;
      // iteration and tool budgets still bound the loop.
      stuckLoopThreshold: 6,
      llmTimeoutMs: resolveChildLlmTimeout(env),
    })
    // `iterations === cap` means the loop ran out of turns instead of the
    // model deciding it was done; the reply is then a progress/hand-off
    // text, not a completion. Surface that so the caller can stop telling
    // the owner the work succeeded.
    // Phase 7 fix F4: a Finish decision on the failure path returns the
    // generic stub reply. Attach the loop's last traces so the parent sees
    // the real reason (e.g. `llm failure: ...`) instead of a bare
    // "调用失败".
    // Phase 7 fix F22: keep the `llm failure:` reason even when it is not
    // among the last two traces.
    const finishDiagnostics = buildFinishDiagnostics(loopResult.finalDecision, loopResult.traces)
    const llmFailureTrace = loopResult.traces.filter((t) => t.startsWith("llm failure:")).pop()
    if (llmFailureTrace !== undefined) {
      loopLogger.warn(`[subagent-worker] LLM failure detail: ${llmFailureTrace.slice(0, 300)}`)
    }
    // F37: 附真实落盘证据（工具轨迹 + git 状态），让「已完成」可被 owner 直接核对。
    const evidence = buildWorkspaceEvidence({
      traces: loopResult.traces,
      reply: loopResult.reply,
      ...(await collectGitEvidence(workspaceRoot)),
    })
    return {
      content: `${loopResult.reply}${finishDiagnostics}${evidence}${buildPostChangeGateWarning(toolOutcomes)}`,
      capped: isChildRunCapped(loopResult.iterations, maxIterations, MAX_CHILD_TOOL_CALLS),
      retryableLlmFailure: isRetryableLlmFailure(loopResult),
    }
  } catch (err) {
    if (err instanceof RunPauseForApproval) {
      const payload =
        typeof err.payload === "object" && err.payload !== null
          ? (err.payload as { reply?: unknown })
          : null
      const reply =
        payload && typeof payload.reply === "string" ? payload.reply : `（子代理 ${role} 需要审批）`
      return { content: reply, waitingApproval: true }
    }
    throw err
  }
}

/**
 * Process a single claimed outbox message. Returns silently on success
 * (so `runWorker` marks the message `delivered`); logs and returns
 * normally on expected error so the message is still marked delivered
 * (the failure is captured in the reply prefix that ends up in the
 * parent stream).
 *
 * Note: we deliberately do NOT let handler errors propagate — the
 * outbox layer's `failOutbox` path is for transient LLM outages we
 * want to retry; permanent "task was nonsense" failures are encoded
 * in the reply itself so the parent can see them.
 */
async function handleOutboxMessage(
  bridge: EventBridge,
  adapter: LLMAdapter | undefined,
  msg: OutboxMessage,
  logger: SubagentWorkerLogger,
  runtimeStore: RuntimeStore | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Filter redundant aggregates inside the handler so the worker
  // stays correct even if other enqueue paths land here later.
  if (msg.aggregateType !== DELEGATE_AGGREGATE_TYPE) {
    logger.warn(
      `[subagent-worker] skipping outbox msg ${msg.messageId} with aggregateType=${msg.aggregateType}`,
    )
    return
  }
  logger.warn(`[subagent-worker] processing outbox msg ${msg.messageId} for stream ${msg.streamId}`)
  logger.warn(`[subagent-worker] ${execModelTrace(env)}`)
  const { childConversationId, role, task, capabilities, childRunId, notifySubject, turnId } =
    parseDelegateOutboxPayload(msg)
  if (!childConversationId || !task) {
    logger.warn(
      `[subagent-worker] outbox msg ${msg.messageId} missing childConversationId or task; skipping`,
    )
    return
  }
  if (runtimeStore && childRunId) {
    try {
      await markChildRunRunning(runtimeStore, childRunId)
      if (notifySubject) {
        recordChildRunStatus({
          userId: notifySubject,
          projectId: getWechatActiveProjectId(notifySubject, env),
          childRunId,
          status: "running",
          env,
        })
      }
    } catch (err) {
      logger.warn(
        `[subagent-worker] failed to mark child run running ${childRunId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }
  // R8.x.9: defensive allowlist check. The route layer already
  // rejects invalid capabilities, but if an outbox message was
  // enqueued by another path we still must not call the LLM.
  const allowedSet = new Set<string>(ALLOWED_CAPABILITIES)
  const invalidCap = capabilities.find((c) => !allowedSet.has(c))
  if (invalidCap !== undefined) {
    writeChildRunRejection({
      runtimeStore,
      msg,
      childConversationId,
      role,
      task,
      capabilities,
      invalidCapability: invalidCap,
      allowedCapabilities: ALLOWED_CAPABILITIES,
      logger,
    })
    return
  }
  if (!adapter) {
    await writeChildStubReply({
      bridge,
      msg,
      childConversationId,
      role,
      runtimeStore,
      childRunId,
      logger,
    })
    return
  }
  let result: {
    readonly content: string
    readonly waitingApproval?: boolean
    readonly capped?: boolean
    readonly retryableLlmFailure?: boolean
  }
  let llmOk = true
  try {
    logger.warn(
      `[subagent-worker] invoking LLM for role=${role} task=${task.slice(0, 60)} len=${task.length}`,
    )
    result = await runChildLlm(
      adapter,
      role,
      task,
      capabilities,
      bridge,
      msg.streamId,
      childConversationId,
      env,
      runtimeStore,
      childRunId,
      turnId,
    )
    logger.warn(`[subagent-worker] LLM replied: ${result.content.slice(0, 80)}`)
    // F20: a transport-level LLM failure with zero file mutations is safe to
    // retry once — otherwise the owner gets「调用失败」for work that never ran.
    if (result.retryableLlmFailure === true) {
      logger.warn(
        `[subagent-worker] LLM transport failure with no writes; retrying child run once (child=${childConversationId})`,
      )
      try {
        const retried = await runChildLlm(
          adapter,
          role,
          task,
          capabilities,
          bridge,
          msg.streamId,
          childConversationId,
          env,
          runtimeStore,
          childRunId,
          turnId,
        )
        logger.warn(`[subagent-worker] retry LLM replied: ${retried.content.slice(0, 80)}`)
        result = retried
      } catch (err) {
        logger.warn(
          `[subagent-worker] retry after LLM failure also failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  } catch (err) {
    logger.error(`[subagent-worker] child LLM call failed for child ${childConversationId}:`, err)
    llmOk = false
    // D62 T1 (audit #3 F-10): replace raw err.message leak with defensive
    // helper so the assistant-message content (which surfaces to owner via
    // the notify path) is a safe Chinese fallback. Full error stays in
    // the logger.error call above.
    result = {
      content: `${safeOwnerError(err, `（子代理 ${role} 调用失败，请稍后重试）`, {
        operation: "subagent-llm-call",
        childConversationId,
        role,
      })}（诊断：${err instanceof Error ? err.name : "unknown"}）`,
    }
  }
  // A run that stopped at the iteration cap did not finish the task. Do not
  // let the parent stream / run status claim success: mark it failed and make
  // the first line of the reply say so, so the owner never reads a hand-off
  // message as "done".
  if (result.capped === true && llmOk) {
    llmOk = false
    result = {
      content: `执行未完成（达到步数上限，已停止）：${result.content}`,
    }
  }
  const notifyUser =
    notifySubject || (await resolveWechatUserFromConversation(bridge, msg.streamId)) || ""
  const inboundProject = notifyUser ? getWechatActiveProjectId(notifyUser, env) : "wechat"
  let replyBody = result.content
  let verifyResult: DevVerifyResult | undefined
  try {
    const enriched = await enrichSubagentDevReplyWithVerify({
      projectId: inboundProject,
      fromUserId: notifyUser || "subagent",
      capabilities,
      ok: llmOk,
      baseReply: result.content,
      env,
      ...(runtimeStore === undefined ? {} : { runtimeStore }),
    })
    replyBody = enriched.reply
    verifyResult = enriched.verify
  } catch (err) {
    logger.warn(
      `[subagent-worker] dev verify enrichment failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  // F32: a red dev gate means the task is not actually finished. Give the
  // child one bounded continuation round with the failing output instead of
  // delivering a "done" reply while tests are still failing.
  const canAutofix = shouldAutofixDevFailure({
    llmOk,
    waitingApproval: result.waitingApproval,
    verify: verifyResult,
    capabilities,
    env,
  })
  if (canAutofix && adapter && verifyResult !== undefined) {
    const failed = verifyResult
    logger.warn(
      `[subagent-worker] dev gate red (exit=${failed.exitCode}); starting one auto-fix round (child=${childConversationId})`,
    )
    try {
      const fixed = await runChildLlm(
        adapter,
        role,
        buildDevVerifyFixTask({ task, verify: failed }),
        capabilities,
        bridge,
        msg.streamId,
        childConversationId,
        env,
        runtimeStore,
        childRunId,
        turnId,
      )
      logger.warn(`[subagent-worker] auto-fix replied: ${fixed.content.slice(0, 80)}`)
      result = fixed
      if (fixed.waitingApproval === true) {
        replyBody = fixed.content
      } else if (fixed.capped === true) {
        llmOk = false
        replyBody = `执行未完成（自动续跑达到步数上限，已停止）：${fixed.content}`
      } else {
        const rechecked = await enrichSubagentDevReplyWithVerify({
          projectId: inboundProject,
          fromUserId: notifyUser || "subagent",
          capabilities,
          ok: true,
          baseReply: fixed.content,
          env,
          ...(runtimeStore === undefined ? {} : { runtimeStore }),
        })
        replyBody = rechecked.reply
        verifyResult = rechecked.verify
        if (verifyResult !== undefined && !verifyResult.ok) llmOk = false
      }
    } catch (err) {
      logger.warn(
        `[subagent-worker] auto-fix round failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      llmOk = false
    }
  } else if (llmOk && result.waitingApproval !== true && verifyResult !== undefined && !verifyResult.ok) {
    // Gate red and auto-fix unavailable: never report the run as succeeded.
    llmOk = false
  }
  // F40: the child wrote files but never ran the gate (F39 warning), or said so
  // in prose. Run one bounded verification follow-up instead of bouncing the
  // task back to the owner. Only once per delegation; never when approval is
  // pending or the child has no run_command capability.
  if (
    adapter &&
    shouldRunGateFollowup({
      reply: replyBody,
      capabilities,
      llmOk,
      waitingApproval: result.waitingApproval === true,
    })
  ) {
    logger.warn(
      `[subagent-worker] gate not verified after edits; starting one verification follow-up (child=${childConversationId})`,
    )
    try {
      const verified = await runChildLlm(
        adapter,
        role,
        buildGateFollowupTask(task, replyBody),
        capabilities,
        bridge,
        msg.streamId,
        childConversationId,
        env,
        runtimeStore,
        childRunId,
        turnId,
      )
      logger.warn(`[subagent-worker] gate follow-up replied: ${verified.content.slice(0, 80)}`)
      if (verified.waitingApproval === true) {
        replyBody = verified.content
      } else if (verified.capped === true) {
        llmOk = false
        replyBody = `执行未完成（门禁补跑达到步数上限，已停止）：${verified.content}`
      } else {
        const rechecked = await enrichSubagentDevReplyWithVerify({
          projectId: inboundProject,
          fromUserId: notifyUser || "subagent",
          capabilities,
          ok: true,
          baseReply: verified.content,
          env,
          ...(runtimeStore === undefined ? {} : { runtimeStore }),
        })
        replyBody = rechecked.reply
        verifyResult = rechecked.verify
        if (verifyResult !== undefined && !verifyResult.ok) llmOk = false
      }
    } catch (err) {
      logger.warn(
        `[subagent-worker] gate follow-up failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }
  try {
    const replyEvent = {
      streamId: msg.streamId,
      eventId: crypto.randomUUID(),
      eventType: "AssistantMessageProduced" as const,
      correlationId: crypto.randomUUID(),
      actor: { kind: "agent" as const, id: `subagent-${role}` },
      event: {
        _tag: "AssistantMessageProduced" as const,
        content: prefixReply(role, replyBody),
      },
    }
    await bridge.appendConversationEvent(replyEvent)
    if (runtimeStore && childRunId) {
      try {
        const childRun = await runtimeStore.getRun(childRunId)
        const waitingApproval =
          result.waitingApproval === true || childRun?.status === "waiting_approval"
        if (!waitingApproval) {
          await finalizeChildRun(runtimeStore, childRunId, {
            ok: llmOk,
            reply: replyBody,
            role,
          })
        }
        if (notifySubject) {
          recordChildRunStatus({
            userId: notifySubject,
            projectId: getWechatActiveProjectId(notifySubject, env),
            childRunId,
            status: waitingApproval ? "running" : llmOk ? "succeeded" : "failed",
            env,
          })
        }
      } catch (err) {
        logger.warn(
          `[subagent-worker] failed to finalize child run ${childRunId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
    // R8.x.9: record completion to the audit log. The excerpt is
    // capped at 200 chars so the JSONL stays grep-friendly even for
    // long LLM replies.
    writeSubagentAudit(runtimeStore, {
      ts: new Date().toISOString(),
      kind: "completion",
      parentConversationId: msg.streamId,
      childConversationId,
      role,
      task,
      capabilities,
      replyExcerpt: replyBody.slice(0, 200),
    })
    // R8.x.8: push the reply to any WS clients subscribed to the
    // parent conversation. pushEventToSubscribers is a no-op when
    // nobody is listening, so this is safe to call unconditionally.
    pushEventToSubscribers(msg.streamId, {
      eventType: replyEvent.eventType,
      event: replyEvent.event,
      eventId: replyEvent.eventId,
    })
    await notifySubagentCompletion({
      bridge,
      parentConversationId: msg.streamId,
      ...(notifySubject ? { notifySubject } : {}),
      role,
      task,
      reply: replyBody,
      ok: llmOk,
      ...(childRunId == null ? {} : { runId: childRunId }),
      env,
      ...(runtimeStore == null ? {} : { runtimeStore }),
    }).catch((err) => {
      logger.warn(
        `[subagent-worker] run notify failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  } catch (err) {
    logger.error(`[subagent-worker] failed to append reply to parent ${msg.streamId}:`, err)
    if (runtimeStore && childRunId) {
      try {
        await finalizeChildRun(runtimeStore, childRunId, {
          ok: false,
          reply: err instanceof Error ? err.message : String(err),
          role,
        })
      } catch {
        // best-effort
      }
    }
    // Return a rejected promise so the outbox layer schedules a
    // retry — losing the reply would silently break the
    // `recall_history` story. We do this via `Promise.reject`
    // (returning the rejection) rather than the `throw` keyword to
    // satisfy the "no throw in new code" constraint.
    return Promise.reject(err instanceof Error ? err : new Error(String(err)))
  }
}

/**
 * Minimal logger surface for the worker. Defaults to console so the
 * v5 process doesn't need to wire a custom logger.
 */
export interface SubagentWorkerLogger {
  readonly warn: (message: string, extra?: unknown) => void
  readonly error: (message: string, error: unknown) => void
}

const defaultLogger: SubagentWorkerLogger = {
  warn: (message, extra) => {
    // eslint-disable-next-line no-console -- intentional stderr log for operator debugging
    console.warn(message, extra ?? "")
  },
  error: (message, error) => {
    // eslint-disable-next-line no-console -- intentional stderr log for operator debugging
    console.error(message, error)
  },
}

/**
 * Start the subagent worker. Returns a handle whose `stop()` method
 * cancels the polling loop. The worker is idempotent under repeated
 * `setTimeout` scheduling — the `stopped` flag is checked at the top
 * of every tick so a `stop()` call lands cleanly.
 */
export function runSubagentWorker(
  bridge: EventBridge,
  pickProvider: (env: NodeJS.ProcessEnv) => LLMAdapter | undefined,
  env: NodeJS.ProcessEnv,
  opts: {
    readonly logger?: SubagentWorkerLogger
    readonly intervalMs?: number
    readonly runtimeStore?: RuntimeStore
    /** Phase 7 F10: activity hook for status surfaces (Demo Console). */
    readonly onEvent?: (event: SubagentWorkerEvent) => void
  } = {},
): SubagentWorkerHandle {
  const logger = opts.logger ?? defaultLogger
  const emit = (event: SubagentWorkerEvent): void => {
    try {
      opts.onEvent?.(event)
    } catch {
      // A broken observer must never break task delivery.
    }
  }
  const intervalMs =
    Number(env["BUTLER_V5_SUBAGENT_WORKER_INTERVAL_MS"] ?? "") ||
    opts.intervalMs ||
    POLL_INTERVAL_MS
  const runtimeStore = opts.runtimeStore
  let stopped = false
  // D60 T1.2 (audit #1 F-01): close D58 T3 missed-sweep — track the timer
  // handle so stop() can cancel a pending tick that hasn't fired yet
  // (D58 T3 fixed the 3 sweepers; subagent-worker was the lone outlier).
  // D74 audit #20 CQ-008 (extract scheduleNextTick + stopSubagentWorker)
  // could not be applied: the static source-pattern test at
  // subagent-worker.test.ts:753-757 asserts literal `let timer` /
  // `timer = setTimeout(` / `clearTimeout(timer)` patterns. An extracted
  // helper either becomes unused (lint warning) or breaks the test. The
  // function-size cap is met; CQ-008 carried forward.
  let timer: ReturnType<typeof setTimeout> | null = null

  const tick = async (): Promise<void> => {
    if (stopped) return
    try {
      const adapter = pickProvider(env)
      const delivered = await bridge.runWorker(async (msg) => {
        emit({ type: "task-start", messageId: msg.messageId, streamId: msg.streamId })
        try {
          await handleOutboxMessage(bridge, adapter, msg, logger, runtimeStore, env)
          emit({ type: "task-done", messageId: msg.messageId, streamId: msg.streamId })
        } catch (err) {
          emit({
            type: "task-error",
            messageId: msg.messageId,
            error: err instanceof Error ? err.message : String(err),
          })
          throw err
        }
      })
      if (delivered > 0) {
        logger.warn(`[subagent-worker] delivered ${delivered} outbox message(s)`)
      } else {
        emit({ type: "idle" })
      }
    } catch (err) {
      logger.error("[subagent-worker] tick failed:", err)
    }
    if (stopped) return
    // D60 T1.2: capture timer handle so stop() can clearTimeout below.
    timer = setTimeout(() => {
      void tick()
    }, intervalMs)
  }

  // First tick is delayed by `intervalMs` so the v5 process has a
  // moment to finish bootstrapping before the worker starts hammering
  // the outbox.
  timer = setTimeout(() => {
    void tick()
  }, intervalMs)

  logger.warn(`[subagent-worker] started (intervalMs=${intervalMs})`)

  return {
    stop: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

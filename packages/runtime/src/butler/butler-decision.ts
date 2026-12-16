/**
 * Butler routing decisions (Phase 10).
 *
 * The butler agent may only express routing intent, never execute work. A
 * tool call is normalized into one of these decisions and validated before it
 * reaches `ButlerTaskPort`; unknown tools are rejected.
 */
import { createHash } from "node:crypto"
import type { ButlerToolCall } from "@butler/ports/core/butler-session.js"
import { formatCapabilityGapForTool } from "./capability-gap.js"

export type ButlerDecision =
  | { readonly kind: "reply"; readonly reply: string }
  | { readonly kind: "clarify"; readonly question: string }
  | {
      readonly kind: "start_task"
      readonly goal: string
      readonly projectId: string
      readonly idempotencyKey?: string
      readonly constraints?: readonly string[]
      /** P20：计划/只读模式，任务层据此收窄工具集。 */
      readonly mode?: "execute" | "plan" | "read_only"
      readonly sourceRef: string
    }
  | { readonly kind: "task_status"; readonly taskId?: string }
  | {
      readonly kind: "continue_task"
      readonly goal: string
      readonly taskId?: string
      readonly idempotencyKey?: string
      readonly constraints?: readonly string[]
      readonly sourceRef: string
    }
  | { readonly kind: "stop_task"; readonly taskId: string }
  | { readonly kind: "cancel_task"; readonly taskId?: string }
  | { readonly kind: "project_status" }
  | {
      readonly kind: "task_log"
      readonly taskId?: string
      readonly lines?: number
    }
  | { readonly kind: "approve"; readonly taskId: string; readonly approved: boolean }

export interface ButlerDecisionContext {
  readonly projectId?: string
  readonly idempotencyKey?: string
  readonly sourceRef: string
}

/** Tool names the butler agent may call. Everything else is rejected. */
export const BUTLER_ROUTING_TOOLS = [
  "start_task",
  "continue_task",
  "list_tasks",
  "task_status",
  "cancel_task",
  "project_status",
  "task_log",
  "reply",
  "clarify",
] as const

const ROUTING_TOOL_SET = new Set<string>(BUTLER_ROUTING_TOOLS)

export function isButlerRoutingTool(name: string): boolean {
  return ROUTING_TOOL_SET.has(name)
}

/**
 * Stable key for one inbound message. Missing message id means no idempotency
 * guarantee; the task port then creates a normal task.
 */
export function buildIdempotencyKey(input: {
  readonly conversationId: string
  readonly messageId?: string
  readonly turnId?: string
}): string | undefined {
  const message = input.messageId?.trim() || input.turnId?.trim()
  if (!message) return undefined
  return createHash("sha256")
    .update(`${input.conversationId}:${message}`)
    .digest("hex")
    .slice(0, 32)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  )
  return items.length === 0 ? undefined : items.map((item) => item.trim())
}

/** `plan` / `read_only` / `read-only` → 只读模式；其它值按默认 execute 处理。 */
function taskMode(value: unknown): "execute" | "plan" | "read_only" | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase().replace(/-/g, "_")
  if (normalized === "plan") return "plan"
  if (normalized === "read_only") return "read_only"
  if (normalized === "execute") return "execute"
  return undefined
}

/**
 * Maps one model tool call to a decision. `null` means the call is not
 * allowed at the butler layer.
 */
export function resolveButlerDecision(
  call: Pick<ButlerToolCall, "name" | "args">,
  context: ButlerDecisionContext,
): ButlerDecision | null {
  const name = call.name.trim()
  if (!isButlerRoutingTool(name)) {
    // Phase 20：模型编造的未接入能力工具名 → 标准缺口信封，而不是无信息的
    // 「未知工具」；模型据此如实告诉用户「还没接入」。
    const gap = formatCapabilityGapForTool(name)
    return gap === null ? null : { kind: "reply", reply: gap }
  }

  if (name === "reply") {
    return {
      kind: "reply",
      reply: nonEmpty(call.args["reply"]) ?? nonEmpty(call.args["content"]) ?? "",
    }
  }
  if (name === "clarify") {
    return {
      kind: "clarify",
      question: nonEmpty(call.args["question"]) ?? nonEmpty(call.args["content"]) ?? "",
    }
  }
  if (name === "list_tasks") {
    return { kind: "task_status" }
  }
  if (name === "continue_task") {
    const taskId = nonEmpty(call.args["taskId"]) ?? nonEmpty(call.args["task_id"])
    const goal = nonEmpty(call.args["goal"]) ?? "继续完成任务。"
    const constraints = stringList(call.args["constraints"])
    return {
      kind: "continue_task",
      goal,
      ...(taskId === undefined ? {} : { taskId }),
      ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
      ...(constraints === undefined ? {} : { constraints }),
      sourceRef: context.sourceRef,
    }
  }
  if (name === "task_status") {
    const taskId = nonEmpty(call.args["taskId"]) ?? nonEmpty(call.args["task_id"])
    return taskId === undefined ? { kind: "task_status" } : { kind: "task_status", taskId }
  }
  if (name === "cancel_task") {
    const taskId = nonEmpty(call.args["taskId"]) ?? nonEmpty(call.args["task_id"])
    return taskId === undefined ? { kind: "cancel_task" } : { kind: "cancel_task", taskId }
  }
  if (name === "project_status") {
    return { kind: "project_status" }
  }
  if (name === "task_log") {
    const taskId = nonEmpty(call.args["taskId"]) ?? nonEmpty(call.args["task_id"])
    const rawLines = call.args["lines"]
    const lines =
      typeof rawLines === "number" && Number.isFinite(rawLines) && rawLines > 0
        ? Math.min(Math.floor(rawLines), 80)
        : undefined
    return {
      kind: "task_log",
      ...(taskId === undefined ? {} : { taskId }),
      ...(lines === undefined ? {} : { lines }),
    }
  }
  // start_task: create a task at the task port.
  const goal = nonEmpty(call.args["goal"])
  if (goal === undefined) {
    return { kind: "clarify", question: "请把任务目标说得更具体一些，我再交给任务层。" }
  }
  if (context.projectId === undefined) {
    return { kind: "clarify", question: "请先选择项目（例如「切到 WFXM」），再创建任务。" }
  }
  const constraints = stringList(call.args["constraints"])
  const mode = taskMode(call.args["mode"])
  return {
    kind: "start_task",
    goal,
    projectId: context.projectId,
    ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
    ...(constraints === undefined ? {} : { constraints }),
    ...(mode === undefined ? {} : { mode }),
    sourceRef: context.sourceRef,
  }
}

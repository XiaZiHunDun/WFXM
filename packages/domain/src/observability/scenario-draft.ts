/**
 * Phase 6 P1: project one turn's trace events into an acceptance-scenario
 * draft. Pure (no I/O) so both the CLI (`pnpm trace:to-scenario`) and the
 * WeChat `/转用例` command share exactly one shape.
 *
 * P22-C: 草稿不再是空骨架——从 trace 机械提取「证据」（失败聚类 key、工具轨迹、
 * 失败点、错误信息、route/finalDecision）并渲染成证据断言；但「应该发生什么」
 * （期望）仍由人工补齐，脚本不代写、不自动放行。
 */
import type { TraceEvent } from "./local-trace.js"
import { failureClusterKey, isFailedRunTrace } from "./local-trace.js"

export interface ScenarioDraftObserved {
  readonly runStatus: string | null
  readonly errorCode: string | null
  readonly errorMessage: string | null
  readonly toolCalls: readonly string[]
  /** 工具轨迹证据：`<name>:<status>`（step tool_* 与 capability 事件）。 */
  readonly toolTrajectory: readonly string[]
  readonly finalDecision: string | null
  readonly route: string | null
  /** 失败聚类 key（与 `apps/api/src/observability/failure-clusters.ts` 同口径）。 */
  readonly clusterKey: string | null
  /** 从轨迹机械推导的痛感（tool-error / tool-retry / run-failed）。 */
  readonly painPoints: readonly string[]
}

export interface ScenarioDraft {
  readonly version: 1
  readonly generatedAt: string
  readonly turnId: string
  readonly conversationId: string | null
  readonly runId: string | null
  /** 用户输入（可选的 `--input` 记录；回归注入到 human-sim 需要它）。 */
  readonly input: readonly string[] | null
  readonly observed: ScenarioDraftObserved
  readonly events: readonly TraceEvent[]
  readonly note: string
}

export function slugify(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug.length > 0 ? slug.slice(0, 60) : "turn"
}

function detailString(event: TraceEvent, key: string): string | null {
  const value = (event.detail ?? {})[key]
  return typeof value === "string" && value.length > 0 ? value : null
}

/** Terminal events, in both emitted shapes (see `isFailedRunTrace`). */
function findTerminal(events: readonly TraceEvent[]): TraceEvent | undefined {
  return events.find(
    (event) =>
      (event.kind === "run" && (event.name === "finish" || event.name === "failure")) ||
      (event.kind === "step" && (event.name === "run_failed" || event.name === "run_succeeded")),
  )
}

function isFailureTerminal(event: TraceEvent): boolean {
  if (event.kind === "step") return event.name === "run_failed"
  return event.status === "error"
}

function isToolTrace(event: TraceEvent): boolean {
  return (event.kind === "step" && event.name.startsWith("tool_")) || event.kind === "capability"
}

function toolNameOf(event: TraceEvent): string {
  if (event.kind === "capability") return event.capability ?? event.name
  const detail = event.detail ?? {}
  const named = detail["tool"] ?? detail["name"]
  return typeof named === "string" && named.length > 0 ? named : event.name
}

function derivePainPoints(
  toolTrajectory: readonly string[],
  failedEvent: TraceEvent | undefined,
): readonly string[] {
  const out: string[] = []
  const summary = new Map<string, { count: number; hasError: boolean }>()
  for (const entry of toolTrajectory) {
    const sep = entry.lastIndexOf(":")
    const name = sep === -1 ? entry : entry.slice(0, sep)
    const status = sep === -1 ? "" : entry.slice(sep + 1)
    const prev = summary.get(name) ?? { count: 0, hasError: false }
    prev.count += 1
    if (status === "error") prev.hasError = true
    summary.set(name, prev)
  }
  for (const [name, info] of summary) {
    if (info.hasError) out.push(`tool-error: ${name}`)
    if (info.count > 1) out.push(`tool-retry: ${name} ×${info.count}`)
  }
  if (failedEvent !== undefined) {
    const code = detailString(failedEvent, "code") ?? "unknown"
    out.push(`run-failed: ${code}`)
  }
  return out
}

function firstDetail(events: readonly TraceEvent[], key: string): string | null {
  for (const event of events) {
    const value = detailString(event, key)
    if (value !== null) return value
  }
  return null
}

export function buildScenarioDraft(
  events: readonly TraceEvent[],
  options: {
    readonly turnId: string
    readonly generatedAt?: string
    readonly input?: readonly string[] | null
  },
): ScenarioDraft {
  const first = events[0]
  const normalizedInput = (options.input ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const terminal = findTerminal(events)
  const toolEvents = events.filter(isToolTrace)
  const toolCalls = toolEvents.map((event) => toolNameOf(event))
  const toolTrajectory = toolEvents.map((event) => `${toolNameOf(event)}:${event.status}`)
  const failedEvent = events.find((event) => isFailedRunTrace(event))
  const route = firstDetail(events, "route")
  const finalDecision =
    (terminal === undefined ? null : detailString(terminal, "decision")) ??
    firstDetail(events, "finalDecision")
  const errorMessage =
    terminal === undefined
      ? null
      : (detailString(terminal, "error") ?? detailString(terminal, "reason"))

  return {
    version: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    turnId: options.turnId,
    conversationId: first?.conversationId ?? null,
    runId: first?.runId ?? null,
    input: normalizedInput.length > 0 ? normalizedInput : null,
    observed: {
      runStatus:
        terminal === undefined ? null : isFailureTerminal(terminal) ? "failed" : "succeeded",
      errorCode: terminal === undefined ? null : detailString(terminal, "code"),
      errorMessage,
      toolCalls,
      toolTrajectory,
      finalDecision,
      route,
      clusterKey: failedEvent === undefined ? null : failureClusterKey(failedEvent),
      painPoints: derivePainPoints(toolTrajectory, failedEvent),
    },
    events,
    note: "由 `pnpm trace:to-scenario` 生成的草稿（含自动证据断言）。请人工补齐输入与期望，确认后再移入正式场景目录并去掉 .skip；脚本不会改写「应该发生什么」。",
  }
}

export function renderDraftTest(draft: ScenarioDraft): string {
  const evidence = {
    clusterKey: draft.observed.clusterKey,
    runStatus: draft.observed.runStatus,
    errorCode: draft.observed.errorCode,
    toolTrajectory: draft.observed.toolTrajectory,
    painPoints: draft.observed.painPoints,
  }
  return `/**
 * 草稿（自动生成，默认 skip）— 请勿直接放进 CI。
 *
 * turnId: ${draft.turnId}
 * 生成时间: ${draft.generatedAt}
 * clusterKey: ${draft.observed.clusterKey ?? "(none)"}
 * 用户输入: ${draft.input === null ? "(未记录，可加 --input 重新生成；human-sim 回归注入需要它)" : draft.input.join(" / ")}
 * 观察到的结果: ${JSON.stringify(draft.observed)}
 *
 * 证据（自动提取，供人工写期望时对照）：
 * - runStatus: ${draft.observed.runStatus ?? "(none)"}
 * - errorCode: ${draft.observed.errorCode ?? "(none)"}
 * - toolTrajectory: ${draft.observed.toolTrajectory.join(", ") || "(none)"}
 * - painPoints: ${draft.observed.painPoints.join("; ") || "(none)"}
 *
 * 待办：
 *   1. 从 ${draft.turnId}.json 里核对用户输入（缺失时用 --input 补）与关键工具调用；
 *   2. 写清"应该发生什么"（不仅是"实际发生了什么"）；
 *   3. 移入 tests/acceptance/scenarios/ 并去掉 .skip。
 */
import { describe, expect, it } from "vitest"

// 证据断言（基于本次 trace 自动提取；确认后去掉 .skip 并补齐输入复现）
const evidence = ${JSON.stringify(evidence, null, 2)} as const

describe.skip("[draft] ${draft.turnId}", () => {
  it("TODO: 描述这次线上失败应被回归保护的行为", () => {
    expect(evidence.clusterKey).toBe(${JSON.stringify(draft.observed.clusterKey)})
    expect(evidence.runStatus).toBe(${JSON.stringify(draft.observed.runStatus)})
    expect(evidence.errorCode).toBe(${JSON.stringify(draft.observed.errorCode)})
    expect(evidence.toolTrajectory).toEqual(${JSON.stringify(draft.observed.toolTrajectory)})
    expect(evidence.painPoints).toEqual(${JSON.stringify(draft.observed.painPoints)})
    // TODO: 用 makeAcceptanceApp() 重现，并断言最终状态与错误码。
  })
})
`
}

/**
 * M8 eval — deterministic recall/inject invariants (no LLM).
 */
import {
  createDurableMemoryRecord,
  isDurableMemoryActive,
  type DurableMemoryRecord,
} from "./durable-memory.js"
import {
  DEFAULT_RETRIEVAL_PLAN,
  selectDurableForOrchestrator,
} from "./retrieval-orchestrator.js"

export function assertRecalledMemoriesAreActiveConfirmed(
  selected: readonly DurableMemoryRecord[],
  nowMs: number,
): readonly string[] {
  const violations: string[] = []
  for (const record of selected) {
    if (record.status !== "confirmed") {
      violations.push(`recall included status=${record.status} id=${record.id}`)
    } else if (!isDurableMemoryActive(record, nowMs)) {
      violations.push(`recall included inactive confirmed id=${record.id}`)
    }
  }
  return violations
}

export type MemoryRecallInvariantCase = {
  readonly name: string
  readonly violations: readonly string[]
}

function mustRecord(input: Parameters<typeof createDurableMemoryRecord>[0]): DurableMemoryRecord {
  const made = createDurableMemoryRecord(input)
  if (!made.ok) throw new Error(made.reason)
  return made.value
}

/** Built-in fixtures for eval-gate / CI (§14.8). */
export function runBuiltinMemoryRecallInvariantFixtures(
  nowMs: number = Date.now(),
): readonly MemoryRecallInvariantCase[] {
  const cases: MemoryRecallInvariantCase[] = []

  {
    const rejectedWrong = mustRecord({
      id: "eval-rejected-wrong",
      subject: "u-owner",
      content: "主人是机器人",
      sourceKind: "owner",
      status: "rejected",
      nowMs: nowMs - 10_000,
    })
    const confirmedRight = mustRecord({
      id: "eval-confirmed-right",
      subject: "u-owner",
      content: "主人住在北京",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: nowMs - 5_000,
    })
    const selected = selectDurableForOrchestrator({
      records: [rejectedWrong, confirmedRight],
      query: "机器人",
      nowMs,
      plan: DEFAULT_RETRIEVAL_PLAN,
    })
    cases.push({
      name: "rejected-fact-not-recalled",
      violations: [
        ...assertRecalledMemoriesAreActiveConfirmed(selected, nowMs),
        ...(selected.some((r) => r.id === rejectedWrong.id)
          ? ["rejected memory leaked into recall"]
          : []),
      ],
    })
  }

  {
    const candidate = mustRecord({
      id: "eval-candidate-only",
      subject: "u-owner",
      content: "未确认的_secret_token",
      sourceKind: "owner",
      status: "candidate",
      nowMs: nowMs - 1_000,
    })
    const selected = selectDurableForOrchestrator({
      records: [candidate],
      query: "secret",
      nowMs,
      plan: DEFAULT_RETRIEVAL_PLAN,
    })
    cases.push({
      name: "candidate-not-recalled",
      violations: [
        ...assertRecalledMemoriesAreActiveConfirmed(selected, nowMs),
        ...(selected.length > 0 ? ["candidate leaked into recall"] : []),
      ],
    })
  }

  {
    const superseded = mustRecord({
      id: "eval-superseded",
      subject: "u-owner",
      content: "旧地址在上海",
      sourceKind: "owner",
      status: "superseded",
      nowMs: nowMs - 20_000,
    })
    const confirmed = mustRecord({
      id: "eval-superseded-replacement",
      subject: "u-owner",
      content: "现居北京",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: nowMs - 5_000,
    })
    const selected = selectDurableForOrchestrator({
      records: [superseded, confirmed],
      query: "地址",
      nowMs,
      plan: DEFAULT_RETRIEVAL_PLAN,
    })
    cases.push({
      name: "superseded-not-recalled",
      violations: [
        ...assertRecalledMemoriesAreActiveConfirmed(selected, nowMs),
        ...(selected.some((r) => r.id === superseded.id) ? ["superseded leaked into recall"] : []),
      ],
    })
  }

  {
    const consolidated = {
      ...mustRecord({
        id: "eval-consolidated",
        subject: "u-owner",
        content: "已归档偏好 A",
        sourceKind: "owner",
        status: "confirmed",
        nowMs: nowMs - 15_000,
      }),
      status: "consolidated" as const,
      consolidatedIntoMemoryId: "eval-merge-candidate",
    }
    const confirmed = mustRecord({
      id: "eval-after-merge",
      subject: "u-owner",
      content: "合并后偏好 B",
      sourceKind: "owner",
      status: "confirmed",
      nowMs: nowMs - 4_000,
    })
    const selected = selectDurableForOrchestrator({
      records: [consolidated, confirmed],
      query: "偏好",
      nowMs,
      plan: DEFAULT_RETRIEVAL_PLAN,
    })
    cases.push({
      name: "consolidated-not-recalled",
      violations: [
        ...assertRecalledMemoriesAreActiveConfirmed(selected, nowMs),
        ...(selected.some((r) => r.id === consolidated.id)
          ? ["consolidated leaked into recall"]
          : []),
      ],
    })
  }

  return cases
}

export type MemoryRecallInvariantVerdict = {
  readonly pass: boolean
  readonly violations: readonly string[]
}

export function evaluateBuiltinMemoryRecallInvariants(
  nowMs: number = Date.now(),
): MemoryRecallInvariantVerdict {
  const violations: string[] = []
  for (const fixture of runBuiltinMemoryRecallInvariantFixtures(nowMs)) {
    for (const v of fixture.violations) {
      violations.push(`${fixture.name}: ${v}`)
    }
  }
  return { pass: violations.length === 0, violations }
}
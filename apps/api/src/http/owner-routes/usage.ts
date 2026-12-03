import type { Hono } from "hono"
import type { TraceEvent } from "@butler/domain/observability/local-trace.js"
import { isFailedRunTrace } from "@butler/domain/observability/local-trace.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { ownerAuthorized } from "../owner-auth.js"
import { unauthorizedForOwner } from "../owner-jargon.js"

/**
 * Per-conversation usage breakdown. `capabilityCalls` is a name → count
 * map so the owner UI can show which capabilities dominated a run.
 * Tokens/cost come from llm_call step events (D23/D24 trace payload).
 *
 * D63 T5 (audit #9 F-12): extend with run completion counts so the
 * owner /v1/owner/usage endpoint answers "how many runs failed in
 * last hour". Previously only llm_call tokens/cost + capability
 * counts were aggregated; run/approval/policy trace kinds were
 * silently dropped.
 */
interface ConversationUsage {
  readonly llmCalls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly costUsd: number
  readonly capabilityCalls: Readonly<Record<string, number>>
  readonly runsSucceeded: number
  readonly runsFailed: number
  readonly mediaCalls: number
  readonly mediaCostUsd: number
  readonly media: Readonly<Record<string, MediaUsageBucket>>
}

/** 按媒体类型聚合：图片计数、语音字符/秒、视频秒。 */
interface MediaUsageBucket {
  readonly calls: number
  readonly units: number
  readonly costUsd: number
}

/**
 * Aggregate across all conversations in the queried window.
 * `capabilityCalls` is the integer count (not a map) so the owner
 * dashboard can render a single total tile without re-summing the map.
 */
interface UsageTotals {
  readonly llmCalls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly costUsd: number
  readonly capabilityCalls: number
  readonly runsSucceeded: number
  readonly runsFailed: number
  readonly mediaCalls: number
  readonly mediaCostUsd: number
  readonly media: Readonly<Record<string, MediaUsageBucket>>
}

export interface UsageAggregate {
  readonly totals: UsageTotals
  readonly conversations: Readonly<Record<string, ConversationUsage>>
}

const UNSCOPED = "_unscoped"

// Mutable internal accumulator shape — the public types above are
// readonly. We mutate during the fold and cast at the return boundary.
interface MutableConversation {
  llmCalls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  capabilityCalls: Record<string, number>
  runsSucceeded: number
  runsFailed: number
  mediaCalls: number
  mediaCostUsd: number
  media: Record<string, MediaUsageBucket>
}

interface MutableTotals {
  llmCalls: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  capabilityCalls: number
  runsSucceeded: number
  runsFailed: number
  mediaCalls: number
  mediaCostUsd: number
  media: Record<string, MediaUsageBucket>
}

function emptyConversation(): MutableConversation {
  return {
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    capabilityCalls: {},
    runsSucceeded: 0,
    runsFailed: 0,
    mediaCalls: 0,
    mediaCostUsd: 0,
    media: {},
  }
}

function accumulateMedia(
  target: { mediaCalls: number; mediaCostUsd: number; media: Record<string, MediaUsageBucket> },
  event: TraceEvent,
): void {
  const detail = event.detail
  const kindRaw = detail["mediaKind"]
  const kind = typeof kindRaw === "string" ? kindRaw : "unknown"
  const unitsRaw = detail["units"]
  const units = typeof unitsRaw === "number" && Number.isFinite(unitsRaw) ? unitsRaw : 0
  const cost = event.costUsd ?? 0
  target.mediaCalls += 1
  target.mediaCostUsd += cost
  const bucket = target.media[kind] ?? { calls: 0, units: 0, costUsd: 0 }
  target.media[kind] = {
    calls: bucket.calls + 1,
    units: bucket.units + units,
    costUsd: bucket.costUsd + cost,
  }
}

function emptyTotals(): MutableTotals {
  return {
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    capabilityCalls: 0,
    runsSucceeded: 0,
    runsFailed: 0,
    mediaCalls: 0,
    mediaCostUsd: 0,
    media: {},
  }
}

/**
 * Pure aggregator. Buckets llm_call step events (counts + tokens + cost)
 * and capability events (counts by name per conversation, integer total
 * across conversations) per conversationId. Events with no
 * conversationId bucket under `_unscoped`. Non-llm_call step events
 * are ignored.
 */
export function aggregateUsage(events: readonly TraceEvent[]): UsageAggregate {
  const totals: MutableTotals = emptyTotals()
  const conversations: Record<string, MutableConversation> = {}

  const slotFor = (id: string): MutableConversation => {
    let s = conversations[id]
    if (!s) {
      s = emptyConversation()
      conversations[id] = s
    }
    return s
  }

  for (const e of events) {
    const convId = e.conversationId ?? UNSCOPED
    const slot = slotFor(convId)

    if (e.kind === "step" && e.name === "media_call") {
      accumulateMedia(slot, e)
      accumulateMedia(totals, e)
    } else if (e.kind === "step" && e.name === "llm_call") {
      slot.llmCalls += 1
      totals.llmCalls += 1
      if (e.token) {
        slot.inputTokens += e.token.inputTokens
        slot.outputTokens += e.token.outputTokens
        slot.totalTokens += e.token.totalTokens
        totals.inputTokens += e.token.inputTokens
        totals.outputTokens += e.token.outputTokens
        totals.totalTokens += e.token.totalTokens
      }
      if (e.costUsd !== null && e.costUsd !== undefined) {
        slot.costUsd += e.costUsd
        totals.costUsd += e.costUsd
      }
    } else if (e.kind === "capability") {
      const name = e.name
      slot.capabilityCalls = {
        ...slot.capabilityCalls,
        [name]: (slot.capabilityCalls[name] ?? 0) + 1,
      }
      totals.capabilityCalls += 1
    } else if (
      (e.kind === "step" && e.name === "run_succeeded") ||
      (e.kind === "run" && e.name === "finish" && e.status === "ok")
    ) {
      // D63 T5 (audit #9 F-12): extend aggregate to bucket run completion
      // events. Owner /v1/owner/usage now answers "how many runs
      // succeeded/failed in this window". Phase 6: run-engine emits
      // `run/finish` with status ok/error, so cover that shape too.
      slot.runsSucceeded += 1
      totals.runsSucceeded += 1
    } else if (isFailedRunTrace(e)) {
      slot.runsFailed += 1
      totals.runsFailed += 1
    }
  }

  return {
    totals: totals as UsageTotals,
    conversations: conversations as Record<string, ConversationUsage>,
  }
}

/**
 * Owner GET /v1/owner/usage?conversationId=&runId=&date=&limit=
 *
 * Returns the trace-bucket aggregate. `conversationId` / `runId` are optional;
 * `date` (YYYY-MM-DD, UTC) filters the window. `limit` defaults to 5000
 * (matches the upstream `tracer.list` default cap).
 */
export function registerUsageRoutes(app: Hono, _wiring: Wiring): void {
  app.get("/v1/owner/usage", async (c) => {
    if (!ownerAuthorized(c)) return unauthorizedForOwner(c)
    const tracer = getSharedLocalTracer()
    const conversationId = c.req.query("conversationId")?.trim() || undefined
    const runId = c.req.query("runId")?.trim() || undefined
    const date = c.req.query("date")?.trim() || undefined
    const limitRaw = Number(c.req.query("limit") ?? 5000)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 5000
    const all = tracer.list({
      ...(conversationId ? { conversationId } : {}),
      ...(runId ? { runId } : {}),
      limit,
    })
    const events =
      date === undefined
        ? all
        : all.filter((event) => new Date(event.createdAt).toISOString().slice(0, 10) === date)
    const agg = aggregateUsage(events)
    return c.json({
      enabled: tracer.config.enabled,
      totals: agg.totals,
      conversations: agg.conversations,
    })
  })
}

/**
 * Durable-memory fallback adapter (Phase 8 §9).
 *
 * agent-rag is the shared source of truth, but memory must not disappear when
 * that service is down. This adapter implements the same ports on top of the
 * existing `durable_memories` table so the composition root can chain
 * `http → durable`: reads fall back to local records and failed writes leave a
 * degraded copy for this machine / manual review.
 *
 * It reuses the table and domain helpers — no migration, no new store. Every
 * validation or storage error is logged and swallowed: memory failures must
 * never break a turn.
 */
import {
  createDurableMemoryRecord,
  selectDurableMemoriesForWorkingSet,
  type DurableMemoryRecord,
} from "@butler/domain/knowledge/durable-memory.js"
import { profileSlotRowsFromSnapshot } from "@butler/domain/knowledge/durable-memory-profile.js"
import {
  createDurableMemoryFromProposal,
  durableMemoryKindFromButlerFactKind,
  type DurableMemoryKind,
} from "@butler/domain"
import type { DurableMemoryStore } from "@butler/persistence"
import type {
  ButlerSessionSummaryEvent,
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryEvent } from "@butler/ports/core/task-memory.js"
import { envTruthy } from "../bootstrap/env-util.js"

function isTaskMemoryEnabled(env: NodeJS.ProcessEnv): boolean {
  return envTruthy(env["BUTLER_V5_TASK_MEMORY"])
}
import type { SharedMemoryPorts } from "../butler/memory-http.js"

/** Must match `createDurableMemoryRecord`'s content limit. */
const MAX_CONTENT_CHARS = 4000
/** Enough to find an existing duplicate without scanning the whole table. */
const DEDUPE_SCAN_LIMIT = 200

export interface DurableMemoryAdapterOptions {
  readonly store: DurableMemoryStore
  readonly ownerId: string
  /** Test seam; defaults to Date.now. */
  readonly now?: () => number
  /** Test seam; defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv
}

function logMemoryIssue(message: string): void {
  // eslint-disable-next-line no-console -- memory failures must reach operators
  console.error(`[butler-memory] ${message}`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncateContent(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length <= MAX_CONTENT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_CONTENT_CHARS - 1)}…`
}

function titleOf(content: string): string {
  const first = content.split("\n", 1)[0]?.trim() ?? ""
  if (first.length === 0) return "长期记忆"
  return first.length > 40 ? `${first.slice(0, 39)}…` : first
}

function taskContent(event: TaskMemoryEvent): string {
  const lines = [`任务：${event.goal}`, `结果：${event.status}`, event.summary]
  if (event.changedFiles !== undefined && event.changedFiles.length > 0) {
    lines.push(`变更文件：${event.changedFiles.join(", ")}`)
  }
  if (event.tests !== undefined) {
    lines.push(
      `测试：${event.tests.command} ${event.tests.passed ? "通过" : "失败"}` +
        (event.tests.summary === undefined ? "" : `（${event.tests.summary}）`),
    )
  }
  return lines.join("\n")
}

/**
 * Build ports backed only by the local durable-memory table.
 *
 * Recall is opt-in behind `BUTLER_V5_DURABLE_MEMORY` (same switch as the
 * inline durable prefix) so the fallback cannot inject memories on installs
 * that intentionally keep durable memory off. Writes are not gated: a failed
 * shared write should still leave an audit copy.
 */
export function createDurableMemoryAdapter(
  options: DurableMemoryAdapterOptions,
): SharedMemoryPorts {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const subject = options.ownerId.trim()

  async function listRecent(): Promise<readonly DurableMemoryRecord[]> {
    return options.store.listBySubject({ subject, limit: DEDUPE_SCAN_LIMIT })
  }

  async function create(input: {
    readonly content: string
    readonly sourceKind: "owner" | "message"
    readonly status: "candidate" | "confirmed"
    readonly provenance: { readonly messageId?: string; readonly note?: string }
  }): Promise<void> {
    if (subject.length === 0) return
    const content = truncateContent(input.content)
    if (content.length === 0) {
      logMemoryIssue("durable write skipped: empty content")
      return
    }
    const made = createDurableMemoryRecord({
      subject,
      content,
      sourceKind: input.sourceKind,
      status: input.status,
      provenance: input.provenance,
      nowMs: now(),
    })
    if (!made.ok) {
      logMemoryIssue(`durable write rejected: ${made.reason}`)
      return
    }
    await options.store.create(made.value)
  }

  async function hasContent(content: string): Promise<boolean> {
    const wanted = content.trim()
    if (wanted.length === 0) return true
    const rows = await listRecent()
    return rows.some((row) => row.content.trim() === wanted)
  }

  async function hasMessageId(messageId: string): Promise<boolean> {
    const rows = await listRecent()
    return rows.some((row) => row.provenance.messageId === messageId)
  }

  return {
    butler: {
      async recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void> {
        try {
          const evidence = {
            sessionId: event.sessionId,
            ...(event.projectId?.trim() ? { scopeProjectId: event.projectId.trim() } : {}),
          }
          for (const proposal of event.structuredProposals ?? []) {
            const content = truncateContent(
              proposal.title && proposal.title.trim().length > 0
                ? `${proposal.title.trim()}\n${proposal.content.trim()}`
                : proposal.content.trim(),
            )
            if (content.length === 0 || (await hasContent(content))) continue
            const kind = proposal.memoryKind as DurableMemoryKind
            const made = createDurableMemoryFromProposal({
              _tag: "SessionSummaryFact",
              subject,
              content,
              memoryKind: kind,
              ...(proposal.canonicalKey === undefined
                ? {}
                : { canonicalKey: proposal.canonicalKey }),
              ...(proposal.payload === undefined ? {} : { payload: proposal.payload }),
              evidence,
            })
            if (made.ok) await options.store.create(made.value)
            else logMemoryIssue(`durable structured intake rejected: ${made.reason}`)
          }
          const summary = truncateContent(event.summary)
          if (summary.length > 0 && !(await hasContent(summary))) {
            const made = createDurableMemoryFromProposal({
              _tag: "SessionSummaryFact",
              subject,
              content: summary,
              evidence,
            })
            if (made.ok) await options.store.create(made.value)
            else logMemoryIssue(`durable session summary rejected: ${made.reason}`)
          }
          if (event.profile) {
            for (const slot of profileSlotRowsFromSnapshot(event.profile)) {
              if (await hasContent(slot.content)) continue
              const made = createDurableMemoryFromProposal({
                _tag: "SessionSummaryFact",
                subject,
                content: slot.content,
                memoryKind: "profile_slot",
                canonicalKey: slot.canonicalKey,
                payload: slot.payload,
                evidence,
              })
              if (made.ok) await options.store.create(made.value)
              else logMemoryIssue(`durable profile slot rejected: ${made.reason}`)
            }
          }
          for (const fact of event.facts ?? []) {
            const content = truncateContent(`${fact.title}\n${fact.text}`)
            if (content.length === 0 || (await hasContent(content))) continue
            const made = createDurableMemoryFromProposal({
              _tag: "SessionSummaryFact",
              subject,
              content,
              evidence,
              memoryKind: durableMemoryKindFromButlerFactKind(fact.kind),
              payload: {
                factKind: fact.kind ?? "note",
                tags: (fact.tags ?? []).join(","),
              },
            })
            if (made.ok) await options.store.create(made.value)
            else logMemoryIssue(`durable session fact rejected: ${made.reason}`)
          }
        } catch (error) {
          logMemoryIssue(`durable session write failed: ${errorMessage(error)}`)
        }
      },

      async rememberUserMemory(input): Promise<void> {
        try {
          const content = truncateContent(`${input.fact.title}\n${input.fact.text}`)
          if (content.length === 0 || (await hasContent(content))) return
          const made = createDurableMemoryFromProposal({
            _tag: "ExplicitRemember",
            subject,
            content,
            evidence: {},
          })
          if (made.ok) await options.store.create(made.value)
          else logMemoryIssue(`durable remember rejected: ${made.reason}`)
        } catch (error) {
          logMemoryIssue(`durable remember failed: ${errorMessage(error)}`)
        }
      },

      async recallUserMemory(
        query: string,
        limit?: number,
      ): Promise<readonly RecalledUserMemory[]> {
        if (!envTruthy(env["BUTLER_V5_DURABLE_MEMORY"])) return []
        if (subject.length === 0) return []
        try {
          const records = await options.store.listBySubject({
            subject,
            status: "confirmed",
            limit: 40,
          })
          const selected = selectDurableMemoriesForWorkingSet({
            records,
            nowMs: now(),
            query,
            limit: limit ?? 8,
          })
          return selected.map((record) => ({
            title: titleOf(record.content),
            text: record.content,
          }))
        } catch (error) {
          logMemoryIssue(`durable recall failed: ${errorMessage(error)}`)
          return []
        }
      },
    },

    task: {
      async recordTaskOutcome(event: TaskMemoryEvent): Promise<void> {
        if (!isTaskMemoryEnabled(env)) return
        try {
          if (await hasMessageId(event.taskId)) return
          await create({
            content: taskContent(event),
            sourceKind: "message",
            status: "candidate",
            provenance: { messageId: event.taskId, note: `task ${event.status}` },
          })
        } catch (error) {
          logMemoryIssue(`durable task write failed: ${errorMessage(error)}`)
        }
      },
    },
  }
}

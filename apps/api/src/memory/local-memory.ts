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
import { trigramJaccard } from "@butler/domain/knowledge/dedup.js"
import { parseDedupConfig } from "./dedup-config.js"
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

function normalizeForDedup(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase()
}

function projectScopeFromNote(note: string | undefined): string | undefined {
  if (!note) return undefined
  const match = /project:([^\s;,]+)/.exec(note)
  return match?.[1]
}

function rowInProjectScope(row: DurableMemoryRecord, scope: string | undefined): boolean {
  if (scope === undefined) return true
  const existing = projectScopeFromNote(row.provenance.note)
  return existing === undefined || existing === scope
}

const COMMAND_RECEIPT_LINE =
  /^(?:(?:已记录候选记忆|已确认记忆|已丢弃候选记忆|已拒绝记忆|已忘记记忆)(?:[（(\s]*[0-9a-f]{6,}.*)?|回复[「"']?\/确认记忆[」"']?后生效)[。.!！]?$/u

/** 去掉 intake 从命令回执里抄来的状态括号与提示行，避免噪音入库。 */
function sanitizeSessionText(text: string): string {
  return text
    .replace(
      /[（(][^（）()\n]*(?:候选记忆|已确认记忆|已丢弃|已忘记|记忆编号)[^（）()\n]*[）)]/gu,
      "",
    )
    .split(/\r?\n/u)
    .filter((line) => !COMMAND_RECEIPT_LINE.test(line.trim()))
    .join("\n")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
}

function charNgrams(text: string, size: number): Set<string> {
  const grams = new Set<string>()
  for (let index = 0; index + size <= text.length; index += 1) {
    grams.add(text.slice(index, index + size))
  }
  return grams
}

function ngramCoverage(a: string, b: string, size: number): number {
  const source = charNgrams(a, size)
  if (source.size === 0) return 0
  const target = charNgrams(b, size)
  let hit = 0
  for (const gram of source) if (target.has(gram)) hit += 1
  return hit / source.size
}

const DEDUP_SHARED_SEGMENT_CHARS = 8

function sharesDistinctiveSegment(a: string, b: string): boolean {
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  if (shorter.length < DEDUP_SHARED_SEGMENT_CHARS) return false
  for (let index = 0; index + DEDUP_SHARED_SEGMENT_CHARS <= shorter.length; index += 1) {
    if (longer.includes(shorter.slice(index, index + DEDUP_SHARED_SEGMENT_CHARS))) return true
  }
  return false
}

/** 同项目内「同一事实换措辞/多一个标题」的词面近似重复（双向 bigram 覆盖/共享长片段）。 */
function isNearDuplicateNormalized(a: string, b: string, threshold: number): boolean {
  if (a === b) return true
  const shorter = Math.min(a.length, b.length)
  if (shorter === 0) return false
  if (sharesDistinctiveSegment(a, b)) return true
  const ratio = Math.max(a.length, b.length) / shorter
  if (ratio > 1.35) return false
  const required = Math.max(0.72, Math.min(threshold, 0.85) - 0.1)
  return Math.min(ngramCoverage(a, b, 2), ngramCoverage(b, a, 2)) >= required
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
  const dedupCfg = parseDedupConfig(env)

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

  async function hasContent(content: string, scope?: string): Promise<boolean> {
    const wanted = content.trim()
    if (wanted.length === 0) return true
    const rows = await listRecent()
    return rows.some((row) => rowInProjectScope(row, scope) && row.content.trim() === wanted)
  }

  async function hasMessageId(messageId: string): Promise<boolean> {
    const rows = await listRecent()
    return rows.some((row) => row.provenance.messageId === messageId)
  }

  async function isDuplicateContent(content: string, scope?: string): Promise<boolean> {
    if (await hasContent(content, scope)) return true
    if (!dedupCfg.enabled) return false
    try {
      const normalized = normalizeForDedup(content)
      if (normalized.length === 0) return false
      const rows = await listRecent()
      // rejected/superseded 也参与去重：用户拒绝/忘记过的事实不能被会话 intake 复活。
      const active = rows.filter((row) => rowInProjectScope(row, scope)).slice(0, dedupCfg.limit)
      return active.some((row) => {
        const other = normalizeForDedup(row.content)
        if (other.length === 0) return false
        if (other === normalized) return true
        if (trigramJaccard(normalized, other) >= dedupCfg.threshold) return true
        return isNearDuplicateNormalized(normalized, other, dedupCfg.threshold)
      })
    } catch (error) {
      logMemoryIssue(`durable intake dedup failed: ${errorMessage(error)}`)
      return false
    }
  }

  return {
    butler: {
      async listExistingMemories(input) {
        if (subject.length === 0) return []
        try {
          const rows = await options.store.listBySubject({
            subject,
            limit: DEDUPE_SCAN_LIMIT,
          })
          return rows
            .filter((row) => rowInProjectScope(row, input.projectId))
            .slice(0, input.limit ?? 40)
            .map((row) => ({
              content: row.content,
              memoryKind: row.memoryKind,
              status: row.status,
            }))
        } catch (error) {
          logMemoryIssue(`durable existing memory list failed: ${errorMessage(error)}`)
          return []
        }
      },

      async recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void> {
        try {
          const evidence = {
            sessionId: event.sessionId,
            ...(event.projectId?.trim() ? { scopeProjectId: event.projectId.trim() } : {}),
          }
          const projectScope = event.projectId?.trim() || undefined
          const proposals = event.structuredProposals ?? []
          const intakeMode = event.structuredProposals !== undefined
          const hasStructured = proposals.length > 0
          for (const proposal of proposals) {
            const body = sanitizeSessionText(proposal.content)
            if (body.length === 0) continue
            const title = proposal.title?.trim()
            const content = truncateContent(title ? `${title}\n${body}` : body)
            if (
              content.length === 0 ||
              (await isDuplicateContent(content, projectScope)) ||
              (title !== undefined &&
                title.length > 0 &&
                (await isDuplicateContent(body, projectScope)))
            ) {
              continue
            }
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
          // 结构化 intake 已产出 proposals 时，summary/profile/facts 只是同内容的
          // 另一种表述，不再各自生成候选（避免一次摘要刷出多条相似候选）。
          // intake 模式即使 proposals 为空，summary 也只是会话概括，不是候选记忆。
          if (!hasStructured) {
            if (!intakeMode) {
              const summary = truncateContent(event.summary)
              if (summary.length > 0 && !(await isDuplicateContent(summary, projectScope))) {
                const made = createDurableMemoryFromProposal({
                  _tag: "SessionSummaryFact",
                  subject,
                  content: summary,
                  evidence,
                })
                if (made.ok) await options.store.create(made.value)
                else logMemoryIssue(`durable session summary rejected: ${made.reason}`)
              }
            }
            if (event.profile) {
              for (const slot of profileSlotRowsFromSnapshot(event.profile)) {
                if (await isDuplicateContent(slot.content, projectScope)) continue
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
              if (content.length === 0 || (await isDuplicateContent(content, projectScope))) {
                continue
              }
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
        _userId?: string,
        projectId?: string,
      ): Promise<readonly RecalledUserMemory[]> {
        if (!envTruthy(env["BUTLER_V5_DURABLE_MEMORY"])) return []
        if (subject.length === 0) return []
        try {
          const all = await options.store.listBySubject({
            subject,
            status: "confirmed",
            limit: 40,
          })
          const records =
            projectId === undefined
              ? all
              : all.filter((row) => {
                  const scope = projectScopeFromNote(row.provenance.note)
                  return scope === undefined || scope === projectId
                })
          const selected = selectDurableMemoriesForWorkingSet({
            records,
            nowMs: now(),
            query,
            limit: limit ?? 8,
          })
          return selected.map((record) => ({
            id: record.id,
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

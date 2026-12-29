/**
 * M3 — one-shot import from legacy `memory.json` (local-memory-store format) into
 * `durable_memories`. New rows are candidates unless explicitly marked confirmed.
 */
import { readFile } from "node:fs/promises"
import { createDurableMemoryRecord } from "@butler/domain/knowledge/durable-memory.js"
import type { DurableMemoryStore } from "@butler/persistence"

interface LegacyMemoryRecord {
  readonly ownerId: string
  readonly scope: "user" | "project"
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly client: string
  readonly occurredAt: string
}

interface LegacyMemoryFile {
  readonly version?: number
  readonly records: readonly LegacyMemoryRecord[]
}

export interface ImportLegacyMemoryOptions {
  readonly path: string
  readonly defaultSubject?: string
  /** Optional ownerId remap (e.g. legacy default `owner` → configured WeChat owner id). */
  readonly subjectOverrides?: Readonly<Record<string, string>>
  /** Optional project token appended to provenance note (WeChat `/记忆` scoping). */
  readonly projectId?: string
  readonly dryRun?: boolean
}

export interface ImportLegacyMemoryResult {
  readonly scanned: number
  readonly imported: number
  readonly skipped: number
  readonly skippedReasons: Readonly<Record<string, number>>
}

function contentOf(record: LegacyMemoryRecord): string {
  const text = record.text.trim()
  const title = record.title.trim()
  if (text.length === 0) return title
  if (title.length === 0 || text.startsWith(title)) return text
  return `${title}\n${text}`
}

function isConfirmedLegacy(record: LegacyMemoryRecord): boolean {
  const kind = record.kind.trim().toLowerCase()
  return kind === "confirmed" || kind === "owner-confirmed"
}

function sourceKindOf(record: LegacyMemoryRecord): "owner" | "message" {
  const kind = record.kind.trim().toLowerCase()
  if (kind === "session") return "message"
  return "owner"
}

export async function importLegacyMemoryFile(
  store: DurableMemoryStore,
  options: ImportLegacyMemoryOptions,
): Promise<ImportLegacyMemoryResult> {
  const raw = await readFile(options.path, "utf8")
  const parsed = JSON.parse(raw) as Partial<LegacyMemoryFile>
  const records = Array.isArray(parsed.records) ? parsed.records : []
  const defaultSubject = (options.defaultSubject ?? "owner").trim()
  const skippedReasons: Record<string, number> = {}
  let imported = 0
  let skipped = 0

  const bumpSkip = (reason: string): void => {
    skipped += 1
    skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1
  }

  for (let index = 0; index < records.length; index += 1) {
    const row = records[index]
    if (row === undefined) continue
    const rawSubject = (row.ownerId ?? defaultSubject).trim() || defaultSubject
    const subject = options.subjectOverrides?.[rawSubject]?.trim() || rawSubject
    const content = contentOf(row)
    if (content.length === 0) {
      bumpSkip("empty")
      continue
    }
    const sourceKind = sourceKindOf(row)
    const status = isConfirmedLegacy(row) ? "confirmed" : "candidate"
    const projectId = options.projectId?.trim() ?? ""
    const noteBase = `legacy-import;scope=${row.scope};kind=${row.kind};client=${row.client}`
    const note = projectId.length > 0 ? `${noteBase};project:${projectId}` : noteBase
    const provenance =
      sourceKind === "message"
        ? {
            messageId: `legacy-json:${row.occurredAt || index}`,
            note,
          }
        : {
            note,
          }
    const made = createDurableMemoryRecord({
      subject,
      content,
      sourceKind,
      status,
      provenance,
    })
    if (!made.ok) {
      bumpSkip(made.reason)
      continue
    }
    if (!options.dryRun) {
      await store.create(made.value)
    }
    imported += 1
  }

  return {
    scanned: records.length,
    imported,
    skipped,
    skippedReasons,
  }
}

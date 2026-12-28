/**
 * Project Knowledge — layer 3 (DESIGN §9).
 * Project-scoped notes and file snapshots; not Durable Memory; not Transcript.
 */
import type { DocumentRecord } from "./document-ingest.js"

export type ProjectKnowledgeId = string

export type ProjectKnowledgeKind =
  "file_snapshot" | "memory_md" | "manual_note" | "ingested_document"

export const PROJECT_KNOWLEDGE_KINDS: readonly ProjectKnowledgeKind[] = [
  "file_snapshot",
  "memory_md",
  "manual_note",
  "ingested_document",
]

export interface ProjectKnowledgeProvenance {
  readonly conversationId?: string
  readonly messageId?: string
  readonly documentId?: string
  readonly sourcePath?: string
  readonly sourceMtimeMs?: number
  readonly sourceSize?: number
  readonly note?: string
}

export interface ProjectKnowledgeRecord {
  readonly id: ProjectKnowledgeId
  readonly projectId: string
  readonly title: string
  readonly kind: ProjectKnowledgeKind
  readonly body: string
  readonly byteSize: number
  readonly provenance: ProjectKnowledgeProvenance
  readonly createdAt: number
  readonly updatedAt: number
}

export interface CreateProjectKnowledgeInput {
  readonly id?: string
  readonly projectId: string
  readonly title: string
  readonly kind: ProjectKnowledgeKind
  readonly body: string
  readonly provenance?: ProjectKnowledgeProvenance
  readonly nowMs?: number
  readonly maxBodyChars?: number
}

export type ProjectKnowledgeValidation =
  | { readonly ok: true; readonly value: ProjectKnowledgeRecord }
  | { readonly ok: false; readonly reason: string }

export function normalizeProjectId(projectId: string): string {
  return projectId.trim()
}

const DEFAULT_PROJECT_KNOWLEDGE_INBOUND_MAP = "wechat:WFXM"

/**
 * Map inbound conversation projectId (e.g. ilink default `wechat`) to PK store projectId.
 * Override: BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP=wechat:WFXM,LingWen1:LingWen
 */
/** Distinct PK store ids referenced by inbound map (`to` side). */
export function listProjectKnowledgeInboundTargets(
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  const mapRaw = (
    env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"] ?? DEFAULT_PROJECT_KNOWLEDGE_INBOUND_MAP
  ).trim()
  if (!mapRaw) return []
  const out = new Set<string>()
  for (const pair of mapRaw.split(",")) {
    const colon = pair.indexOf(":")
    if (colon <= 0) continue
    const to = pair.slice(colon + 1).trim()
    if (to) out.add(to)
  }
  return [...out]
}

export function resolveProjectKnowledgeInboundProjectId(
  inboundProjectId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const id = normalizeProjectId(inboundProjectId)
  if (!id) return id
  const mapRaw = (
    env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"] ?? DEFAULT_PROJECT_KNOWLEDGE_INBOUND_MAP
  ).trim()
  if (!mapRaw) return id
  for (const pair of mapRaw.split(",")) {
    const colon = pair.indexOf(":")
    if (colon <= 0) continue
    const from = pair.slice(0, colon).trim()
    const to = pair.slice(colon + 1).trim()
    if (from && to && id === from) return to
  }
  return id
}

export function createProjectKnowledgeRecord(
  input: CreateProjectKnowledgeInput,
): ProjectKnowledgeValidation {
  const projectId = normalizeProjectId(input.projectId)
  const title = input.title.trim()
  const bodyRaw = typeof input.body === "string" ? input.body : ""
  if (!projectId) return { ok: false, reason: "projectId is required" }
  if (!title) return { ok: false, reason: "title is required" }
  if (!PROJECT_KNOWLEDGE_KINDS.includes(input.kind)) {
    return { ok: false, reason: "invalid kind" }
  }
  if (!bodyRaw.trim()) return { ok: false, reason: "body is required" }

  const maxBody = input.maxBodyChars ?? 100_000
  if (bodyRaw.length > maxBody) {
    return { ok: false, reason: `body exceeds maxBodyChars (${maxBody})` }
  }

  const nowMs = input.nowMs ?? Date.now()
  const body = bodyRaw.length > maxBody ? `${bodyRaw.slice(0, maxBody)}\n…[truncated]` : bodyRaw

  return {
    ok: true,
    value: {
      id: (input.id ?? crypto.randomUUID()).trim(),
      projectId,
      title,
      kind: input.kind,
      body,
      byteSize: Buffer.byteLength(body, "utf8"),
      provenance: input.provenance ?? {},
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  }
}

export function projectKnowledgeFromDocument(input: {
  readonly projectId: string
  readonly document: DocumentRecord
  readonly title?: string
  readonly nowMs?: number
}): ProjectKnowledgeValidation {
  if (input.document.status !== "ready") {
    return { ok: false, reason: "document is not ready" }
  }
  return createProjectKnowledgeRecord({
    projectId: input.projectId,
    title: input.title?.trim() || input.document.title,
    kind: "ingested_document",
    body: input.document.extractedText,
    provenance: {
      documentId: input.document.id,
      ...(input.document.provenance.sourcePath
        ? { sourcePath: input.document.provenance.sourcePath }
        : {}),
      note: `promoted from document ${input.document.title}`,
    },
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  })
}

export function matchProjectKnowledgeQuery(record: ProjectKnowledgeRecord, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay =
    `${record.title}\n${record.body}\n${record.provenance.note ?? ""}\n${record.provenance.sourcePath ?? ""}`.toLowerCase()
  return hay.includes(q)
}

export function selectProjectKnowledgeForRecall(input: {
  readonly records: readonly ProjectKnowledgeRecord[]
  readonly query?: string
  readonly limit?: number
}): readonly ProjectKnowledgeRecord[] {
  const limit = input.limit ?? 5
  return input.records
    .filter((r) => matchProjectKnowledgeQuery(r, input.query ?? ""))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit))
}

/** Working-set inject: query match first, else recent ingest (user utterance rarely substring-matches). */
export function selectProjectKnowledgeForWorkingSet(input: {
  readonly records: readonly ProjectKnowledgeRecord[]
  readonly query?: string
  readonly limit?: number
}): readonly ProjectKnowledgeRecord[] {
  const limit = input.limit ?? 6
  const matched = selectProjectKnowledgeForRecall({
    records: input.records,
    ...(input.query !== undefined ? { query: input.query } : {}),
    limit,
  })
  if (matched.length > 0) return matched
  return [...input.records].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, limit))
}

export function formatProjectKnowledgeSnippet(
  record: ProjectKnowledgeRecord,
  maxChars = 800,
): string {
  const body = record.body.length <= maxChars ? record.body : `${record.body.slice(0, maxChars)}…`
  const path = record.provenance.sourcePath ? ` path=${record.provenance.sourcePath}` : ""
  return `[${record.kind}] ${record.title}${path}\n${body}`
}

export function formatProjectKnowledgePrefix(
  records: readonly ProjectKnowledgeRecord[],
): string | null {
  if (records.length === 0) return null
  const lines = records.map((r, i) => `${i + 1}. ${formatProjectKnowledgeSnippet(r, 400)}`)
  return `Project Knowledge (confirmed ingest, substring recall):\n${lines.join("\n\n")}`
}

/**
 * G5: expand the set of project ids to recall over.
 *
 * Backward-compatible: when neither `projects` nor an explicit `projectId`
 * is given, only the current conversation project (`contextProjectId`) is
 * recalled. Explicit `projectId` may point at any project (cross-project).
 * `projects` may be a comma-separated list or `"*"` for all known projects.
 */
export function expandRecallProjectIds(input: {
  readonly contextProjectId: string
  readonly requestedProjectId?: string
  readonly projects?: string
  readonly allProjectIds?: readonly string[]
}):
  | { readonly ok: true; readonly projectIds: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const projectsRaw = (input.projects ?? "").trim()
  if (projectsRaw === "*") {
    const all = (input.allProjectIds ?? []).filter((id) => id.trim().length > 0)
    if (all.length === 0) return { ok: false, reason: "no projects known" }
    return { ok: true, projectIds: all }
  }
  if (projectsRaw) {
    const ids = [
      ...new Set(
        projectsRaw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    ]
    if (ids.length === 0) return { ok: false, reason: "no valid project ids in projects" }
    return { ok: true, projectIds: ids }
  }
  const id = (input.requestedProjectId ?? "").trim() || (input.contextProjectId ?? "").trim()
  if (!id) return { ok: false, reason: "projectId is required for project knowledge recall" }
  return { ok: true, projectIds: [id] }
}

/**
 * G5: aggregate cross-project recall into a single snippet string.
 * Single project keeps the original snippet format (no project prefix);
 * multiple projects prefix each entry with `[{projectId}]`.
 * Returns null when nothing matched.
 */
export function formatCrossProjectRecall(input: {
  readonly query: string
  readonly limit: number
  readonly byProject: readonly {
    readonly projectId: string
    readonly records: readonly ProjectKnowledgeRecord[]
  }[]
  readonly formatSnippet?: (r: ProjectKnowledgeRecord) => string
}): string | null {
  const multi = input.byProject.length > 1
  const formatSnippet = input.formatSnippet ?? formatProjectKnowledgeSnippet
  const groups = input.byProject
    .map((g) => ({
      projectId: g.projectId,
      records: selectProjectKnowledgeForRecall({
        records: g.records,
        query: input.query,
        limit: input.limit,
      }),
    }))
    .filter((g) => g.records.length > 0)
  if (groups.length === 0) return null

  const lines: string[] = []
  let n = 0
  for (const group of groups) {
    for (const r of group.records) {
      if (n >= input.limit) break
      const prefix = multi ? `[${group.projectId}] ` : ""
      lines.push(`${n + 1}. ${prefix}${formatSnippet(r)}`)
      n += 1
    }
  }
  if (lines.length === 0) return null
  return lines.join("\n\n")
}

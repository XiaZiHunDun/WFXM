/**
 * M5 — unified Memory Intake: every proposal lands as **candidate** with evidence.
 */
import {
  createDurableMemoryRecord,
  type CreateDurableMemoryInput,
  type DurableMemoryKind,
  type DurableMemoryPayload,
  type DurableMemoryProvenance,
  type DurableMemoryValidation,
} from "./durable-memory.js"

export type MemoryProposalEvidence = {
  readonly conversationId?: string
  readonly messageId?: string
  readonly documentId?: string
  readonly sessionId?: string
  /** Wechat / multi-project scoping (stored in provenance.note as `project:<id>`). */
  readonly scopeProjectId?: string
}

export type MemoryProposal =
  | {
      readonly _tag: "ExplicitRemember"
      readonly subject: string
      readonly content: string
      readonly memoryKind?: DurableMemoryKind
      readonly canonicalKey?: string
      readonly payload?: DurableMemoryPayload
      readonly evidence: MemoryProposalEvidence
    }
  | {
      readonly _tag: "Correction"
      readonly subject: string
      readonly content: string
      readonly memoryKind?: DurableMemoryKind
      readonly canonicalKey?: string
      readonly payload?: DurableMemoryPayload
      readonly evidence: MemoryProposalEvidence
    }
  | {
      readonly _tag: "SessionSummaryFact"
      readonly subject: string
      readonly content: string
      readonly memoryKind?: DurableMemoryKind
      readonly canonicalKey?: string
      readonly payload?: DurableMemoryPayload
      readonly evidence: MemoryProposalEvidence
    }
  | {
      readonly _tag: "DocumentPromote"
      readonly subject: string
      readonly content: string
      readonly memoryKind?: DurableMemoryKind
      readonly canonicalKey?: string
      readonly payload?: DurableMemoryPayload
      readonly evidence: MemoryProposalEvidence
    }

const MAX_CANONICAL_KEY_CHARS = 200
const MAX_PAYLOAD_JSON_CHARS = 8192

function provenanceFromEvidence(
  proposal: MemoryProposal,
  noteParts: readonly string[],
): DurableMemoryProvenance | { readonly error: string } {
  const e = proposal.evidence
  const scope =
    e.scopeProjectId?.trim() ? [`project:${e.scopeProjectId.trim()}`] : ([] as string[])
  const note = [...noteParts, ...scope].filter((p) => p.trim().length > 0).join(";")
  const base: DurableMemoryProvenance = {
    ...(e.conversationId?.trim() ? { conversationId: e.conversationId.trim() } : {}),
    ...(e.messageId?.trim() ? { messageId: e.messageId.trim() } : {}),
    ...(e.documentId?.trim() ? { documentId: e.documentId.trim() } : {}),
    ...(note.length > 0 ? { note } : {}),
  }
  if (proposal._tag === "SessionSummaryFact") {
    const messageId = base.messageId ?? e.sessionId?.trim()
    if (!messageId) {
      return { error: "session summary requires messageId or sessionId in evidence" }
    }
    return { ...base, messageId }
  }
  if (proposal._tag === "DocumentPromote" && !base.documentId) {
    return { error: "document promote requires documentId in evidence" }
  }
  return base
}

function defaultMemoryKind(proposal: MemoryProposal): DurableMemoryKind {
  if (proposal.memoryKind !== undefined) return proposal.memoryKind
  switch (proposal._tag) {
    case "ExplicitRemember":
      return "preference"
    case "Correction":
      return "fact"
    case "SessionSummaryFact":
      return "fact"
    case "DocumentPromote":
      return "fact"
  }
}

function sourceKindOf(proposal: MemoryProposal): CreateDurableMemoryInput["sourceKind"] {
  switch (proposal._tag) {
    case "ExplicitRemember":
    case "Correction":
      return "owner"
    case "SessionSummaryFact":
      return "message"
    case "DocumentPromote":
      return "document"
  }
}

function intakeNoteParts(proposal: MemoryProposal): readonly string[] {
  switch (proposal._tag) {
    case "ExplicitRemember":
      return ["intake:explicit-remember"]
    case "Correction":
      return ["intake:correction"]
    case "SessionSummaryFact":
      return ["intake:session-summary"]
    case "DocumentPromote":
      return ["intake:document-promote"]
  }
}

export function createDurableMemoryFromProposal(
  proposal: MemoryProposal,
  options?: { readonly nowMs?: number; readonly id?: string },
): DurableMemoryValidation {
  const content = proposal.content.trim()
  const subject = proposal.subject.trim()
  if (!subject) return { ok: false, reason: "subject is required" }
  if (!content) return { ok: false, reason: "content is required" }

  const canonicalKey = proposal.canonicalKey?.trim()
  if (canonicalKey && canonicalKey.length > MAX_CANONICAL_KEY_CHARS) {
    return { ok: false, reason: "canonicalKey exceeds max length" }
  }

  let payload: DurableMemoryPayload | undefined
  if (proposal.payload !== undefined) {
    try {
      const serialized = JSON.stringify(proposal.payload)
      if (serialized.length > MAX_PAYLOAD_JSON_CHARS) {
        return { ok: false, reason: "payload exceeds max serialized size" }
      }
      payload = proposal.payload
    } catch {
      return { ok: false, reason: "payload must be JSON-serializable" }
    }
  }

  const provenanceResult = provenanceFromEvidence(proposal, intakeNoteParts(proposal))
  if ("error" in provenanceResult) {
    return { ok: false, reason: provenanceResult.error }
  }
  const provenance = provenanceResult

  return createDurableMemoryRecord({
    ...(options?.id ? { id: options.id } : {}),
    subject,
    content,
    sourceKind: sourceKindOf(proposal),
    status: "candidate",
    memoryKind: defaultMemoryKind(proposal),
    ...(canonicalKey ? { canonicalKey } : {}),
    ...(payload !== undefined ? { payload } : {}),
    provenance,
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  })
}
/**
 * P4.2: butler-layer memory port.
 *
 * The butler runtime projects finished sessions into user-scope memory; it
 * never imports a memory store. `agent-rag` supplies the adapter at the
 * composition root. Native transcripts stay in the butler session store.
 */

export type ButlerMemoryKind =
  "profile" | "preference" | "relationship" | "commitment" | "convention" | "note"

export interface ButlerMemoryFact {
  readonly title: string
  readonly text: string
  readonly kind?: ButlerMemoryKind
  readonly tags?: readonly string[]
}

export interface ButlerProfileSnapshot {
  readonly displayName?: string
  readonly communicationStyle?: string
  readonly preferences?: readonly string[]
  readonly commitments?: readonly string[]
  readonly relationships?: readonly {
    readonly name: string
    readonly relation: string
    readonly notes?: string
  }[]
}

export interface ButlerStructuredMemoryProposal {
  readonly memoryKind: string
  readonly content: string
  readonly canonicalKey?: string
  readonly title?: string
  readonly payload?: Readonly<Record<string, string>>
}

export interface ButlerSessionSummaryEvent {
  readonly userId: string
  readonly sessionId: string
  /** Session project scope; keeps LLM-intake candidates visible under `/记忆候选`. */
  readonly projectId?: string
  readonly summary: string
  readonly profile?: ButlerProfileSnapshot
  readonly facts?: readonly ButlerMemoryFact[]
  /** Opt-in LLM intake (`BUTLER_V5_MEMORY_LLM_INTAKE`): typed proposals before legacy facts. */
  readonly structuredProposals?: readonly ButlerStructuredMemoryProposal[]
  readonly occurredAt: string
}

export interface RecalledUserMemory {
  /** 可选记忆短编号/完整 id，供模型在纠错指代旧记忆时使用。 */
  readonly id?: string
  readonly title: string
  readonly text: string
}

export interface ExistingUserMemory {
  readonly content: string
  readonly memoryKind?: string
  readonly status?: string
}

export interface ButlerMemoryPort {
  recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void>
  /** Optional: existing long-term memory digest to keep session intake from re-proposing known facts. */
  listExistingMemories?(input: {
    readonly userId: string
    readonly projectId?: string
    readonly limit?: number
  }): Promise<readonly ExistingUserMemory[]>
  /** Optional: explicit owner instruction ("记住：…") outside a session summary. */
  rememberUserMemory?(input: {
    readonly userId: string
    readonly fact: ButlerMemoryFact
  }): Promise<void>
  /** Optional: recall user-scope memory before a butler agent turn. */
  recallUserMemory?(
    query: string,
    limit?: number,
    userId?: string,
    /** P19-E4：按项目隔离召回；与 `session_search` 的项目口径一致。 */
    projectId?: string,
  ): Promise<readonly RecalledUserMemory[]>
}

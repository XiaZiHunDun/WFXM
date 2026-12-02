import {
  buildSessionSearchSnippet,
  type ButlerSessionRecord,
  type ButlerSessionSearchHit,
  type ButlerSessionSearchInput,
  type ButlerSessionStore,
} from "@butler/ports/core/butler-session.js"

const DEFAULT_SEARCH_LIMIT = 5
const MAX_SEARCH_LIMIT = 20

function matchesQuery(record: ButlerSessionRecord, query: string): boolean {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return false
  const haystack = [record.summary ?? "", ...record.messages.map((message) => message.content)]
    .join("\n")
    .toLowerCase()
  return tokens.some((token) => haystack.includes(token))
}

/** In-memory session store; the delivery shell can swap in a durable one. */
export class MemoryButlerSessionStore implements ButlerSessionStore {
  private readonly records = new Map<string, ButlerSessionRecord>()

  async load(conversationId: string): Promise<ButlerSessionRecord | null> {
    return this.records.get(conversationId) ?? null
  }

  async save(record: ButlerSessionRecord): Promise<void> {
    this.records.set(record.conversationId, record)
  }

  async delete(conversationId: string): Promise<void> {
    this.records.delete(conversationId)
  }

  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    const query = input.query.trim()
    if (query.length === 0) return []
    const limit =
      input.limit !== undefined && Number.isFinite(input.limit)
        ? Math.min(Math.max(Math.floor(input.limit), 1), MAX_SEARCH_LIMIT)
        : DEFAULT_SEARCH_LIMIT
    return [...this.records.values()]
      .filter((record) => record.userId === input.userId)
      .filter((record) => input.projectId === undefined || record.projectId === input.projectId)
      .filter(
        (record) =>
          input.conversationId === undefined || record.conversationId === input.conversationId,
      )
      .filter((record) => matchesQuery(record, query))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((record) => ({
        conversationId: record.conversationId,
        projectId: record.projectId ?? null,
        summary: record.summary ?? null,
        snippet: buildSessionSearchSnippet(record.messages, record.summary, query),
        updatedAt: record.updatedAt,
      }))
  }

  list(): readonly ButlerSessionRecord[] {
    return [...this.records.values()]
  }
}

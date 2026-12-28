import { inArray, lt } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { butlerSessions } from "./schema.js"

/** M7 — prune idle butler transcripts (A 层 TTL); does not touch durable memory. */
export async function pruneButlerSessionsUpdatedBefore(
  db: ButlerDb,
  input: { readonly cutoffMs: number; readonly limit: number },
): Promise<number> {
  const cutoff = new Date(input.cutoffMs)
  const rows = await db
    .select({ conversationId: butlerSessions.conversationId })
    .from(butlerSessions)
    .where(lt(butlerSessions.updatedAt, cutoff))
    .limit(input.limit)
  if (rows.length === 0) return 0
  const ids = rows.map((row) => row.conversationId)
  const deleted = await db
    .delete(butlerSessions)
    .where(inArray(butlerSessions.conversationId, ids))
    .returning()
  return deleted.length
}

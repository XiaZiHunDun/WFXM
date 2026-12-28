import { and, asc, eq, sql } from "drizzle-orm"
import type { MemoryDoctorStats } from "@butler/domain"
import type { ButlerDb } from "./db.js"
import { durableMemories } from "./schema.js"

export async function collectMemoryDoctorStats(
  db: ButlerDb,
  subject: string,
): Promise<MemoryDoctorStats> {
  const trimmed = subject.trim()
  const countRows = await db
    .select({
      status: durableMemories.status,
      count: sql<number>`cast(count(*) as integer)`,
    })
    .from(durableMemories)
    .where(eq(durableMemories.subject, trimmed))
    .groupBy(durableMemories.status)

  const byStatus = new Map<string, number>()
  for (const row of countRows) byStatus.set(row.status, row.count)

  const oldest = await db
    .select({ createdAt: durableMemories.createdAt })
    .from(durableMemories)
    .where(and(eq(durableMemories.subject, trimmed), eq(durableMemories.status, "candidate")))
    .orderBy(asc(durableMemories.createdAt))
    .limit(1)

  const oldestRow = oldest[0]
  const oldestCandidateAgeMs =
    oldestRow === undefined ? null : Date.now() - oldestRow.createdAt.getTime()

  return {
    subject: trimmed,
    candidatesPending: byStatus.get("candidate") ?? 0,
    confirmedActive: byStatus.get("confirmed") ?? 0,
    supersededCount: byStatus.get("superseded") ?? 0,
    consolidatedCount: byStatus.get("consolidated") ?? 0,
    rejectedCount: byStatus.get("rejected") ?? 0,
    oldestCandidateAgeMs,
  }
}

import type {
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
} from "@butler/ports/core/butler-session.js"
import type { ButlerDb } from "./db.js"
import { getSqliteNative } from "./db.js"
import { LikeOnlySessionSearchBackend } from "./like-only-session-search-backend.js"
import { PostgresFtsSessionSearchBackend } from "./postgres-fts-session-search-backend.js"
import { SqliteFtsSessionSearchBackend } from "./sqlite-fts-session-search-backend.js"

/** Phase S: pluggable session_search over `butler_sessions` (FTS vs LIKE-only parity). */
export interface SessionSearchBackend {
  readonly search: (input: ButlerSessionSearchInput) => Promise<readonly ButlerSessionSearchHit[]>
}

export type SessionSearchBackendKind = "postgres-fts" | "like-only"

export function createSessionSearchBackend(
  db: ButlerDb,
  kind: SessionSearchBackendKind = "postgres-fts",
): SessionSearchBackend {
  const sqlite = getSqliteNative(db)
  if (sqlite !== undefined) return new SqliteFtsSessionSearchBackend(sqlite)
  if (kind === "like-only") return new LikeOnlySessionSearchBackend(db)
  return new PostgresFtsSessionSearchBackend(db)
}

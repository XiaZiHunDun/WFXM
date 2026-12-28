import type Database from "better-sqlite3"
import type {
  ButlerSessionSearchHit,
  ButlerSessionSearchInput,
} from "@butler/ports/core/butler-session.js"
import type { SessionSearchBackend } from "./session-search-backend.js"
import { searchButlerSessionsSqlite } from "./sqlite/session-search-sqlite.js"

export class SqliteFtsSessionSearchBackend implements SessionSearchBackend {
  constructor(private readonly native: Database.Database) {}

  async search(input: ButlerSessionSearchInput): Promise<readonly ButlerSessionSearchHit[]> {
    return searchButlerSessionsSqlite(this.native, input)
  }
}

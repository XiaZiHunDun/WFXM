import { describe, expect, it } from "vitest"
import { openButlerDatabase } from "./db-open.js"
import {
  openButlerSessionStoreFromEnv,
  resolveButlerSessionStoreKind,
} from "./resolve-butler-session-store.js"

describe("resolveButlerSessionStoreKind", () => {
  it("defaults to drizzle", () => {
    expect(resolveButlerSessionStoreKind({})).toBe("drizzle")
  })

  it("honors BUTLER_V5_BUTLER_SESSION_STORE=sqlite for hybrid pglite", () => {
    expect(
      resolveButlerSessionStoreKind({
        BUTLER_V5_BUTLER_SESSION_STORE: "sqlite",
        BUTLER_V5_DB: "pglite",
      }),
    ).toBe("sqlite")
  })

  it("uses drizzle sessions when full database is sqlite", () => {
    expect(
      resolveButlerSessionStoreKind({
        BUTLER_V5_BUTLER_SESSION_STORE: "sqlite",
        BUTLER_V5_DB: "sqlite",
      }),
    ).toBe("drizzle")
  })
})

describe("openButlerSessionStoreFromEnv", () => {
  it("opens drizzle store on pglite db", async () => {
    const opened = await openButlerDatabase({
      BUTLER_V5_DB: "pglite",
      VITEST: "true",
      NODE_ENV: "test",
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    try {
      const session = await openButlerSessionStoreFromEnv({}, opened.value.db)
      expect(session.ok).toBe(true)
      if (!session.ok) return
      expect(session.value.kind).toBe("drizzle")
    } finally {
      await opened.value.close()
    }
  })
})

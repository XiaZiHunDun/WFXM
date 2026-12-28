import type { ButlerSessionStore } from "@butler/ports/core/butler-session.js"
import { DrizzleButlerSessionStore } from "./butler-session-store.js"
import { resolveButlerDbKind } from "./db-kind.js"
import type { ButlerDb } from "./db.js"
import { isSqliteNativeAvailable } from "./sqlite/probe-sqlite-native.js"

export type ButlerSessionStoreKind = "drizzle" | "sqlite"

/**
 * Phase S：管家会话可单独落在 SQLite FTS 文件，与 event-store（pglite/postgres）解耦。
 */
export function resolveButlerSessionStoreKind(env: NodeJS.ProcessEnv): ButlerSessionStoreKind {
  const explicit = (env["BUTLER_V5_BUTLER_SESSION_STORE"] ?? "").trim().toLowerCase()
  if (explicit === "sqlite") {
    if (resolveButlerDbKind(env) === "sqlite") {
      return "drizzle"
    }
    return "sqlite"
  }
  if (
    explicit === "drizzle" ||
    explicit === "pg" ||
    explicit === "postgres" ||
    explicit === "pglite"
  ) {
    return "drizzle"
  }
  return "drizzle"
}

export type OpenButlerSessionStoreResult =
  | {
      readonly ok: true
      readonly value: {
        readonly store: ButlerSessionStore
        readonly kind: ButlerSessionStoreKind
        readonly close?: () => void
      }
    }
  | { readonly ok: false; readonly reason: string }

export async function openButlerSessionStoreFromEnv(
  env: NodeJS.ProcessEnv,
  db: ButlerDb,
): Promise<OpenButlerSessionStoreResult> {
  const kind = resolveButlerSessionStoreKind(env)
  if (kind === "sqlite") {
    if (!isSqliteNativeAvailable()) {
      return {
        ok: false,
        reason:
          "BUTLER_V5_BUTLER_SESSION_STORE=sqlite 需要可用的 better-sqlite3 原生模块（当前探测失败）",
      }
    }
    const { openSqliteSessionStore } = await import("./sqlite/butler-session-sqlite-store.js")
    const opened = openSqliteSessionStore(env)
    if (!opened.ok) return opened
    return {
      ok: true,
      value: {
        kind: "sqlite",
        store: opened.value.store,
        close: opened.value.close,
      },
    }
  }
  return {
    ok: true,
    value: {
      kind: "drizzle",
      store: new DrizzleButlerSessionStore(db),
    },
  }
}

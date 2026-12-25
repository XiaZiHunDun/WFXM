import { existsSync, unlinkSync } from "node:fs"
import { PGlite } from "@electric-sql/pglite"
import type Database from "better-sqlite3"
import { getSqliteNative } from "../db.js"
import { resolvePgliteDataDir } from "../pglite-data-dir.js"
import { isSqliteNativeAvailable } from "./probe-sqlite-native.js"
import { openSqliteButlerDatabase } from "./open-sqlite-butler-database.js"
import {
  mergeButlerSessionRowsIntoTarget,
  readButlerSessionsSqliteFile,
  resolveHybridSessionSidecarPath,
  type ButlerSessionSqliteRow,
} from "./merge-session-sidecar.js"
import { resolveSqlitePath } from "./resolve-sqlite-path.js"

const SKIP_TABLES = new Set(["schema_migrations", "butler_sessions_fts"])

export type MigratePgliteToSqliteTableStat = {
  readonly table: string
  readonly rowsCopied: number
}

export type MigratePgliteToSqliteResult =
  | {
      readonly ok: true
      readonly dryRun: boolean
      readonly sourceDataDir: string
      readonly targetSqlitePath: string
      readonly tables: readonly MigratePgliteToSqliteTableStat[]
      readonly sessionsMerged: number
      readonly sessionSidecarPath?: string
    }
  | { readonly ok: false; readonly reason: string }

export type MigratePgliteToSqliteOptions = {
  readonly env?: NodeJS.ProcessEnv
  readonly pgliteDataDir?: string
  readonly sqlitePath?: string
  readonly sessionSqlitePath?: string
  /** 默认 true：合并混合模式 `BUTLER_V5_BUTLER_SESSION_STORE=sqlite` 侧车文件。 */
  readonly mergeSessionSidecar?: boolean
  readonly force?: boolean
  readonly dryRun?: boolean
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function serializeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value ? 1 : 0
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "object") return JSON.stringify(value)
  return value
}

async function listPublicTables(pg: PGlite): Promise<readonly string[]> {
  const result = await pg.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  )
  return result.rows
    .map((row) => row.tablename)
    .filter((name) => !SKIP_TABLES.has(name))
}

async function listPgColumns(pg: PGlite, table: string): Promise<readonly string[]> {
  const result = await pg.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  )
  return result.rows.map((row) => row.column_name)
}

function listSqliteColumns(native: Database.Database, table: string): readonly string[] {
  const rows = native.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{
    name: string
  }>
  return rows.map((row) => row.name)
}

function sqliteUserTables(native: Database.Database): readonly string[] {
  const rows = native
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all() as Array<{ name: string }>
  return rows.map((row) => row.name).filter((name) => !SKIP_TABLES.has(name))
}

function sqliteHasUserData(native: Database.Database): boolean {
  for (const table of sqliteUserTables(native)) {
    const row = native.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(table)}`).get() as {
      c: number
    }
    if ((row.c ?? 0) > 0) return true
  }
  return false
}

function clearSqliteUserData(native: Database.Database): void {
  native.pragma("foreign_keys = OFF")
  try {
    native.prepare(`DELETE FROM butler_sessions_fts`).run()
  } catch {
    // FTS 可能尚未创建。
  }
  for (const table of [...sqliteUserTables(native)].reverse()) {
    native.prepare(`DELETE FROM ${quoteIdent(table)}`).run()
  }
  native.pragma("foreign_keys = ON")
}

function targetEnvFor(
  env: NodeJS.ProcessEnv,
  sqlitePath: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    BUTLER_V5_DB: "sqlite",
    NODE_ENV: "development",
    VITEST: "",
    BUTLER_V5_SQLITE_PATH: sqlitePath,
  }
}

function resolveMigrationPaths(
  env: NodeJS.ProcessEnv,
  options: MigratePgliteToSqliteOptions,
): { readonly sourceDataDir: string; readonly targetSqlitePath: string } | { readonly error: string } {
  const sourceEnv: NodeJS.ProcessEnv = { ...env, NODE_ENV: "development", VITEST: "" }
  const sourceDataDir = (options.pgliteDataDir ?? "").trim() || resolvePgliteDataDir(sourceEnv)
  if (!sourceDataDir) {
    return { error: "PGlite 源目录未配置（设置 BUTLER_V5_PGLITE_DATA_DIR 或 --pglite-dir）" }
  }
  const targetEnv = targetEnvFor(
    env,
    (options.sqlitePath ?? "").trim() || resolveSqlitePath({ ...env, NODE_ENV: "development", VITEST: "" }),
  )
  const targetSqlitePath = resolveSqlitePath(targetEnv)
  if (targetSqlitePath === ":memory:") {
    return { error: "请用 --sqlite-path 指定落盘 SQLite 文件（勿使用 :memory:）" }
  }
  return { sourceDataDir, targetSqlitePath }
}

async function copyTableAsync(
  native: Database.Database,
  pg: PGlite,
  table: string,
  pgCols: readonly string[],
): Promise<number> {
  const colList = pgCols.map(quoteIdent).join(", ")
  const placeholders = pgCols.map(() => "?").join(", ")
  const stmt = native.prepare(
    `INSERT INTO ${quoteIdent(table)} (${colList}) VALUES (${placeholders})`,
  )
  const insertMany = native.transaction((rows: unknown[][]) => {
    for (const row of rows) stmt.run(...row)
  })

  const result = await pg.query<Record<string, unknown>>(
    `SELECT ${colList} FROM ${quoteIdent(table)}`,
  )
  const batch = result.rows.map((row) => pgCols.map((col) => serializeCell(row[col])))
  if (batch.length > 0) insertMany(batch)
  return batch.length
}

function sessionRowsToMerge(
  env: NodeJS.ProcessEnv,
  options: MigratePgliteToSqliteOptions,
  targetSqlitePath: string,
  bufferedSamePath: readonly ButlerSessionSqliteRow[],
): { readonly path: string | null; readonly rows: readonly ButlerSessionSqliteRow[] } {
  if (options.mergeSessionSidecar === false) return { path: null, rows: [] }
  const sidecarPath = resolveHybridSessionSidecarPath(env, options.sessionSqlitePath)
  if (!sidecarPath) return { path: null, rows: [] }
  if (sidecarPath === targetSqlitePath) {
    return { path: sidecarPath, rows: bufferedSamePath }
  }
  if (!existsSync(sidecarPath)) return { path: sidecarPath, rows: [] }
  return { path: sidecarPath, rows: readButlerSessionsSqliteFile(sidecarPath) }
}

/**
 * Copy all public PGlite tables into an embedded SQLite file (Phase S).
 * Optionally merges hybrid session sidecar `butler_sessions` (newer `updated_at` wins).
 */
export async function migratePgliteToSqlite(
  options: MigratePgliteToSqliteOptions = {},
): Promise<MigratePgliteToSqliteResult> {
  const env = options.env ?? process.env
  const dryRun = options.dryRun === true
  if (!dryRun && !isSqliteNativeAvailable()) {
    return {
      ok: false,
      reason: "better-sqlite3 不可用；请 pnpm rebuild better-sqlite3 后重试",
    }
  }

  const paths = resolveMigrationPaths(env, options)
  if ("error" in paths) return { ok: false, reason: paths.error }

  const pg = new PGlite(paths.sourceDataDir)
  const stats: MigratePgliteToSqliteTableStat[] = []
  const sidecarPath = resolveHybridSessionSidecarPath(env, options.sessionSqlitePath)
  const sidecarSameAsTarget = sidecarPath === paths.targetSqlitePath
  const bufferedSidecar =
    sidecarPath && sidecarSameAsTarget && existsSync(sidecarPath)
      ? readButlerSessionsSqliteFile(sidecarPath)
      : []

  try {
    if (dryRun) {
      for (const table of await listPublicTables(pg)) {
        const count = await pg.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM ${quoteIdent(table)}`,
        )
        stats.push({ table, rowsCopied: Number(count.rows[0]?.c ?? 0) })
      }
      const mergePreview = sessionRowsToMerge(env, options, paths.targetSqlitePath, bufferedSidecar)
      if (mergePreview.path && mergePreview.rows.length > 0) {
        stats.push({ table: "butler_sessions(sidecar)", rowsCopied: mergePreview.rows.length })
      }
      return {
        ok: true,
        dryRun: true,
        sourceDataDir: paths.sourceDataDir,
        targetSqlitePath: paths.targetSqlitePath,
        tables: stats,
        sessionsMerged: mergePreview.rows.length,
        ...(mergePreview.path ? { sessionSidecarPath: mergePreview.path } : {}),
      }
    }

    const tEnv = targetEnvFor(env, paths.targetSqlitePath)
    if (existsSync(paths.targetSqlitePath)) {
      const probe = openSqliteButlerDatabase(tEnv)
      if (!probe.ok) return { ok: false, reason: probe.reason }
      const probeNative = getSqliteNative(probe.value.db)
      const hasData = probeNative ? sqliteHasUserData(probeNative) : false
      await probe.value.close()
      if (hasData && options.force !== true) {
        return {
          ok: false,
          reason: `目标 SQLite 已有数据：${paths.targetSqlitePath}；加 --force 清空后迁移`,
        }
      }
      unlinkSync(paths.targetSqlitePath)
    }

    const opened = openSqliteButlerDatabase(tEnv)
    if (!opened.ok) return { ok: false, reason: opened.reason }
    const native = getSqliteNative(opened.value.db)
    if (native === undefined) {
      await opened.value.close()
      return { ok: false, reason: "SQLite native handle missing after open" }
    }

    if (options.force === true) clearSqliteUserData(native)

    native.pragma("foreign_keys = OFF")
    for (const table of await listPublicTables(pg)) {
      const targetCols = new Set(listSqliteColumns(native, table))
      if (targetCols.size === 0) continue
      const pgCols = (await listPgColumns(pg, table)).filter((c) => targetCols.has(c))
      if (pgCols.length === 0) continue
      const rowsCopied = await copyTableAsync(native, pg, table, pgCols)
      stats.push({ table, rowsCopied })
    }
    native.pragma("foreign_keys = ON")
    const mergePlan = sessionRowsToMerge(env, options, paths.targetSqlitePath, bufferedSidecar)
    const sessionsMerged =
      mergePlan.rows.length > 0
        ? mergeButlerSessionRowsIntoTarget(native, mergePlan.rows)
        : 0
    await opened.value.close()

    return {
      ok: true,
      dryRun: false,
      sourceDataDir: paths.sourceDataDir,
      targetSqlitePath: paths.targetSqlitePath,
      tables: stats,
      sessionsMerged,
      ...(mergePlan.path ? { sessionSidecarPath: mergePlan.path } : {}),
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `migrate failed: ${reason}` }
  } finally {
    await pg.close()
  }
}
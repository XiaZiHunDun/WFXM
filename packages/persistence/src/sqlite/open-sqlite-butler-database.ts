import { AsyncLocalStorage } from "node:async_hooks"
import type Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { getTableColumns } from "drizzle-orm"
import type { ButlerDb } from "../db.js"
import { attachSqliteNative } from "../db.js"
import type { OpenButlerResult, OpenedButlerDb } from "../db-open.js" // type-only
import * as schema from "../schema.js"
import { applySqliteEmbeddedMigrations } from "./apply-sqlite-embedded-migrations.js"
import { loadBetterSqlite3 } from "./load-better-sqlite3.js"
import { resolveSqlitePath } from "./resolve-sqlite-path.js"

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type TransactionCallback = (tx: ButlerDb) => unknown

type NativeStatement = ReturnType<Database.Database["prepare"]>

const DRIZZLE_TABLE_SYMBOL = Symbol.for("drizzle:IsDrizzleTable")

let booleanReadCoercionInstalled = false

/**
 * pg-core 的 boolean 列没有 mapFromDriverValue；SQLite 返回 0/1，读路径需转回 boolean。
 * 该转换对 PGlite（原生 boolean）等价（Boolean(true/false) 不变），故在列实例上一次性安装。
 */
function installBooleanReadCoercion(): void {
  if (booleanReadCoercionInstalled) return
  booleanReadCoercionInstalled = true
  for (const value of Object.values(schema)) {
    if (typeof value !== "object" || value === null) continue
    if (!(DRIZZLE_TABLE_SYMBOL in value)) continue
    const columns = getTableColumns(value as never) as Record<string, unknown>
    for (const column of Object.values(columns)) {
      const target = column as {
        columnType?: string
        mapFromDriverValue?: (value: unknown) => unknown
      }
      if (target.columnType !== "PgBoolean") continue
      target.mapFromDriverValue = (v: unknown) => (v === null || v === undefined ? v : Boolean(v))
    }
  }
}

/**
 * better-sqlite3 只接受 number/string/bigint/buffer/null；pg-core boolean 列写入时
 * 仍传 JS boolean，需要在绑定参数前转成 0/1。
 */
function installBooleanWriteCoercion(native: Database.Database): void {
  const originalPrepare = native.prepare.bind(native)
  const coerceParams = (params: readonly unknown[]): unknown[] =>
    params.map((p) => (typeof p === "boolean" ? (p ? 1 : 0) : p))

  const wrapStatement = (stmt: NativeStatement): NativeStatement =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== "function") return value
        if (prop === "run" || prop === "get" || prop === "all" || prop === "iterate") {
          return (...params: unknown[]) =>
            (value as (...args: unknown[]) => unknown).apply(target, coerceParams(params))
        }
        if (prop === "raw") {
          return (...args: unknown[]) => {
            const result = (value as (...a: unknown[]) => NativeStatement).apply(target, args)
            return result === target ? receiver : wrapStatement(result)
          }
        }
        if (prop === "bind") {
          return (...params: unknown[]) =>
            wrapStatement(
              (value as (...a: unknown[]) => NativeStatement).apply(target, coerceParams(params)),
            )
        }
        return (value as (...args: unknown[]) => unknown).bind(target)
      },
    })

  ;(native as unknown as { prepare: (sql: string) => NativeStatement }).prepare = (sql) =>
    wrapStatement(originalPrepare(sql))
}

/**
 * Drizzle 的 better-sqlite3 `transaction()` 要求同步回调（better-sqlite3 原生事务
 * 不允许 async 回调），而 Butler 生产调用点统一为 `db.transaction(async (tx) => ...)`。
 * 这里用 BEGIN/COMMIT/ROLLBACK（嵌套走 SAVEPOINT）+ 串行队列补齐异步事务语义。
 */
function installAsyncTransactionCompat(db: ButlerDb, native: Database.Database): void {
  const inTx = new AsyncLocalStorage<boolean>()
  let queue: Promise<void> = Promise.resolve()
  let savepointDepth = 0

  const run = async (cb: TransactionCallback): Promise<unknown> => {
    if (inTx.getStore() === true) {
      savepointDepth += 1
      const name = `butler_sp_${savepointDepth}`
      native.exec(`SAVEPOINT ${name}`)
      try {
        const result = await cb(db)
        native.exec(`RELEASE SAVEPOINT ${name}`)
        return result
      } catch (err) {
        native.exec(`ROLLBACK TO SAVEPOINT ${name}`)
        native.exec(`RELEASE SAVEPOINT ${name}`)
        throw err
      } finally {
        savepointDepth -= 1
      }
    }
    const result = queue.then(async () => {
      native.exec("BEGIN IMMEDIATE")
      try {
        const out = await inTx.run(true, async () => await cb(db))
        native.exec("COMMIT")
        return out
      } catch (err) {
        try {
          native.exec("ROLLBACK")
        } catch {
          // 回滚失败时保留原始错误
        }
        throw err
      }
    })
    queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  ;(db as unknown as { transaction: (cb: TransactionCallback) => Promise<unknown> }).transaction =
    run
}

/**
 * PGlite drizzle 实例提供 `db.execute(sql)` 返回 `{ rows }`；SQLite drizzle 只有
 * `all/get/values/run`，补齐 `execute` 以兼容 /health、/diagnostics 与检索兜底路径。
 */
function installExecuteCompat(db: ButlerDb, native: Database.Database): void {
  const queryAll = (db as unknown as { all: (query: unknown) => unknown[] }).all.bind(db)
  ;(db as unknown as { execute: (query: unknown) => Promise<{ rows: unknown[] }> }).execute =
    async (query) => ({
      rows: typeof query === "string" ? native.prepare(query).all() : queryAll(query),
    })
}

export function openSqliteButlerDatabase(env: NodeJS.ProcessEnv): OpenButlerResult {
  try {
    const path = resolveSqlitePath(env)
    const BetterSqlite3 = loadBetterSqlite3()
    const native = new BetterSqlite3(path)
    native.pragma("journal_mode = WAL")
    applySqliteEmbeddedMigrations(native)
    installBooleanWriteCoercion(native)
    installBooleanReadCoercion()
    const db = drizzle(native) as unknown as ButlerDb
    attachSqliteNative(db, native)
    installAsyncTransactionCompat(db, native)
    installExecuteCompat(db, native)
    const opened: OpenedButlerDb = {
      kind: "sqlite",
      db,
      close: async () => {
        native.close()
      },
    }
    return { ok: true, value: opened }
  } catch (err) {
    return { ok: false, reason: `sqlite open failed: ${errorReason(err)}` }
  }
}

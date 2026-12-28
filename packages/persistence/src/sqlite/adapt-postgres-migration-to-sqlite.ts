import type { MigrationFileName } from "../migrations/run-migrations.js"

/** PG-only migrations skipped on fresh SQLite embedded databases. */
export const SQLITE_EMBEDDED_SKIP_MIGRATIONS: ReadonlySet<MigrationFileName> = new Set([
  "0008_conversation_id_text.sql",
  "0019_session_search.sql",
])

/**
 * Best-effort PG migration → SQLite DDL/DML (Phase S embedded full db).
 */
export function adaptPostgresMigrationSqlToSqlite(
  migrationFileName: MigrationFileName,
  sql: string,
): string | null {
  if (SQLITE_EMBEDDED_SKIP_MIGRATIONS.has(migrationFileName)) return null
  let out = sql
  out = out.replace(/\bdouble precision\b/gi, "REAL")
  out = out.replace(/\btimestamptz\b/gi, "TEXT")
  out = out.replace(/\buuid\b/gi, "TEXT")
  out = out.replace(/\bjsonb\b/gi, "TEXT")
  out = out.replace(/\bboolean\b/gi, "INTEGER")
  out = out.replace(/DEFAULT\s+'\{\}'::jsonb/gi, "DEFAULT '{}'")
  out = out.replace(/NOT NULL DEFAULT '\{\}'::jsonb/gi, "NOT NULL DEFAULT '{}'")
  out = out.replace(/::jsonb/gi, "")
  out = out.replace(/::text/gi, "")
  out = out.replace(/\bDESC NULLS LAST\b/gi, "DESC")
  // PG JSON operators → SQLite json functions (only the legacy backfill in 0011 uses them).
  out = out.replace(/jsonb_typeof\(\s*(\w+)->'([^']+)'\s*\)/gi, "json_type($1, '$.$2')")
  out = out.replace(
    /jsonb_array_length\(\s*(\w+)->'([^']+)'\s*\)/gi,
    "json_array_length($1, '$.$2')",
  )
  out = out.replace(/(\w+)->'([^']+)'->>(\d+)/gi, "json_extract($1, '$.$2[$3]')")
  return adaptAlterTableStatements(out)
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? ""
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i)
      const end = nl === -1 ? sql.length : nl
      current += sql.slice(i, end)
      i = end - 1
      continue
    }
    current += ch
    if (ch === ";") {
      statements.push(current)
      current = ""
    }
  }
  if (current.trim() !== "") statements.push(current)
  return statements
}

function stripSqlComments(sql: string): string {
  let out = ""
  let quote: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? ""
    if (quote !== null) {
      out += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      continue
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i)
      if (nl === -1) break
      i = nl - 1
      continue
    }
    out += ch
  }
  return out
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = []
  let current = ""
  let depth = 0
  let quote: string | null = null
  for (const ch of body) {
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === "(") depth += 1
    if (ch === ")") depth -= 1
    if (ch === "," && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

/**
 * SQLite 差异：
 * - 不支持 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`，且一次只能 ADD 一列；
 * - 不支持 `ALTER TABLE ... ALTER COLUMN ... SET NOT NULL`（重建表代价过高，best-effort 跳过）。
 * 嵌入式库由 schema_migrations 保证每个迁移只执行一次，故去除幂等修饰是安全的。
 */
function adaptAlterTableStatements(sql: string): string {
  const statements = splitSqlStatements(sql)
  const out: string[] = []
  for (const statement of statements) {
    const body = stripSqlComments(statement).trim()
    if (body === "") {
      out.push(statement)
      continue
    }
    const alterMatch = /^ALTER\s+TABLE\s+(\w+)\s+([\s\S]*?);?$/i.exec(body)
    if (alterMatch === null) {
      out.push(statement)
      continue
    }
    const table = alterMatch[1] ?? ""
    const rest = alterMatch[2] ?? ""
    if (/\bALTER\s+COLUMN\s+\w+\s+(?:SET|DROP)\s+NOT\s+NULL\b/i.test(rest)) continue
    if (!/\bADD\s+COLUMN\b/i.test(rest)) {
      out.push(statement)
      continue
    }
    for (const rawClause of splitTopLevelCommas(rest)) {
      const clause = rawClause
        .trim()
        .replace(/^ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\b/i, "ADD COLUMN")
        .replace(/^ADD\s+COLUMN\b/i, "ADD COLUMN")
      if (clause === "") continue
      out.push(`ALTER TABLE ${table} ${clause};`)
    }
  }
  return out.join("\n")
}

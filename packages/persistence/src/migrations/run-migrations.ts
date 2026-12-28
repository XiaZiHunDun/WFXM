import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const MIGRATION_FILES = [
  "0001_initial.sql",
  "0002_target_runtime.sql",
  "0003_scoped_grant_fields.sql",
  "0004_durable_memory.sql",
  "0005_documents.sql",
  "0006_task_procedure.sql",
  "0007_conversation_project_id.sql",
  "0008_conversation_id_text.sql",
  "0009_sandbox_network_allowlist.sql",
  "0010_project_knowledge.sql",
  "0011_scoped_grant_capability_column.sql",
  "0012_add_auto_promote_columns.sql",
  "0013_audit_correlation_id.sql",
  "0014_audit_actor_column.sql",
  "0015_task_sessions.sql",
  "0016_butler_sessions.sql",
  "0017_reminders.sql",
  "0018_trace_events.sql",
  "0019_session_search.sql",
  "0020_attachments.sql",
  "0021_capabilities.sql",
  "0022_capability_versions.sql",
  "0023_artifacts.sql",
  "0024_incidents.sql",
  "0025_support_tickets.sql",
  "0026_inbound_receipts.sql",
  "0027_todos.sql",
  "0028_calendar_events.sql",
  "0029_reminder_day_of_month.sql",
  "0030_ledger.sql",
  "0031_reminder_yearly.sql",
  "0032_birthday_inventory.sql",
  "0033_health.sql",
  "0034_reminder_interval.sql",
  "0035_budget_alert.sql",
  "0036_reminder_busy_delay.sql",
  "0037_durable_memory_structured.sql",
  "0038_durable_memory_supersedes.sql",
  "0039_durable_memory_consolidated.sql",
] as const

export type MigrationFileName = (typeof MIGRATION_FILES)[number]

/** Ordered migration filenames applied by openButlerDatabase / makeTestDb. */
export function listMigrationFiles(): readonly MigrationFileName[] {
  return MIGRATION_FILES
}

export function readMigrationSql(name: MigrationFileName): string {
  // 源码运行：SQL 与本文件同目录；打包运行：构建脚本把 SQL 复制到 dist/migrations。
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [join(here, name), join(here, "migrations", name)]
  for (const path of candidates) {
    if (existsSync(path)) return readFileSync(path, "utf8")
  }
  throw new Error(`migration file not found: ${name} (looked in ${candidates.join(", ")})`)
}

/** Ordered SQL migrations applied to fresh and existing databases. */
export function migrationSql(): string {
  return MIGRATION_FILES.map(readMigrationSql).join("\n")
}

export async function applyMigrations(exec: (sql: string) => Promise<unknown>): Promise<void> {
  for (const name of MIGRATION_FILES) {
    await exec(readMigrationSql(name))
  }
}

import { describe, expect, it } from "vitest"
import { listMigrationFiles, migrationSql } from "./run-migrations.js"

describe("migrations registry", () => {
  it("includes P4 knowledge/task migrations in order", () => {
    const files = listMigrationFiles()
    expect(files.indexOf("0004_durable_memory.sql")).toBeLessThan(
      files.indexOf("0005_documents.sql"),
    )
    expect(files.indexOf("0005_documents.sql")).toBeLessThan(
      files.indexOf("0006_task_procedure.sql"),
    )
    const sql = migrationSql()
    expect(sql).toContain("durable_memories")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS documents")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS procedures")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS tasks")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS project_knowledge_items")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS task_sessions")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS butler_sessions")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS reminders")
  })

  it("includes D2.2 scoped_grants capability column migration", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0011_scoped_grant_capability_column.sql")
    const sql = migrationSql()
    expect(sql).toContain("ALTER TABLE scoped_grants")
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS capability")
    expect(sql).toContain("scoped_grants_capability_idx")
  })

  it("includes Phase 5 P0 trace_events migration with indexes", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0018_trace_events.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS trace_events")
    expect(sql).toContain("trace_events_created_idx")
    expect(sql).toContain("trace_events_run_idx")
    expect(sql).toContain("trace_events_conversation_idx")
    expect(sql).toContain("trace_events_turn_idx")
    expect(sql).toContain("trace_events_kind_idx")
  })

  it("includes P14-B session search migration with a GIN index", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0019_session_search.sql")
    const sql = migrationSql()
    expect(sql).toContain("search_vector tsvector")
    expect(sql).toContain("butler_sessions_search_idx")
    expect(sql).toContain("butler_sessions_user_updated_idx")
  })

  it("includes the Phase 14 attachments migration", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0020_attachments.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS attachments")
    expect(sql).toContain("attachments_subject_created_idx")
  })

  it("includes the Phase 15 capability tables", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0021_capabilities.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS capability_installs")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS capability_requests")
    expect(sql).toContain("capability_installs_scope_uniq")
  })

  it("includes Phase 20 local conditional trigger migrations", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0034_reminder_interval.sql")
    expect(files).toContain("0035_budget_alert.sql")
    expect(files).toContain("0036_reminder_busy_delay.sql")
    const sql = migrationSql()
    expect(sql).toContain("ALTER TABLE reminders ADD COLUMN IF NOT EXISTS interval_minutes")
    expect(sql).toContain("ALTER TABLE ledger_budgets ADD COLUMN IF NOT EXISTS alert_on_overspend")
    expect(sql).toContain("ALTER TABLE reminders ADD COLUMN IF NOT EXISTS delay_if_busy_minutes")
  })

  it("includes Phase 20 local health migration with indexes", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0033_health.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS health_entries")
    expect(sql).toContain("health_entries_subject_occurred_idx")
    expect(sql).toContain("health_entries_subject_kind_occurred_idx")
  })

  it("includes the Phase 17 artifacts migration with indexes", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0023_artifacts.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS artifacts")
    expect(sql).toContain("artifacts_source_created_idx")
    expect(sql).toContain("artifacts_subject_created_idx")
    expect(sql).toContain("artifacts_expires_idx")
  })

  it("includes the Phase 1 incidents migration with dedupe indexes", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0024_incidents.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS incidents")
    expect(sql).toContain("incidents_subject_created_idx")
    expect(sql).toContain("incidents_conversation_created_idx")
    expect(sql).toContain("incidents_turn_idx")
    expect(sql).toContain("incidents_status_created_idx")
    expect(sql).toContain("incidents_turn_dedupe")
    expect(sql).toContain("incidents_message_dedupe")
  })

  it("includes the Phase 2 support_tickets migration", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0025_support_tickets.sql")
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS support_tickets")
    expect(sql).toContain("support_tickets_incident_idx")
    expect(sql).toContain("support_tickets_subject_created_idx")
    expect(sql).toContain("support_tickets_status_created_idx")
  })

  it("includes durable inbound receipts after 0025", () => {
    const files = listMigrationFiles()
    expect(files.indexOf("0025_support_tickets.sql")).toBeLessThan(
      files.indexOf("0026_inbound_receipts.sql"),
    )
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS inbound_receipts")
    expect(sql).toContain("PRIMARY KEY (channel, message_id)")
    expect(sql).toContain("inbound_receipts_status_lease_idx")
    expect(sql).toContain("response_json")
  })

  it("includes the Phase 20 P1 reminder day-of-month migration", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0029_reminder_day_of_month.sql")
    expect(files.indexOf("0027_todos.sql")).toBeLessThan(
      files.indexOf("0029_reminder_day_of_month.sql"),
    )
    const sql = migrationSql()
    expect(sql).toContain("ALTER TABLE reminders")
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS day_of_month")
  })

  it("includes the Phase 20 P1 ledger migration", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0030_ledger.sql")
    expect(files.indexOf("0029_reminder_day_of_month.sql")).toBeLessThan(
      files.indexOf("0030_ledger.sql"),
    )
    const sql = migrationSql()
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS ledger_entries")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS ledger_budgets")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS ledger_subscriptions")
    expect(sql).toContain("ledger_entries_subject_occurred_idx")
    expect(sql).toContain("ledger_subscriptions_subject_status_idx")
  })

  it("includes the Phase 20 reminder yearly and birthday/inventory migrations", () => {
    const files = listMigrationFiles()
    expect(files).toContain("0031_reminder_yearly.sql")
    expect(files).toContain("0032_birthday_inventory.sql")
    expect(files.indexOf("0030_ledger.sql")).toBeLessThan(files.indexOf("0031_reminder_yearly.sql"))
    expect(files.indexOf("0031_reminder_yearly.sql")).toBeLessThan(
      files.indexOf("0032_birthday_inventory.sql"),
    )
    const sql = migrationSql()
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS month_of_year")
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS advance_days")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS birthdays")
    expect(sql).toContain("birthdays_subject_birthday_idx")
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS inventory_items")
    expect(sql).toContain("inventory_items_subject_expires_idx")
  })
})

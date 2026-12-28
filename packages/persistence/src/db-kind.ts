export type ButlerDbKind = "pglite" | "postgres" | "sqlite"

/**
 * Choose the event-store backend.
 *
 * - `BUTLER_V5_DB=pglite|postgres|sqlite` wins when set（`sqlite` 驱动与迁移在 Phase S 续包）
 * - otherwise production (`NODE_ENV=production`) with a non-empty
 *   `DATABASE_URL` uses postgres (durable; long sessions / multi-project)
 * - everything else (tests, local dev without flags) stays pglite
 */
export function resolveButlerDbKind(env: NodeJS.ProcessEnv): ButlerDbKind {
  const explicit = (env["BUTLER_V5_DB"] ?? "").trim().toLowerCase()
  if (explicit === "pglite" || explicit === "memory") return "pglite"
  if (explicit === "postgres" || explicit === "pg") return "postgres"
  if (explicit === "sqlite") return "sqlite"
  const url = (env["DATABASE_URL"] ?? "").trim()
  if (url && (env["NODE_ENV"] ?? "").trim() === "production") return "postgres"
  return "pglite"
}

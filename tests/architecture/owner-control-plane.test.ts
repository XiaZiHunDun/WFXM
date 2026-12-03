import { describe, expect, it } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

const OWNER_ENTRY = join(__dirname, "../../apps/api/src/http/owner-routes.ts")
const OWNER_DIR = join(__dirname, "../../apps/api/src/http/owner-routes")
const CLI_ENTRY = join(__dirname, "../../cli/src/index.ts")

function readProductionOwnerRoutes(): string {
  const parts = [readFileSync(OWNER_ENTRY, "utf8")]
  for (const name of readdirSync(OWNER_DIR).sort()) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
    parts.push(readFileSync(join(OWNER_DIR, name), "utf8"))
  }
  return parts.join("\n")
}

/**
 * P13-E 控制面守卫：
 * E1 鉴权中间件、E2 限流、E3 统一分页、E4/E5 不直连数据库、
 * E6 变更留审计、E8 CLI 复用 HTTP/端口路径。
 */
describe("owner control plane boundaries (P13-E)", () => {
  const source = readProductionOwnerRoutes()
  const cliSource = readFileSync(CLI_ENTRY, "utf8")

  it("E1: every /v1/owner/* request passes one shared auth middleware first", () => {
    expect(source).toContain('app.use("/v1/owner/*"')
    // 鉴权中间件必须注册在限流之前：未授权请求不消耗限流额度。
    const authIndex = source.indexOf("if (!ownerAuthorized(c)) return unauthorizedForOwner(c)")
    const rateIndex = source.indexOf("if (!tryAcquireOwnerSlot(")
    expect(authIndex).toBeGreaterThan(-1)
    expect(rateIndex).toBeGreaterThan(authIndex)
  })

  it("E2: owner rate limiter is wired and returns Retry-After on 429", () => {
    expect(source).toContain("tryAcquireOwnerSlot")
    expect(source).toContain("ownerRateLimitRetryAfterSeconds")
    expect(source).toContain('"Retry-After"')
    // 限流键来自 owner 身份，而不是全局常量。
    expect(source).toContain('c.req.header("x-owner-id")')
  })

  it("E3: list routes share the paginated limit/offset parser", () => {
    for (const file of [
      "conversations-schedule",
      "approvals-runs",
      "documents",
      "project-knowledge",
      "reminders",
      "traces-procedures-tasks",
      "audit-fatigue",
    ]) {
      const text = readFileSync(join(OWNER_DIR, `${file}.ts`), "utf8")
      expect(text, file).toContain("parseOwnerPage")
    }
  })

  it("E4/E5: owner routes never import drizzle/schema or touch a DB handle directly", () => {
    expect(source).not.toMatch(/from "drizzle-orm"/)
    expect(source).not.toMatch(/@butler\/persistence\/schema/)
    expect(source).not.toMatch(/\bdb\.(insert|update|delete|execute)\(/)
    expect(source).not.toMatch(/createRuntimeStore\(/)
    expect(source).not.toMatch(/new PGlite/)
  })

  it("E6: every control-plane mutation action emits an audit event", () => {
    for (const action of [
      "task.created",
      "task.done",
      "task.advance",
      "memory.created",
      "memory.created_from_document",
      "memory.confirmed",
      "memory.rejected",
      "memory.deleted",
      "memory.rollback",
      "document.created",
      "document.deleted",
      "project_knowledge.created",
      "project_knowledge.created_from_document",
      "project_knowledge.synced",
      "project_knowledge.deleted",
      "procedure.created",
      "mcp.grants_revoked",
      "owner.replay",
      "trace.cleared",
    ]) {
      expect(source, action).toContain(`action: "${action}"`)
    }
  })

  it("E8: CLI owner commands reuse HTTP endpoints and never construct a DB", () => {
    expect(cliSource).not.toMatch(/drizzle-orm|createRuntimeStore|makeTestDb|PGlite/)
    expect(cliSource).toContain("/v1/owner/")
    // 本地 run 复用 API 组合根 + cli-run 的管家轮次入口。
    expect(cliSource).toContain("runCliGoal")
  })
})

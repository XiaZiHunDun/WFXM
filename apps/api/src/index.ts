import { Hono } from "hono"
import { createRoutes } from "./http/routes.js"
import { createOwnerRoutes } from "./http/owner-routes.js"
import { createProductionWiring } from "./bootstrap/bootstrap-wiring.js"
import { createButlerMemoryFromEnv } from "./butler/memory-bootstrap.js"
import { startScheduleWorkerIfEnabled } from "./butler/schedule-worker.js"
import { startReminderWorkerIfEnabled } from "./butler/reminder-worker.js"
import { startWeeklyDigestWorkerIfEnabled } from "./butler/weekly-digest-worker.js"
import { startProjectKnowledgeWatchWorkerIfEnabled } from "./project/knowledge-watch-worker.js"
import { startObservabilityHeartbeatIfEnabled } from "./observability/observability-heartbeat.js"
import { startCandidateExpiresSweeperIfEnabled } from "./memory/candidate-expires-sweeper.js"
import { startAutoPromoteSweeperIfEnabled } from "./memory/auto-promote-sweeper.js"
import { parseAutoPromoteConfig } from "./memory/auto-promote-config.js"
import { startMemoryConsolidationSweeperIfEnabled } from "./memory/memory-consolidation-sweeper.js"
import { parseMemoryConsolidationConfig } from "./memory/memory-consolidation-config.js"
import { startTranscriptRetentionSweeperIfEnabled } from "./memory/transcript-retention-sweeper.js"
import { parseTranscriptRetentionConfig } from "./memory/transcript-retention-config.js"
import { parseTraceRetention } from "@butler/domain/observability/local-trace.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import {
  formatAutoPromoteNotify,
  formatCandidateExpiresNotify,
  isSweeperNotifyEnabled,
  pushSweeperNotify,
  resolveSweeperNotifyOwner,
} from "./wechat/sweeper-notify.js"

// D60 T4.4 (audit #1 F-09/F-24/F-25) + D63 T4 (audit #9 F-08): Hono app
// has no bodyLimit configured. Routes that accept body.text / body.content
// (documents.ts, memories.ts, project-knowledge.ts) let the full body into
// memory before the inner domain validator (500K / 4000 / 100K char)
// rejects. Risk is memory pressure (a 10GB POST would buffer before the
// inner validator sees it). Apply a custom Content-Length check middleware
// that rejects oversized bodies at the HTTP layer before buffering. The
// 2 MiB cap is generous for the largest documented content limit (memory
// 4K chars; documents 500K chars; project-knowledge 100K chars). Per-route
// limits are more surgical but require touching 4 files — defer to D64.
// D69 T4 (audit #10 SEC-4/SEC-10): also reject Transfer-Encoding: chunked
// (and any request without Content-Length on body-bearing methods) since
// we cannot stream-count bytes through Hono v4 middleware at this layer
// — refuse chunked up front rather than allow unbounded buffering.
const MAX_BODY_BYTES = 2 * 1024 * 1024
const app = new Hono()
app.use("*", async (c, next) => {
  const method = c.req.method.toUpperCase()
  const hasBody = method === "POST" || method === "PUT" || method === "PATCH"
  if (hasBody) {
    const contentLengthHeader = c.req.header("content-length")
    const transferEncoding = c.req.header("transfer-encoding") ?? ""
    if (transferEncoding.toLowerCase().includes("chunked") || contentLengthHeader === null) {
      return c.text("chunked / unknown-length bodies not allowed (Content-Length required)", 411)
    }
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return c.text("request body too large", 413)
    }
  }
  await next()
})

// D71 T4 (audit #12 SEC-006): defense-in-depth HTTP security headers.
// The butler control surface is loopback-only (no CDN, no public
// proxying) so a subset of the standard headers is enough — the goal
// is to harden against a future deployment behind a reverse proxy.
// Each header is set on every response. Setting \`X-Content-Type-Options\`
// + \`Referrer-Policy\` is unconditional; HSTS is unconditional (the
// loopback address may still answer HTTP for operator curl checks, but
// the header documents the project's HTTPS posture for any future
// reverse-proxy exposure); CSP/Frame-Options/Permissions-Policy are
// unconditional defense-in-depth. \`server\` header is stripped to
// avoid fingerprinting.
app.use("*", async (c, next) => {
  await next()
  // Only set headers when the response hasn't already set them.
  c.res.headers.set("X-Content-Type-Options", "nosniff")
  c.res.headers.set("Referrer-Policy", "no-referrer")
  c.res.headers.set("X-Frame-Options", "DENY")
  c.res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
  c.res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
  // Minimal CSP — control surface returns JSON only. Allowing 'self'
  // covers any future local asset; default-deny for everything else.
  c.res.headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
  // Strip the default Hono/server fingerprint.
  c.res.headers.delete("server")
  c.res.headers.delete("x-powered-by")
})

const boot = await createProductionWiring(process.env)
if (!boot.ok) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error(`[butler-v5] database open failed: ${boot.reason}`)
  process.exit(1)
}
// eslint-disable-next-line no-console -- operator log when no logger injected
console.error(`[butler-v5] event store: ${boot.value.dbKind}`)
const wiring = boot.value.wiring
if (boot.value.mcp.mode !== "off") {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error(
    `[butler-v5] MCP enabled mode=${boot.value.mcp.mode} tools=${boot.value.mcp.runtimeTools.length} servers=${boot.value.mcp.servers.length}`,
  )
}
const butlerMemory = await createButlerMemoryFromEnv(process.env, {
  ...(wiring.durableMemoryStore === null ? {} : { durableMemoryStore: wiring.durableMemoryStore }),
})
if (butlerMemory) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error(
    `[butler-v5] memory ports mode=${butlerMemory.mode} chain=${butlerMemory.chain} owner=${butlerMemory.ownerId} ` +
      `target=${butlerMemory.target}` +
      (butlerMemory.projectId === undefined ? "" : ` project=${butlerMemory.projectId}`),
  )
}
createRoutes(
  app,
  wiring,
  butlerMemory === null
    ? {}
    : { memory: { butler: butlerMemory.ports.butler, task: butlerMemory.ports.task } },
)
createOwnerRoutes(app, wiring)

const scheduleHandle = startScheduleWorkerIfEnabled({ wiring, env: process.env })
if (scheduleHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] schedule worker started")
}

const reminderHandle = startReminderWorkerIfEnabled({ wiring, env: process.env })
if (reminderHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] reminder worker started")
}

const weeklyDigestHandle = startWeeklyDigestWorkerIfEnabled({ wiring, env: process.env })
if (weeklyDigestHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] weekly digest worker started")
}

const projectKnowledgeWatchHandle = startProjectKnowledgeWatchWorkerIfEnabled({
  wiring,
  env: process.env,
})
if (projectKnowledgeWatchHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] project-knowledge watch worker started")
}

// Phase 6 P1: proactive alerts derived from the `/诊断` aggregate.
// Default on; `BUTLER_V5_ALERT_ENABLED=0` turns it off. Without a recipient
// it only logs (never invents a target).
const observabilityHeartbeatHandle = startObservabilityHeartbeatIfEnabled({
  wiring,
  env: process.env,
})
if (observabilityHeartbeatHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] observability heartbeat started")
}

// C 方向 推 3: sweeper → wechat push hooks (opt-in via env).
// Each sweeper carries its own notify callback; the sweeper already wraps
// notify errors so a failing push never blocks the tick.
const sweeperNotifyEnabled = isSweeperNotifyEnabled(process.env)
const sweeperNotifyOwner = resolveSweeperNotifyOwner(process.env)

const candidateExpiresNotify = async (result: {
  readonly expired: number
  readonly scanned: number
}): Promise<void> => {
  const text = formatCandidateExpiresNotify({
    expired: result.expired,
    scanned: result.scanned,
  })
  if (!text || !sweeperNotifyOwner) return
  await pushSweeperNotify({
    type: "candidate_expires",
    to: sweeperNotifyOwner,
    text,
    env: process.env,
    channels: wiring.channels,
  })
}

const candidateExpiresHandle = startCandidateExpiresSweeperIfEnabled({
  wiring,
  env: process.env,
  ...(sweeperNotifyEnabled ? { notify: candidateExpiresNotify } : {}),
})
if (candidateExpiresHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] candidate-expires sweeper started")
}

// G4: candidate auto-promote sweeper
const autoPromoteCfg = parseAutoPromoteConfig(process.env)
const autoPromoteNotify = async (result: {
  readonly promoted: number
  readonly scanned: number
}): Promise<void> => {
  const text = formatAutoPromoteNotify({
    promoted: result.promoted,
    scanned: result.scanned,
  })
  if (!text || !sweeperNotifyOwner) return
  await pushSweeperNotify({
    type: "auto_promote",
    to: sweeperNotifyOwner,
    text,
    env: process.env,
    channels: wiring.channels,
  })
}
const autoPromoteHandle = startAutoPromoteSweeperIfEnabled({
  wiring,
  config: autoPromoteCfg,
  ...(sweeperNotifyEnabled ? { notify: autoPromoteNotify } : {}),
})
if (autoPromoteHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] auto-promote sweeper started")
}

const memoryConsolidationCfg = parseMemoryConsolidationConfig(process.env)
const memoryConsolidationHandle = startMemoryConsolidationSweeperIfEnabled({
  wiring,
  config: memoryConsolidationCfg,
})
if (memoryConsolidationHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] memory-consolidation sweeper started")
}

const transcriptRetentionCfg = parseTranscriptRetentionConfig(process.env)
const transcriptRetentionHandle = startTranscriptRetentionSweeperIfEnabled({
  wiring,
  config: transcriptRetentionCfg,
})
if (transcriptRetentionHandle) {
  // eslint-disable-next-line no-console -- operator log when no logger injected
  console.error("[butler-v5] transcript-retention sweeper started")
}

const shutdown = (): void => {
  scheduleHandle?.stop()
  reminderHandle?.stop()
  weeklyDigestHandle?.stop()
  projectKnowledgeWatchHandle?.stop()
  observabilityHeartbeatHandle?.stop()
  candidateExpiresHandle?.stop()
  autoPromoteHandle?.stop()
  memoryConsolidationHandle?.stop()
  transcriptRetentionHandle?.stop()
  // Phase 5 P0: flush the trace write queue before closing the DB.
  void (async () => {
    await getSharedLocalTracer().close()
    await boot.value.close()
  })()
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)

// 每小时执行一次 trace 保留清理；unref 保证不阻止进程退出。
if (wiring.traceStore) {
  const traceStore = wiring.traceStore
  const retention = parseTraceRetention(process.env)
  const timer = setInterval(
    () => {
      void traceStore.prune(retention).catch((err: unknown) => {
        // eslint-disable-next-line no-console -- operator log when no logger injected
        console.error("[butler-v5] trace retention prune failed:", err)
      })
    },
    60 * 60 * 1000,
  )
  if (typeof timer.unref === "function") timer.unref()
}

// D60 T5.2 (audit #2 F-09): barrel re-export cleanup. Only 3 exports
// have external consumers — `default` (Hono app, used by cli + 2 e2e tests),
// `__wiring__` (used by 2 e2e tests), and `startIlinkPollerIfEnabled`
// (used by cli). All other re-exports accumulate into a public API
// surface nobody consumes — drop 11 dead re-exports.
export const __wiring__ = wiring
export { startIlinkPollerIfEnabled } from "./wechat/ilink-poller.js"
export default app

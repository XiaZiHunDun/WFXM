import { describe, expect, it, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import { makeWiring, type Wiring } from "./wiring.js"
import { makeTestDb } from "@butler/persistence/testing.js"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { ButlerRuntime } from "@butler/runtime/butler/index.js"
import type { ButlerAssembly } from "../butler/assembly.js"
import type { ButlerRuntimeProvider } from "../butler/runtime-provider.js"
import { createButlerRuntimeProvider } from "../butler/runtime-provider.js"
import { createRoutes } from "../http/routes.js"
import { resolveWechatShortcut } from "../wechat/intake.js"
import { tryWechatInboundCommand } from "../wechat/inbound-commands.js"

// D63 T4 (audit #9 F-03) post-fix: BUTLER_V5_INBOUND_SHARED_SECRET must
// be set for /v1/wechat/inbound + BUTLER_V5_CHANNEL_INBOUND_SECRET for
// /v1/channel/inbound. Test app injects the matching x-* headers via a
// small Hono middleware so individual tests don't need to repeat the
// header on every app.request() call.
const TEST_INBOUND_SECRET = "test-inbound-secret-9c2f"
const TEST_CHANNEL_SECRET = "test-channel-secret-7a8b"

/**
 * Wrap a Hono app with auto-injection of the D63 T4 shared-secret headers
 * for /v1/wechat/inbound and /v1/channel/inbound. Tests that explicitly
 * want to verify the FAIL-CLOSED path (e.g. slack-intake.test.ts) bypass
 * this wrapper.
 */
function withInboundAuthHeaders(app: Hono): Hono {
  const wrapper = new Hono()
  wrapper.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname
    if (path === "/v1/wechat/inbound" && c.req.header("x-inbound-secret") === undefined) {
      const headers = new Headers(c.req.raw.headers)
      headers.set("x-inbound-secret", TEST_INBOUND_SECRET)
      const raw = new Request(c.req.raw, { headers })
      return app.fetch(raw)
    }
    if (path === "/v1/channel/inbound" && c.req.header("x-channel-inbound-secret") === undefined) {
      const headers = new Headers(c.req.raw.headers)
      headers.set("x-channel-inbound-secret", TEST_CHANNEL_SECRET)
      const raw = new Request(c.req.raw, { headers })
      return app.fetch(raw)
    }
    return next()
  })
  wrapper.route("/", app)
  return wrapper
}

/**
 * P19-F1：渠道入站只有 ButlerRuntime 一条路径，测试用固定文案模型替代真实 LLM。
 * preTurn（/切换、渠道命令等）仍由真实 provider 装配，只替换模型与任务端口。
 */
function stubButlerProvider(wiring: Wiring): ButlerRuntimeProvider {
  const butler = new ButlerRuntime({
    model: {
      async complete() {
        return { content: "stub-reply" }
      },
    },
    clock: () => "2026-12-16T02:00:00.000Z",
    // 真实装配把渠道命令/快捷路径注入 preTurn；这里只保留命令 + 快捷路径，
    // 让测试覆盖「请求进入模型之前就完成项目切换」的行为。
    preTurn: async (input) => {
      const command = await tryWechatInboundCommand({
        wiring,
        fromUserId: input.userId,
        content: input.content,
        conversationId: input.conversationId,
        env: process.env,
        mcpBundle: wiring.mcp,
      })
      if (command !== null) {
        return {
          reply: command.reply,
          route: "rule",
          traces: command.traces,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        }
      }
      const shortcut = await resolveWechatShortcut({
        wiring,
        content: input.content,
        fromUserId: input.userId,
        env: process.env,
      })
      if (shortcut === null) return null
      return {
        reply: shortcut.reply,
        route: "rule",
        traces: shortcut.traces,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }
    },
  })
  return createButlerRuntimeProvider(wiring, {
    createAssembly: async () => ({ butler }) as unknown as ButlerAssembly,
  })
}

/** Build a Hono app + createRoutes + apply inbound-auth header injection. */
function makeWiringTestApp(wiring: Wiring): Hono {
  const app = new Hono()
  createRoutes(app, wiring, { butler: stubButlerProvider(wiring) })
  return withInboundAuthHeaders(app)
}

describe("v5 wiring", () => {
  let db: Awaited<ReturnType<typeof makeTestDb>>
  let wiring: Wiring
  let sessionStateDir = ""
  let prevSessionStateEnv: string | undefined
  let prevInboundSecretEnv: string | undefined
  let prevChannelSecretEnv: string | undefined
  let prevChannelApiEnabledEnv: string | undefined

  beforeEach(async () => {
    db = await makeTestDb()
    const bridge = new EventBridge({ db: db.db, workerId: "test" })
    const runtimeStore = createRuntimeStore(db.db)
    const runEngine = new RunEngine(runtimeStore)
    wiring = makeWiring({
      bridge,
      workerId: "test",
      runtimeStore,
      runEngine,
      db: db.db,
      backfillConversation: async () => undefined,
    })
    // Isolate wechat-session-state.json (B 推 2 reads from it for the
    // "since you were last here" digest). Without isolation, stale entries
    // in ~/.config/wechat-session-state.json from prior runs
    // pollute tests (e.g. R8.x.11 saw a digest prepended when none was
    // expected).
    sessionStateDir = mkdtempSync(join(tmpdir(), "butler-wiring-session-state-"))
    prevSessionStateEnv = process.env["BUTLER_V5_WECHAT_SESSION_STATE"]
    process.env["BUTLER_V5_WECHAT_SESSION_STATE"] = join(sessionStateDir, "state.json")
    // D63 T4 post-fix: seed the inbound shared secrets so the
    // FAIL-CLOSED auth checks pass. The post-fix reply strings and
    // ownership checks remain valid; only the secret env is now required.
    prevInboundSecretEnv = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    prevChannelSecretEnv = process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"]
    prevChannelApiEnabledEnv = process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = TEST_INBOUND_SECRET
    process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"] = TEST_CHANNEL_SECRET
  })

  afterEach(async () => {
    await db.close()
    if (sessionStateDir) rmSync(sessionStateDir, { recursive: true, force: true })
    if (prevSessionStateEnv === undefined) {
      delete process.env["BUTLER_V5_WECHAT_SESSION_STATE"]
    } else {
      process.env["BUTLER_V5_WECHAT_SESSION_STATE"] = prevSessionStateEnv
    }
    if (prevInboundSecretEnv === undefined) {
      delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    } else {
      process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prevInboundSecretEnv
    }
    if (prevChannelSecretEnv === undefined) {
      delete process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"]
    } else {
      process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"] = prevChannelSecretEnv
    }
    if (prevChannelApiEnabledEnv === undefined) {
      delete process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
    } else {
      process.env["BUTLER_V5_CHANNEL_API_ENABLED"] = prevChannelApiEnabledEnv
    }
  })

  it("exposes eventBridge for Hono routes to consume", () => {
    expect(wiring.eventBridge).toBeDefined()
    expect(typeof wiring.eventBridge.appendConversationEvent).toBe("function")
  })

  it("createRoutes with wiring responds 200 to GET /healthz", async () => {
    const app = makeWiringTestApp(wiring)
    const res = await app.request("/healthz")
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: string; wiring: string }
    expect(body.status).toBe("ok")
    expect(body.wiring).toBe("v5")
  })

  it("createRoutes with wiring responds 201 to POST /v1/conversations", async () => {
    // D69 T4 (audit #10 SEC-2): seed auth secret so the route's
    // FAIL-CLOSED gate accepts the request.
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-conversations-secret"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/conversations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-inbound-secret": "test-wiring-conversations-secret",
        },
        body: JSON.stringify({
          apiVersion: "v1",
          projectId: "p-1",
          toolName: null,
          content: "hello",
        }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { conversationId: string; turnId: string }
      expect(body.conversationId).toMatch(/^c-p-1-/)
      expect(body.turnId).toMatch(/^turn-/)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("createRoutes with wiring responds 400 on invalid body", async () => {
    // D69 T4: with auth satisfied, body validation kicks in. Empty
    // POST body returns 400.
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-conversations-secret"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/conversations", {
        method: "POST",
        headers: {
          "x-inbound-secret": "test-wiring-conversations-secret",
        },
      })
      expect(res.status).toBe(400)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("R8.x.11: wechat inbound without conversationId generates a server id", async () => {
    const app = makeWiringTestApp(wiring)
    const res = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apiVersion: "v1",
        fromUserId: "u-omit",
        content: "hello",
        projectId: "wechat",
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { conversationId: string; reply: string }
    expect(body.conversationId).toBe("c-wechat-u-omit")
    expect(body.reply).toBe("stub-reply")
  })

  it("R8.x.13: two wechat inbounds for the same user reuse one conversationId", async () => {
    const app = makeWiringTestApp(wiring)
    const body = {
      apiVersion: "v1",
      fromUserId: "u-memory",
      content: "hello",
      projectId: "wechat",
    }
    const first = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const second = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, content: "follow up" }),
    })
    const a = (await first.json()) as { conversationId: string }
    const b = (await second.json()) as { conversationId: string }
    expect(a.conversationId).toBe("c-wechat-u-memory")
    expect(b.conversationId).toBe(a.conversationId)
  })

  it("R8.x.11: wechat inbound echoes a valid client conversationId", async () => {
    const app = makeWiringTestApp(wiring)
    const clientId = "c-r8x11-presub-client-1"
    const res = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apiVersion: "v1",
        fromUserId: "u-reuse",
        content: "hello",
        projectId: "wechat",
        conversationId: clientId,
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { conversationId: string }
    expect(body.conversationId).toBe(clientId)
    const events = await wiring.eventBridge.loadStream(clientId)
    expect(events.some((e) => e.eventType === "ConversationStarted")).toBe(true)
  })

  it("R8.x.11: wechat inbound rejects an invalid conversationId with 400", async () => {
    const app = makeWiringTestApp(wiring)
    const res = await app.request("/v1/wechat/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        apiVersion: "v1",
        fromUserId: "u-bad",
        content: "hello",
        conversationId: "bad/id",
      }),
    })
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text).toMatch(/invalid conversationId/)
  })

  it("handles /切换 before butler loop and switches active project", async () => {
    const storeDir = mkdtempSync(join(tmpdir(), "butler-route-switch-"))
    const prevStore = process.env["BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE"]
    const prevMap = process.env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"]
    process.env["BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE"] = join(storeDir, "active.json")
    process.env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"] =
      "wechat:WFXM,LingWen1:LingWen,灵文1号:LingWen"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/wechat/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiVersion: "v1",
          fromUserId: "u-switch",
          content: "/切换 灵文1号",
          projectId: "wechat",
        }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { reply: string; conversationId: string }
      expect(body.reply).toContain("已切换到项目")
      expect(body.conversationId).toBe("c-wechat-u-switch")

      const follow = await app.request("/v1/wechat/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiVersion: "v1",
          fromUserId: "u-switch",
          content: "hello lingwen",
        }),
      })
      const followBody = (await follow.json()) as { conversationId: string }
      expect(followBody.conversationId).toBe("c-1-u-switch")
    } finally {
      rmSync(storeDir, { recursive: true, force: true })
      if (prevStore === undefined) delete process.env["BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE"]
      else process.env["BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE"] = prevStore
      if (prevMap === undefined) delete process.env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"]
      else process.env["BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP"] = prevMap
    }
  })

  it("R8.x.17: POST /v1/ws/subscribe returns a token for a valid conversationId", async () => {
    // D69 T4 (audit #10 SEC-3): seed auth secret so the route's
    // FAIL-CLOSED gate accepts the request.
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-subscribe-secret"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/ws/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-inbound-secret": "test-wiring-subscribe-secret",
        },
        body: JSON.stringify({ apiVersion: "v1", conversationId: "c-owner-live" }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        conversationId: string
        token: string
        expiresAt: string
        wsPath: string
      }
      expect(body.conversationId).toBe("c-owner-live")
      expect(body.token.length).toBeGreaterThan(16)
      expect(body.wsPath).toContain("token=")
      expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("R8.x.17: POST /v1/ws/subscribe rejects a missing conversationId", async () => {
    // D69 T4 (audit #10 SEC-3): /v1/ws/subscribe now requires
    // x-inbound-secret header. With auth satisfied, missing
    // conversationId returns 400.
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-subscribe-secret"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/ws/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-inbound-secret": "test-wiring-subscribe-secret",
        },
        body: JSON.stringify({ apiVersion: "v1" }),
      })
      expect(res.status).toBe(400)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("D73 SEC-001: POST /v1/ws/subscribe defaults caller to 'owner' when omitted", async () => {
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-subscribe-secret"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/ws/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-inbound-secret": "test-wiring-subscribe-secret",
        },
        body: JSON.stringify({ apiVersion: "v1", conversationId: "c-owner-default" }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { caller?: string; wsPath?: string }
      expect(body.caller).toBe("owner")
      expect(body.wsPath).toContain("caller=owner")
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("D73 SEC-001: POST /v1/ws/subscribe accepts canonical callers (cli, wechat-forward)", async () => {
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-subscribe-secret"
    try {
      const app = makeWiringTestApp(wiring)
      for (const caller of ["cli", "wechat-forward"]) {
        const res = await app.request("/v1/ws/subscribe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-inbound-secret": "test-wiring-subscribe-secret",
          },
          body: JSON.stringify({ apiVersion: "v1", conversationId: `c-${caller}`, caller }),
        })
        expect(res.status).toBe(201)
        const body = (await res.json()) as { caller?: string }
        expect(body.caller).toBe(caller)
      }
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("D73 SEC-001: POST /v1/ws/subscribe rejects non-allowlisted caller strings", async () => {
    const prev = process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-wiring-subscribe-secret"
    try {
      const app = makeWiringTestApp(wiring)
      // The attacker vector: a shared-secret holder previously could
      // mint a token bound to ANY caller string ("attacker", etc).
      // After SEC-001, anything outside the canonical set is rejected.
      // "owner " (trailing space) is trim-normalized to "owner" → allowed
      // (test the exact-match path, not the trim edge case).
      for (const caller of ["attacker", "admin", "OWNER", "Owner", "/owner"]) {
        const res = await app.request("/v1/ws/subscribe", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-inbound-secret": "test-wiring-subscribe-secret",
          },
          body: JSON.stringify({ apiVersion: "v1", conversationId: "c-bad-caller", caller }),
        })
        expect(res.status).toBe(400)
      }
      // Empty caller defaults to "owner" — should pass.
      const res = await app.request("/v1/ws/subscribe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-inbound-secret": "test-wiring-subscribe-secret",
        },
        body: JSON.stringify({ apiVersion: "v1", conversationId: "c-default-owner" }),
      })
      expect(res.status).toBe(201)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
      else process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = prev
    }
  })

  it("channel inbound returns 404 when API disabled", async () => {
    const prev = process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
    delete process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/channel/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiVersion: "v1",
          channelId: "api",
          fromSubject: "owner-1",
          content: "hello",
        }),
      })
      expect(res.status).toBe(404)
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
      else process.env["BUTLER_V5_CHANNEL_API_ENABLED"] = prev
    }
  })

  it("channel inbound runs butler loop when enabled", async () => {
    const prev = process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
    const prevAllowlist = process.env["BUTLER_V5_CHANNEL_ALLOWLIST"]
    process.env["BUTLER_V5_CHANNEL_API_ENABLED"] = "1"
    // D63 T4 (audit #9 F-02) post-fix: empty allowlist now FAIL-CLOSED.
    // Operator must explicitly populate the allowlist. The test sets it
    // to `api` to match the channelId in the request body.
    process.env["BUTLER_V5_CHANNEL_ALLOWLIST"] = "api"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/channel/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiVersion: "v1",
          channelId: "api",
          fromSubject: "owner-1",
          content: "hello channel",
        }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        conversationId: string
        reply: string
        channelId: string
      }
      expect(body.conversationId).toBe("c-ch-api-owner-1")
      expect(body.channelId).toBe("api")
      expect(body.reply).toBe("stub-reply")
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_CHANNEL_API_ENABLED"]
      else process.env["BUTLER_V5_CHANNEL_API_ENABLED"] = prev
      if (prevAllowlist === undefined) delete process.env["BUTLER_V5_CHANNEL_ALLOWLIST"]
      else process.env["BUTLER_V5_CHANNEL_ALLOWLIST"] = prevAllowlist
    }
  })

  it("slack url_verification returns challenge when enabled", async () => {
    const prev = process.env["BUTLER_V5_SLACK_ENABLED"]
    process.env["BUTLER_V5_SLACK_ENABLED"] = "1"
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/channel/slack/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "challenge-token" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { challenge: string }
      expect(body.challenge).toBe("challenge-token")
    } finally {
      if (prev === undefined) delete process.env["BUTLER_V5_SLACK_ENABLED"]
      else process.env["BUTLER_V5_SLACK_ENABLED"] = prev
    }
  })

  it("telegram webhook delivers outbound when bot token is set", async () => {
    const prevEnabled = process.env["BUTLER_V5_TELEGRAM_ENABLED"]
    const prevToken = process.env["BUTLER_V5_TELEGRAM_BOT_TOKEN"]
    const prevSecret = process.env["BUTLER_V5_TELEGRAM_WEBHOOK_SECRET"]
    const prevAllowlist = process.env["BUTLER_V5_CHANNEL_ALLOWLIST"]
    process.env["BUTLER_V5_TELEGRAM_ENABLED"] = "1"
    process.env["BUTLER_V5_TELEGRAM_BOT_TOKEN"] = "tg-test-token"
    // D62 T4 (audit #1 F-07): telegramWebhookAuthorized now FAIL-CLOSED
    // when secret unset. Test sets a secret so the delivery path is exercised.
    process.env["BUTLER_V5_TELEGRAM_WEBHOOK_SECRET"] = "tg-test-secret"
    // D63 T4 (audit #9 F-02) post-fix: empty allowlist FAIL-CLOSED.
    // Allow telegram channelId for this test.
    process.env["BUTLER_V5_CHANNEL_ALLOWLIST"] = "telegram"
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: {} }))
    const prevFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      const app = makeWiringTestApp(wiring)
      const res = await app.request("/v1/channel/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // D62 T4: match the secret set above so webhook passes the
          // FAIL-CLOSED authorization check.
          "x-telegram-bot-api-secret-token": "tg-test-secret",
        },
        body: JSON.stringify({
          update_id: 1,
          message: { message_id: 7, from: { id: 99 }, text: "telegram hi" },
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        ok: boolean
        reply: string
        conversationId: string
        delivered: boolean
      }
      expect(body.conversationId).toBe("c-ch-telegram-99")
      expect(body.reply).toBe("stub-reply")
      expect(body.delivered).toBe(true)
      expect(fetchMock).toHaveBeenCalled()
    } finally {
      globalThis.fetch = prevFetch
      if (prevEnabled === undefined) delete process.env["BUTLER_V5_TELEGRAM_ENABLED"]
      else process.env["BUTLER_V5_TELEGRAM_ENABLED"] = prevEnabled
      if (prevToken === undefined) delete process.env["BUTLER_V5_TELEGRAM_BOT_TOKEN"]
      else process.env["BUTLER_V5_TELEGRAM_BOT_TOKEN"] = prevToken
      if (prevSecret === undefined) delete process.env["BUTLER_V5_TELEGRAM_WEBHOOK_SECRET"]
      else process.env["BUTLER_V5_TELEGRAM_WEBHOOK_SECRET"] = prevSecret
      if (prevAllowlist === undefined) delete process.env["BUTLER_V5_CHANNEL_ALLOWLIST"]
      else process.env["BUTLER_V5_CHANNEL_ALLOWLIST"] = prevAllowlist
    }
  })
})

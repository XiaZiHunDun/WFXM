import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHmac } from "node:crypto"
import { Hono } from "hono"
import type { ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ButlerAssembly } from "../../butler/assembly.js"
import type { ButlerRuntimeProvider } from "../../butler/runtime-provider.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import { _resetChannelSeenForTest } from "../../lib/channel-seen-ids.js"
import { registerSlackEventsRoutes } from "./slack-events.js"

const SIGNING_SECRET = "test-slack-signing-secret"

function fakeStore(): RuntimeStore {
  return {
    async appendPresentationEvent() {},
  } as unknown as RuntimeStore
}

function fakeWiring(): Wiring {
  return {
    runtimeStore: fakeStore(),
    eventBridge: {
      async appendConversationEvent() {},
    },
    mcp: { mode: "off", servers: [], runtimeTools: [], llmTools: [] },
  } as unknown as Wiring
}

function fakeProvider(handle: () => Promise<ButlerTurnResult>): ButlerRuntimeProvider {
  return {
    async assembly(): Promise<ButlerAssembly> {
      return {
        butler: {
          handle,
          async summarizeIfDue() {
            return null
          },
          async handleApprovalCallback() {
            return {
              reply: "ok",
              route: "rule" as const,
              traces: [],
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            }
          },
        } as unknown as ButlerAssembly["butler"],
        tasks: null as never,
        runner: null as never,
      }
    },
    rememberOwner() {},
  }
}

function parseAllowlist(raw: string | undefined): ReadonlySet<string> | null {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return null
  return new Set(
    trimmed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  )
}

function sign(raw: string, timestamp: string): string {
  return `v0=${createHmac("sha256", SIGNING_SECRET).update(`v0:${timestamp}:${raw}`).digest("hex")}`
}

const messageBody = {
  type: "event_callback",
  event: {
    type: "message",
    user: "U1",
    text: "你好",
    ts: "1700000000.000100",
    channel: "C1",
  },
}

const prevEnv = { ...process.env }

beforeEach(() => {
  process.env = { ...prevEnv }
  process.env["BUTLER_V5_SLACK_ENABLED"] = "1"
  process.env["BUTLER_V5_SLACK_SIGNING_SECRET"] = SIGNING_SECRET
  process.env["BUTLER_V5_SLACK_ENGINE"] = "butler"
  process.env["BUTLER_V5_CHANNEL_ALLOWLIST"] = "slack"
  process.env["BUTLER_V5_SLACK_USER_ID_ALLOWLIST"] = "U1"
  delete process.env["BUTLER_V5_SLACK_BOT_TOKEN"]
  _resetChannelSeenForTest()
})

afterEach(() => {
  process.env = { ...prevEnv }
})

function makeApp(provider: ButlerRuntimeProvider): Hono {
  const app = new Hono()
  registerSlackEventsRoutes(app, fakeWiring(), parseAllowlist, provider)
  return app
}

async function post(
  app: Hono,
  body: unknown,
  options: { readonly timestamp?: string; readonly signature?: string } = {},
): Promise<Response> {
  const raw = JSON.stringify(body)
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000).toString()
  return app.request("/v1/channel/slack/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": options.signature ?? sign(raw, timestamp),
    },
    body: raw,
  })
}

describe("POST /v1/channel/slack/events", () => {
  it("rejects a request with an invalid signature", async () => {
    const app = makeApp(
      fakeProvider(async () => ({
        reply: "ok",
        route: "agent",
        traces: [],
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      })),
    )
    const res = await post(app, messageBody, { signature: "v0=not-valid" })
    expect(res.status).toBe(401)
  })

  it("rejects a signed event from a user outside the allowlist", async () => {
    const app = makeApp(
      fakeProvider(async () => ({
        reply: "ok",
        route: "agent",
        traces: [],
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      })),
    )
    const body = {
      ...messageBody,
      event: { ...messageBody.event, user: "U2", ts: "1700000000.000200" },
    }
    const res = await post(app, body)
    expect(res.status).toBe(403)
  })

  it("drops a replayed Slack event before running a second turn", async () => {
    let calls = 0
    const app = makeApp(
      fakeProvider(async () => {
        calls += 1
        return {
          reply: "收到",
          route: "agent",
          traces: [],
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        }
      }),
    )

    const first = await post(app, messageBody)
    const second = await post(app, messageBody)

    expect(first.status).toBe(200)
    expect(second.status).toBe(204)
    expect(calls).toBe(1)
  })
})

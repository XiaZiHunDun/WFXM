import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hono } from "hono"
import type { ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ButlerAssembly } from "../butler-assembly.js"
import type { ButlerRuntimeProvider } from "../butler-runtime-provider.js"
import type { Wiring } from "../wiring.js"
import { registerInboundRoutes } from "./inbound.js"

const SECRET = "test-inbound-secret"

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

function fakeProvider(
  handle: (input: { content: string }) => Promise<ButlerTurnResult>,
): ButlerRuntimeProvider {
  const iface = {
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
  return iface as unknown as ButlerRuntimeProvider
}

function makeApp(provider: ButlerRuntimeProvider): Hono {
  const app = new Hono()
  registerInboundRoutes(app, fakeWiring(), provider, {})
  return app
}

async function post(app: Hono, body: unknown): Promise<Response> {
  return app.request("/v1/wechat/inbound", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-inbound-secret": SECRET,
    },
    body: JSON.stringify(body),
  })
}

const prevEnv = { ...process.env }
let stateDir = ""

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "wfxm-inbound-c-"))
  process.env["BUTLER_V5_WECHAT_SESSION_STATE"] = join(stateDir, "session.json")
})

afterEach(() => {
  process.env = { ...prevEnv }
  if (stateDir) rmSync(stateDir, { recursive: true, force: true })
})

describe("M5 C entry /v1/wechat/inbound", () => {
  it("maps a butler turn to the legacy 201 {conversationId,turnId,reply,meta} shape", async () => {
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = SECRET
    const provider = fakeProvider(async () => ({
      reply: "好的",
      route: "agent",
      traces: ["agent:iteration:1", "tool:start_task:ok"],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }))
    const res = await post(makeApp(provider), {
      apiVersion: "v1",
      fromUserId: "u1",
      conversationId: "c1",
      projectId: "p1",
      content: "帮我看看",
    })

    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      conversationId: string
      turnId?: string
      reply: string
      meta: { finalDecision: string; toolCalls: number; traces: string[] }
    }
    expect(body.conversationId).toBe("c1")
    expect(body.turnId).toBeDefined()
    expect(body.reply).toBe("好的")
    expect(body.meta.finalDecision).toBe("Respond")
    expect(body.meta.toolCalls).toBe(1)
    expect(body.meta.traces).toContain("entry:c")
  })

  it("returns 503 when the butler runtime cannot be assembled", async () => {
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = SECRET
    const provider = {
      async assembly() {
        throw new Error("MINIMAX_BASE_URL is required")
      },
      rememberOwner() {},
    } as unknown as ButlerRuntimeProvider
    const res = await post(makeApp(provider), {
      apiVersion: "v1",
      fromUserId: "u1",
      content: "你好",
    })

    expect(res.status).toBe(503)
  })

  it("rejects an unparsable approval payload", async () => {
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = SECRET
    const empty = {
      reply: "x",
      route: "agent" as const,
      traces: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
    const res = await post(makeApp(fakeProvider(async () => empty)), {
      apiVersion: "v1",
      fromUserId: "u1",
      approvalPayload: "button-42",
    })
    expect(res.status).toBe(400)
  })

  it("does not register the legacy route unless BUTLER_V5_LEGACY_INBOUND=1", async () => {
    process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = SECRET
    delete process.env["BUTLER_V5_LEGACY_INBOUND"]
    const empty = {
      reply: "x",
      route: "agent" as const,
      traces: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }
    const app = makeApp(fakeProvider(async () => empty))
    const res = await app.request("/v1/wechat/legacy/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-inbound-secret": SECRET },
      body: JSON.stringify({ apiVersion: "v1", fromUserId: "u1", content: "你好" }),
    })
    expect(res.status).toBe(404)
  })
})

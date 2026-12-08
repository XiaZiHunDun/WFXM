import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Hono } from "hono"
import { eq } from "drizzle-orm"
import {
  createInboundReceiptStore,
  inboundReceipts,
  type InboundReceiptStore,
} from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import type { ButlerTurnResult } from "@butler/runtime/butler/butler-runtime.js"
import type { Wiring } from "../../bootstrap/wiring.js"
import type { ButlerAssembly } from "../../butler/assembly.js"
import type { ButlerRuntimeProvider } from "../../butler/runtime-provider.js"
import { handleButlerInboundHttp, type ButlerInboundHttpOptions } from "./butler.js"
import { _resetChannelSeenForTest } from "../../lib/channel-seen-ids.js"

const SECRET = "receipt-secret"
const env = { BUTLER_V5_INBOUND_SHARED_SECRET: SECRET }

function turn(reply: string): ButlerTurnResult {
  return {
    reply,
    route: "agent",
    traces: ["agent:iteration:1"],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
}

function providerFor(
  handle: () => Promise<ButlerTurnResult>,
  counters?: { assemblies: number },
): ButlerRuntimeProvider {
  return {
    async assembly() {
      if (counters !== undefined) counters.assemblies += 1
      return {
        butler: {
          handle,
          async summarizeIfDue() {
            return null
          },
        },
      } as unknown as ButlerAssembly
    },
    rememberOwner() {},
  } as unknown as ButlerRuntimeProvider
}

describe("durable inbound receipts (real PGlite)", () => {
  let db: TestDb
  let receiptStore: InboundReceiptStore

  beforeEach(async () => {
    db = await makeTestDb()
    receiptStore = createInboundReceiptStore(db.db)
    _resetChannelSeenForTest()
  })

  afterEach(async () => {
    await db.close()
  })

  function makeApp(
    provider: ButlerRuntimeProvider,
    options: ButlerInboundHttpOptions = {},
    overrides: {
      readonly receiptStore?: InboundReceiptStore
      readonly requireReceiptStore?: boolean
    } = {},
  ): Hono {
    const app = new Hono()
    const wiring = {
      version: "v5",
      runtimeStore: { async appendPresentationEvent() {} },
    } as unknown as Wiring
    app.post("/v1/wechat/butler/inbound", (c) =>
      handleButlerInboundHttp(
        c,
        {
          wiring,
          provider,
          env,
          receiptStore:
            overrides.receiptStore === undefined ? receiptStore : overrides.receiptStore,
          ...(overrides.requireReceiptStore === undefined
            ? {}
            : { requireReceiptStore: overrides.requireReceiptStore }),
        },
        options,
      ),
    )
    return app
  }

  function post(
    app: Hono,
    messageId: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): Promise<Response> {
    return app.request("/v1/wechat/butler/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-inbound-secret": SECRET,
      },
      body: JSON.stringify({
        apiVersion: "v1",
        fromUserId: "u1",
        conversationId: "c1",
        projectId: "p1",
        content: "hello",
        messageId,
        ...extra,
      }),
    })
  }

  it("replays the exact first response through a new store/provider after restart", async () => {
    let calls = 0
    const firstApp = makeApp(
      providerFor(async () => {
        calls += 1
        return turn("first reply")
      }),
    )
    const first = await post(firstApp, "msg-restart")
    const firstBody = await first.json()
    expect(first.status).toBe(200)

    // Simulate a process restart: fresh store, provider and Hono app over the
    // same durable database. No in-memory seen cache is consulted here.
    const restartedStore = createInboundReceiptStore(db.db)
    const secondApp = makeApp(
      providerFor(async () => {
        calls += 1
        return turn("must not run")
      }),
      {},
      { receiptStore: restartedStore },
    )
    const second = await post(secondApp, "msg-restart")
    const secondBody = (await second.json()) as Record<string, unknown>

    expect(second.status).toBe(200)
    expect(second.headers.get("x-inbound-replayed")).toBe("true")
    expect(secondBody).toEqual(firstBody)
    expect(secondBody.reply).toBe("first reply")
    expect(secondBody.conversationId).toBe("c1")
    expect(calls).toBe(1)
  })

  it("preserves the legacy 201 response, digest and body on replay", async () => {
    let calls = 0
    let transforms = 0
    const app = makeApp(
      providerFor(async () => {
        calls += 1
        return turn("legacy reply")
      }),
      {
        shape: "legacy",
        turnId: "turn-fixed",
        transform: (result) => {
          transforms += 1
          return {
            ...result,
            reply: `【上次离开时】\n\n${result.reply}`,
            traces: [...result.traces, "session-open-digest:shown"],
          }
        },
      },
    )
    const first = await post(app, "msg-legacy")
    const firstBody = await first.json()
    const second = await post(app, "msg-legacy")
    const secondBody = await second.json()

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(second.headers.get("x-inbound-replayed")).toBe("true")
    expect(secondBody).toEqual(firstBody)
    expect(calls).toBe(1)
    expect(transforms).toBe(1)
  })

  it("returns 409 while a fresh processing lease is held and reclaims an expired crash", async () => {
    const probe = await post(makeApp(providerFor(async () => turn("probe"))), "msg-hash-probe")
    expect(probe.status).toBe(200)
    const probeRows = await db.db
      .select()
      .from(inboundReceipts)
      .where(eq(inboundReceipts.messageId, "msg-hash-probe"))
      .limit(1)
    const requestHash = probeRows[0]?.requestHash
    expect(requestHash).toBeTruthy()

    const now = new Date()
    const claimed = await receiptStore.claim({
      channel: "wechat",
      messageId: "msg-crash",
      conversationId: "c1",
      requestHash: requestHash as string,
      owner: "crashed-worker",
      leaseMs: 60_000,
      now,
    })
    expect(claimed._tag).toBe("claimed")

    const blocked = await post(makeApp(providerFor(async () => turn("no"))), "msg-crash")
    expect(blocked.status).toBe(409)

    await db.db
      .update(inboundReceipts)
      .set({ leaseUntil: new Date(now.getTime() - 1_000) })
      .where(eq(inboundReceipts.messageId, "msg-crash"))

    let calls = 0
    const recovered = await post(
      makeApp(
        providerFor(async () => {
          calls += 1
          return turn("recovered")
        }),
      ),
      "msg-crash",
    )
    expect(recovered.status).toBe(200)
    expect((await recovered.json()) as Record<string, unknown>).toMatchObject({
      reply: "recovered",
    })
    expect(calls).toBe(1)

    const staleCompletion = await receiptStore.complete({
      channel: "wechat",
      messageId: "msg-crash",
      owner: "crashed-worker",
      responseStatus: 200,
      responseBody: { reply: "stale" },
    })
    expect(staleCompletion).toBe(false)
  })

  it("allows only one handler for concurrent deliveries", async () => {
    let calls = 0
    let release: (() => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const app = makeApp(
      providerFor(async () => {
        calls += 1
        markStarted?.()
        await gate
        return turn("once")
      }),
    )

    const first = post(app, "msg-concurrent")
    await started
    const second = await post(app, "msg-concurrent")
    expect(second.status).toBe(409)
    release?.()
    const completed = await first
    expect(completed.status).toBe(200)
    expect(calls).toBe(1)

    const replay = await post(app, "msg-concurrent")
    expect(replay.status).toBe(200)
    expect(calls).toBe(1)
  })

  it("marks exceptions failed and retries the same message", async () => {
    let calls = 0
    const app = makeApp(
      providerFor(async () => {
        calls += 1
        if (calls === 1) throw new Error("temporary failure")
        return turn("retry succeeded")
      }),
    )

    const failed = await post(app, "msg-retry")
    expect(failed.status).toBe(500)
    const retried = await post(app, "msg-retry")
    expect(retried.status).toBe(200)
    expect((await retried.json()) as Record<string, unknown>).toMatchObject({
      reply: "retry succeeded",
    })
    expect(calls).toBe(2)
  })

  it("isolates channel and conversation identities and rejects payload reuse", async () => {
    let calls = 0
    const app = makeApp(
      providerFor(async () => {
        calls += 1
        return turn(`reply-${calls}`)
      }),
    )

    const first = await post(app, "shared-id", { conversationId: "c1" })
    expect(first.status).toBe(200)
    const otherConversation = await post(app, "shared-id", { conversationId: "c2" })
    expect(otherConversation.status).toBe(409)

    const otherChannel = await receiptStore.claim({
      channel: "generic",
      messageId: "shared-id",
      conversationId: "c1",
      requestHash: "hash",
      owner: "other-channel",
      leaseMs: 60_000,
    })
    expect(otherChannel._tag).toBe("claimed")

    const otherMessage = await post(app, "different-id", { conversationId: "c2" })
    expect(otherMessage.status).toBe(200)
    expect(calls).toBe(2)
  })

  it("fails closed for a v5 wiring without a receipt store", async () => {
    const app = new Hono()
    const wiring = { version: "v5", runtimeStore: {} } as unknown as Wiring
    app.post("/v1/wechat/butler/inbound", (c) =>
      handleButlerInboundHttp(c, {
        wiring,
        provider: providerFor(async () => turn("must not run")),
        env,
        receiptStore: undefined,
      }),
    )
    const res = await post(app, "msg-no-store")
    expect(res.status).toBe(503)
  })
})

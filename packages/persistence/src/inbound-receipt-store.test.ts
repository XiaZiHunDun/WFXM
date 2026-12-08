import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeTestDb, type TestDb } from "./testing.js"
import { createInboundReceiptStore, type InboundReceiptStore } from "./inbound-receipt-store.js"

const t0 = new Date("2026-12-08T00:00:00.000Z")
const base = {
  channel: "wechat",
  messageId: "msg-1",
  conversationId: "c1",
  requestHash: "hash-1",
  leaseMs: 60_000,
}

describe("inbound receipt store", () => {
  let db: TestDb
  let store: InboundReceiptStore

  beforeEach(async () => {
    db = await makeTestDb()
    store = createInboundReceiptStore(db)
  })

  afterEach(async () => {
    await db.close()
  })

  it("claims once and replays a completed response through a fresh store instance", async () => {
    expect(await store.claim({ ...base, owner: "owner-1", now: t0 })).toMatchObject({
      _tag: "claimed",
      attempt: 1,
    })
    expect(
      await store.complete({
        channel: "wechat",
        messageId: "msg-1",
        owner: "owner-1",
        responseStatus: 200,
        responseBody: { conversationId: "c1", reply: "first" },
        now: t0,
      }),
    ).toBe(true)

    const restarted = createInboundReceiptStore(db)
    const replay = await restarted.claim({
      ...base,
      owner: "owner-2",
      now: new Date(t0.getTime() + 1000),
    })
    expect(replay._tag).toBe("completed")
    if (replay._tag === "completed") {
      expect(replay.response.status).toBe(200)
      expect(replay.response.body).toMatchObject({ reply: "first" })
      expect(replay.response.requestHash).toBe("hash-1")
    }
  })

  it("does not reclaim a live processing lease", async () => {
    await store.claim({ ...base, owner: "owner-1", now: t0 })
    const second = await store.claim({
      ...base,
      owner: "owner-2",
      now: new Date(t0.getTime() + 30_000),
    })
    expect(second._tag).toBe("processing")
  })

  it("reclaims an expired crashed attempt and increments the attempt count", async () => {
    await store.claim({ ...base, owner: "owner-1", now: t0 })
    const recovered = await store.claim({
      ...base,
      owner: "owner-2",
      now: new Date(t0.getTime() + 61_000),
    })
    expect(recovered).toMatchObject({ _tag: "claimed", owner: "owner-2", attempt: 2 })
  })

  it("allows immediate retry after failure but not completion by the wrong owner", async () => {
    await store.claim({ ...base, owner: "owner-1", now: t0 })
    expect(
      await store.complete({
        channel: "wechat",
        messageId: "msg-1",
        owner: "wrong-owner",
        responseStatus: 200,
        responseBody: { reply: "nope" },
      }),
    ).toBe(false)
    expect(
      await store.fail({ channel: "wechat", messageId: "msg-1", owner: "owner-1", now: t0 }),
    ).toBe(true)
    expect(
      await store.fail({ channel: "wechat", messageId: "msg-1", owner: "owner-1", now: t0 }),
    ).toBe(false)
    expect(await store.claim({ ...base, owner: "owner-2", now: t0 })).toMatchObject({
      _tag: "claimed",
      attempt: 2,
    })
  })

  it("never replaces the request hash on failed or expired retries", async () => {
    await store.claim({ ...base, owner: "owner-1", now: t0 })
    await store.fail({ channel: "wechat", messageId: "msg-1", owner: "owner-1", now: t0 })
    expect(
      await store.claim({
        ...base,
        requestHash: "hash-different",
        conversationId: "c2",
        owner: "attacker",
        now: t0,
      }),
    ).toMatchObject({ _tag: "conflict", requestHash: "hash-1" })

    expect(await store.claim({ ...base, owner: "owner-2", now: t0 })).toMatchObject({
      _tag: "claimed",
      attempt: 2,
    })
    expect(
      await store.claim({
        ...base,
        requestHash: "hash-different",
        owner: "owner-3",
        now: new Date(t0.getTime() + 61_000),
      }),
    ).toMatchObject({ _tag: "conflict", requestHash: "hash-1" })
  })

  it("heartbeats only while the caller owns the processing receipt", async () => {
    await store.claim({ ...base, owner: "owner-1", now: t0 })
    expect(
      await store.heartbeat({
        channel: "wechat",
        messageId: "msg-1",
        owner: "owner-2",
        leaseMs: 60_000,
      }),
    ).toBe(false)
    expect(
      await store.heartbeat({
        channel: "wechat",
        messageId: "msg-1",
        owner: "owner-1",
        leaseMs: 60_000,
        now: t0,
      }),
    ).toBe(true)
  })

  it("scopes message ids by channel", async () => {
    expect(await store.claim({ ...base, owner: "owner-1", now: t0 })).toMatchObject({
      _tag: "claimed",
    })
    expect(await store.claim({ ...base, channel: "api", owner: "owner-2", now: t0 })).toMatchObject(
      { _tag: "claimed" },
    )
  })
})

import { describe, expect, it } from "vitest"
import { inboundFromIlinkMsg, SESSION_EXPIRED_ERRCODE } from "@butler/adapters"
import { parseIlinkPollerConfig } from "./ilink-config.js"
import { resetInboundOrdering } from "./inbound-ordering.js"
import { runIlinkPollCycle, type IlinkPollState } from "./ilink-poller.js"

describe("parseIlinkPollerConfig", () => {
  it("stays off unless BUTLER_V5_ILINK_ENABLED is set", () => {
    const parsed = parseIlinkPollerConfig({ WECHAT_TOKEN: "tok" })
    expect(parsed.ok).toBe(false)
  })

  it("requires WECHAT_TOKEN when enabled", () => {
    const parsed = parseIlinkPollerConfig({ BUTLER_V5_ILINK_ENABLED: "1" })
    expect(parsed.ok).toBe(false)
  })

  it("reads WECHAT_BASE_URL and default inbound URL", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      WECHAT_BASE_URL: "http://127.0.0.1:9999",
      PORT: "3000",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.baseUrl).toBe("http://127.0.0.1:9999")
    expect(parsed.value.inboundUrl).toBe("http://127.0.0.1:3000/v1/wechat/inbound")
    expect(parsed.value.token).toBe("tok")
    expect(parsed.value.cdnBaseUrl).toContain("novac2c")
    expect(parsed.value.mediaCacheDir).toContain(".butler")
  })

  it("parses allowlist policy and owner id", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      WECHAT_DM_POLICY: "allowlist",
      WECHAT_ALLOWED_USERS: "u-a,u-b",
      BUTLER_OWNER_WECHAT_ID: "u-owner",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.dmPolicy).toBe("allowlist")
    expect(parsed.value.allowedUserIds).toEqual(["u-a", "u-b", "u-owner"])
    expect(parsed.value.dropGroups).toBe(true)
  })

  // D57 audit #1 F-02 — supplement untested branches of ilink-config.ts.
  it("falls back to ILINK_BASE_URL when WECHAT_BASE_URL unset", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      ILINK_BASE_URL: "http://ilink-fallback:9999",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.baseUrl).toBe("http://ilink-fallback:9999")
  })

  it("sets dropGroups=false when WECHAT_GROUP_POLICY=open", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      WECHAT_GROUP_POLICY: "open",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.dropGroups).toBe(false)
  })

  it("falls back numeric defaults when env is non-finite", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      BUTLER_V5_ILINK_LONG_POLL_MS: "not-a-number",
      BUTLER_V5_ILINK_EMPTY_DELAY_MS: "abc",
      WECHAT_MEDIA_MAX_BYTES: "0",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.longPollTimeoutMs).toBe(35_000)
    expect(parsed.value.emptyPollDelayMs).toBe(250)
    expect(parsed.value.mediaMaxBytes).toBe(8 * 1024 * 1024)
  })

  it("respects BUTLER_V5_ILINK_SYNC_BUF_PATH override", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      BUTLER_V5_ILINK_SYNC_BUF_PATH: "/tmp/custom-ilink-sync.json",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.syncBufPath).toBe("/tmp/custom-ilink-sync.json")
  })

  it("coerces unknown dmPolicy to 'open' (defensive default)", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      WECHAT_DM_POLICY: "  GIBBERISH  ",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.dmPolicy).toBe("open")
  })
})

describe("runIlinkPollCycle", () => {
  it("forwards text to inbound and sendmessage", async () => {
    const inboundCalls: unknown[] = []
    const sendCalls: unknown[] = []
    const state: IlinkPollState = { syncBuf: "", seenIds: new Set() }
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "b2",
            msgs: [
              {
                msg_id: "m1",
                from_user_id: "u-wx",
                context_token: "ct",
                item_list: [{ type: "text", text_item: { content: "喝茶" } }],
              },
            ],
          },
        }),
        postInbound: async (input) => {
          inboundCalls.push(input)
          return { ok: true, value: "好的，喝茶" }
        },
        sendMessage: async (input) => {
          sendCalls.push(input)
          return { ok: true, value: {} }
        },
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
      },
      state,
    )
    expect(stats).toEqual({
      processed: 1,
      sent: 1,
      skipped: 0,
      expired: false,
      empty: false,
    })
    expect(state.syncBuf).toBe("b2")
    expect(inboundCalls).toEqual([{ fromUserId: "u-wx", content: "喝茶", messageId: "m1" }])
    expect(sendCalls).toEqual([{ to: "u-wx", text: "好的，喝茶", contextToken: "ct" }])
    expect(inboundFromIlinkMsg(undefined)).toBeUndefined()
  })

  it("重试临时失败的回复发送", async () => {
    let attempts = 0
    const sleeps: number[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "b3",
            msgs: [
              {
                msg_id: "m-retry",
                from_user_id: "u-wx",
                item_list: [{ type: "text", text_item: { content: "在吗" } }],
              },
            ],
          },
        }),
        postInbound: async () => ({ ok: true, value: "在的" }),
        sendMessage: async () => {
          attempts += 1
          return attempts < 3
            ? { ok: false, reason: "HTTP 503" }
            : { ok: true, value: {} }
        },
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.sent).toBe(1)
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([500, 1500])
  })

  it("持续失败时记录并继续轮询", async () => {
    const logs: string[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "b4",
            msgs: [
              {
                msg_id: "m-fail",
                from_user_id: "u-wx",
                item_list: [{ type: "text", text_item: { content: "在吗" } }],
              },
            ],
          },
        }),
        postInbound: async () => ({ ok: true, value: "在的" }),
        sendMessage: async () => ({ ok: false, reason: "HTTP 503" }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        log: (msg) => logs.push(msg),
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.sent).toBe(0)
    expect(stats.processed).toBe(1)
    expect(logs.some((line) => line.includes("send failed after retries"))).toBe(true)
  })

  it("skips a message that arrives out of order", async () => {
    resetInboundOrdering()
    const inboundCalls: unknown[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            msgs: [
              {
                msg_id: "new",
                from_user_id: "u-order",
                create_time: 2_000,
                item_list: [{ type: "text", text_item: { content: "新消息" } }],
              },
              {
                msg_id: "old",
                from_user_id: "u-order",
                create_time: 1_000,
                item_list: [{ type: "text", text_item: { content: "旧消息" } }],
              },
            ],
          },
        }),
        postInbound: async (input) => {
          inboundCalls.push(input)
          return { ok: true, value: "好的" }
        },
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
      },
      { syncBuf: "", seenIds: new Set() },
    )

    expect(stats).toMatchObject({ processed: 1, sent: 1, skipped: 1 })
    expect(inboundCalls).toEqual([{ fromUserId: "u-order", content: "新消息", messageId: "new" }])
  })

  it("skips the bot's own account id and empty polls", async () => {
    const state: IlinkPollState = { syncBuf: "a", seenIds: new Set() }
    const empty = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: { ret: 0, msgs: [], get_updates_buf: "a" },
        }),
        postInbound: async () => ({ ok: true, value: "x" }),
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
      },
      state,
    )
    expect(empty.empty).toBe(true)

    const skipped = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            msgs: [
              {
                msg_id: "m2",
                from_user_id: "bot-self",
                item_list: [{ type: "text", text_item: { content: "echo" } }],
              },
            ],
          },
        }),
        postInbound: async () => ({ ok: true, value: "x" }),
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
      },
      state,
    )
    expect(skipped.processed).toBe(0)
    expect(skipped.skipped).toBe(1)
  })

  it("sleeps on session expired", async () => {
    let slept = 0
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: { ret: SESSION_EXPIRED_ERRCODE, errcode: SESSION_EXPIRED_ERRCODE },
        }),
        postInbound: async () => ({ ok: true, value: "x" }),
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 7,
        sleep: async (ms) => {
          slept = ms
        },
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.expired).toBe(true)
    expect(slept).toBe(7)
  })

  it("drops group chats and allowlist misses", async () => {
    const inboundCalls: string[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            msgs: [
              {
                msg_id: "g1",
                from_user_id: "u-friend",
                room_id: "room-9",
                item_list: [{ type: "text", text_item: { content: "群消息" } }],
              },
              {
                msg_id: "d1",
                from_user_id: "u-stranger",
                item_list: [{ type: "text", text_item: { content: "私聊" } }],
              },
              {
                msg_id: "d2",
                from_user_id: "u-owner",
                item_list: [{ type: "text", text_item: { content: "主人" } }],
              },
            ],
          },
        }),
        postInbound: async (input) => {
          inboundCalls.push(input.fromUserId)
          return { ok: true, value: "ok" }
        },
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        dmPolicy: "allowlist",
        allowedUserIds: ["u-owner"],
        dropGroups: true,
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.processed).toBe(1)
    expect(stats.skipped).toBe(2)
    expect(inboundCalls).toEqual(["u-owner"])
  })

  it("forwards enriched image content to inbound", async () => {
    const inboundCalls: string[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            msgs: [
              {
                msg_id: "img-1",
                from_user_id: "u-wx",
                item_list: [
                  {
                    type: 2,
                    image_item: {
                      media: { full_url: "https://novac2c.cdn.wechat.qq.com/c2c/x.bin" },
                    },
                  },
                ],
              },
            ],
          },
        }),
        postInbound: async (input) => {
          inboundCalls.push(input.content)
          return { ok: true, value: "看到了" }
        },
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        enrichInbound: async () => "收到图片，已保存到 /tmp/ilink-media/x.jpg",
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.processed).toBe(1)
    expect(inboundCalls[0]).toContain("/tmp/ilink-media/x.jpg")
  })

  it("persists the new cursor so a reconnect resumes instead of replaying (断线重连)", async () => {
    const persisted: string[] = []
    const state: IlinkPollState = { syncBuf: "cursor-old", seenIds: new Set() }
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async (syncBuf) => {
          // The cycle must poll from the cursor it was given.
          expect(syncBuf).toBe("cursor-old")
          return { ok: true, value: { ret: 0, get_updates_buf: "cursor-new", msgs: [] } }
        },
        postInbound: async () => ({ ok: true, value: "x" }),
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        persistSyncBuf: (buf) => persisted.push(buf),
      },
      state,
    )
    expect(stats.empty).toBe(true)
    expect(state.syncBuf).toBe("cursor-new")
    expect(persisted).toEqual(["cursor-new"])
  })

  it("drops a redelivered message id without posting it twice (重投)", async () => {
    const posted: string[] = []
    const state: IlinkPollState = { syncBuf: "b1", seenIds: new Set() }
    const deps = {
      getUpdates: async () => ({
        ok: true,
        value: {
          ret: 0,
          get_updates_buf: "b2",
          msgs: [
            {
              msg_id: "m-dup",
              from_user_id: "u-wx",
              item_list: [{ type: "text", text_item: { content: "同一条" } }],
            },
            {
              msg_id: "m-dup",
              from_user_id: "u-wx",
              item_list: [{ type: "text", text_item: { content: "同一条" } }],
            },
          ],
        },
      }),
      postInbound: async (input: { messageId: string }) => {
        posted.push(input.messageId)
        return { ok: true as const, value: "好" }
      },
      sendMessage: async () => ({ ok: true as const, value: {} }),
      accountId: "bot-self",
      emptyPollDelayMs: 0,
      sessionExpiredSleepMs: 0,
      sleep: async () => undefined,
    }
    const first = await runIlinkPollCycle(deps, state)
    expect(first.processed).toBe(1)
    expect(first.skipped).toBe(1)
    expect(posted).toEqual(["m-dup"])

    // Next cycle redelivers the same id: still dropped, cursor still advances.
    const second = await runIlinkPollCycle(deps, state)
    expect(second.processed).toBe(0)
    expect(second.skipped).toBe(2)
    expect(posted).toEqual(["m-dup"])
    expect(state.syncBuf).toBe("b2")
  })
})

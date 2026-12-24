import { describe, expect, it } from "vitest"
import { inboundFromIlinkMsg, SESSION_EXPIRED_ERRCODE } from "@butler/adapters"
import { parseIlinkPollerConfig } from "./ilink-config.js"
import { resetInboundOrdering } from "./inbound-ordering.js"
import {
  runIlinkPollCycle,
  startIlinkPollerIfEnabled,
  type IlinkPollState,
} from "./ilink-poller.js"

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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
      WECHAT_DM_POLICY: "allowlist",
      WECHAT_ALLOWED_USERS: "u-a,u-b",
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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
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
      BUTLER_OWNER_WECHAT_ID: "u-owner",
      BUTLER_V5_ILINK_SYNC_BUF_PATH: "/tmp/custom-ilink-sync.json",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.syncBufPath).toBe("/tmp/custom-ilink-sync.json")
  })

  it("persists the next cursor only after the inbound batch finishes", async () => {
    let resolveInbound: ((result: { ok: true; value: string }) => void) | undefined
    let inboundCalls = 0
    const saved: string[] = []
    const state: IlinkPollState = { syncBuf: "", seenIds: new Set() }
    const cycle = runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "next-after-processing",
            msgs: [
              {
                msg_id: "m-cursor-crash",
                from_user_id: "u-owner",
                create_time: 1,
                item_list: [{ type: "text", text_item: { content: "hello" } }],
              },
            ],
          },
        }),
        postInbound: () => {
          inboundCalls += 1
          return new Promise((resolve) => {
            resolveInbound = resolve
          })
        },
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        dmPolicy: "allowlist",
        allowedUserIds: ["u-owner"],
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        persistSyncBuf: (buf) => saved.push(buf),
      },
      state,
    )
    await vi.waitFor(() => expect(inboundCalls).toBe(1))
    expect(saved).toEqual([])
    resolveInbound?.({ ok: true, value: "ok" })
    await cycle
    expect(saved).toEqual(["next-after-processing"])
    expect(state.syncBuf).toBe("next-after-processing")
  })

  it("defaults to allowlist and requires at least one owner/allowed user", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
    })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.reason).toContain("requires BUTLER_OWNER_WECHAT_ID")
  })

  it("accepts explicit open and disabled policies without an owner", () => {
    for (const policy of ["open", "disabled"]) {
      const parsed = parseIlinkPollerConfig({
        BUTLER_V5_ILINK_ENABLED: "1",
        WECHAT_TOKEN: "tok",
        WECHAT_DM_POLICY: policy,
      })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.value.dmPolicy).toBe(policy)
    }
  })

  it("does not start when enabled but owner allowlist is empty", () => {
    expect(() =>
      startIlinkPollerIfEnabled({
        BUTLER_V5_ILINK_ENABLED: "1",
        WECHAT_TOKEN: "tok",
      }),
    ).toThrow(/invalid WeChat configuration.*requires BUTLER_OWNER_WECHAT_ID/)
  })

  it("rejects unknown dmPolicy instead of silently opening all senders", () => {
    const parsed = parseIlinkPollerConfig({
      BUTLER_V5_ILINK_ENABLED: "1",
      WECHAT_TOKEN: "tok",
      BUTLER_OWNER_WECHAT_ID: "u-owner",
      WECHAT_DM_POLICY: "  GIBBERISH  ",
    })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.reason).toContain("Invalid WECHAT_DM_POLICY")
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
        dmPolicy: "open",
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
    expect(sendCalls).toHaveLength(1)
    expect(sendCalls[0]).toMatchObject({
      to: "u-wx",
      text: "好的，喝茶",
      contextToken: "ct",
    })
    expect(sendCalls[0]?.clientId).toMatch(/^v5r-[a-f0-9]{32}$/)
    expect(inboundFromIlinkMsg(undefined)).toBeUndefined()
  })

  it("重试临时失败的回复发送", async () => {
    let attempts = 0
    const clientIds: (string | undefined)[] = []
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
        sendMessage: async (input) => {
          attempts += 1
          clientIds.push(input.clientId)
          return attempts < 3 ? { ok: false, reason: "HTTP 503" } : { ok: true, value: {} }
        },
        accountId: "bot-self",
        dmPolicy: "open",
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
    expect(clientIds).toHaveLength(3)
    expect(new Set(clientIds).size).toBe(1)
    expect(clientIds[0]).toMatch(/^v5r-[a-f0-9]{32}$/)
    expect(sleeps).toEqual([500, 1500])
  })

  it("长回复按微信分条上限顺序分发多条消息", async () => {
    resetInboundOrdering()
    const lines = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 行长文本内容测试。`)
    const longReply = lines.join("\n")
    const sendCalls: { readonly text?: string; readonly clientId?: string }[] = []
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "b-long",
            msgs: [
              {
                msg_id: "m-long",
                from_user_id: "u-wx",
                item_list: [{ type: "text", text_item: { content: "详情" } }],
              },
            ],
          },
        }),
        postInbound: async () => ({ ok: true, value: longReply }),
        sendMessage: async (input) => {
          sendCalls.push(input)
          return { ok: true, value: {} }
        },
        accountId: "bot-self",
        dmPolicy: "open",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.sent).toBe(1)
    expect(sendCalls.length).toBeGreaterThan(1)
    for (const call of sendCalls) {
      expect((call.text ?? "").length).toBeLessThanOrEqual(1800)
    }
    // 行边界分段：按换行拼回必须与原文完全一致（表格行不粘连）。
    expect(sendCalls.map((call) => call.text ?? "").join("\n")).toBe(longReply)
    const clientIds = sendCalls.map((call) => call.clientId ?? "")
    expect(new Set(clientIds).size).toBe(clientIds.length)
    expect(clientIds[0]).toMatch(/-p1$/)
    expect(clientIds[clientIds.length - 1]).toMatch(/-p\d+$/)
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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
        dmPolicy: "open",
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

  it("forwards structured image attachments from enrichInbound to the inbound API", async () => {
    const inboundCalls: {
      content: string
      attachments?: readonly { id: string; mimeType?: string; name?: string }[]
    }[] = []
    let enrichedFor: string | undefined
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "b-img",
            msgs: [
              {
                msg_id: "img-2",
                from_user_id: "u-wx",
                item_list: [
                  {
                    type: 2,
                    image_item: {
                      media: { full_url: "https://novac2c.cdn.wechat.qq.com/c2c/y.bin" },
                    },
                  },
                ],
              },
            ],
          },
        }),
        postInbound: async (input) => {
          inboundCalls.push(input)
          return { ok: true, value: "看到了" }
        },
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "bot-self",
        dmPolicy: "open",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        enrichInbound: async (_msg, _content, fromUserId) => {
          enrichedFor = fromUserId
          return {
            text: "[图片] photo.png attachmentId=att-9",
            attachments: [{ id: "att-9", mimeType: "image/png", name: "photo.png" }],
          }
        },
      },
      { syncBuf: "", seenIds: new Set() },
    )
    expect(stats.processed).toBe(1)
    expect(enrichedFor).toBe("u-wx")
    expect(inboundCalls).toEqual([
      {
        fromUserId: "u-wx",
        content: "[图片] photo.png attachmentId=att-9",
        messageId: "img-2",
        attachments: [{ id: "att-9", mimeType: "image/png", name: "photo.png" }],
      },
    ])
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
        dmPolicy: "open",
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

  it("does not advance or persist the cursor after a retryable inbound failure", async () => {
    const persisted: string[] = []
    const posted: string[] = []
    const state: IlinkPollState = { syncBuf: "cursor-old", seenIds: new Set() }
    const message = {
      msg_id: "m-retry",
      from_user_id: "u-wx",
      item_list: [{ type: "text", text_item: { content: "hello" } }],
    }
    const deps = {
      getUpdates: async () => ({
        ok: true,
        value: { ret: 0, get_updates_buf: "cursor-new", msgs: [message] },
      }),
      postInbound: async () => {
        posted.push("called")
        return posted.length === 1
          ? { ok: false as const, reason: "inbound HTTP 503: unavailable" }
          : { ok: true as const, value: "reply" }
      },
      sendMessage: async () => ({ ok: true as const, value: {} }),
      accountId: "",
      dmPolicy: "open" as const,
      emptyPollDelayMs: 0,
      sessionExpiredSleepMs: 0,
      sleep: async () => undefined,
      persistSyncBuf: (buf: string) => persisted.push(buf),
    }
    const failed = await runIlinkPollCycle(deps, state)
    expect(failed.retryPending).toBe(true)
    expect(state.syncBuf).toBe("cursor-old")
    expect(state.seenIds.has("m-retry")).toBe(false)
    expect(persisted).toEqual([])

    const succeeded = await runIlinkPollCycle(deps, state)
    expect(succeeded.retryPending).toBeUndefined()
    expect(posted).toHaveLength(2)
    expect(state.syncBuf).toBe("cursor-new")
    expect(persisted).toEqual(["cursor-new"])
  })

  it("does not block the batch forever on a permanent 4xx conflict", async () => {
    const persisted: string[] = []
    const state: IlinkPollState = { syncBuf: "cursor-old", seenIds: new Set() }
    const stats = await runIlinkPollCycle(
      {
        getUpdates: async () => ({
          ok: true,
          value: {
            ret: 0,
            get_updates_buf: "cursor-new",
            msgs: [
              {
                msg_id: "m-conflict",
                from_user_id: "u-wx",
                item_list: [{ type: "text", text_item: { content: "changed" } }],
              },
            ],
          },
        }),
        postInbound: async () => ({
          ok: false,
          reason: 'inbound HTTP 409: {"code":"message_id_conflict"}',
        }),
        sendMessage: async () => ({ ok: true, value: {} }),
        accountId: "",
        dmPolicy: "open",
        emptyPollDelayMs: 0,
        sessionExpiredSleepMs: 0,
        sleep: async () => undefined,
        persistSyncBuf: (buf) => persisted.push(buf),
      },
      state,
    )
    expect(stats.retryPending).toBeUndefined()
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
      dmPolicy: "open" as const,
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

/**
 * 渠道层 CI 锚点 3/3：fixture 语料走完「入站归一化 → 轮询 → 出站协议」整条链路。
 *
 * 前两个锚点分别锁住协议边界与请求体翻译；这里锁的是渠道层的编排语义：
 * 群消息丢弃、DM 放行、幂等 id、回复拆成文本 + 附件。任何一环把协议类别
 * 弄丢（例如媒体标签被当纯文本、群消息被误放行）都会在这里失败。
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CHANNEL_PROTOCOL_VERSION } from "@butler/ports/core/channel-message.js"
import type { ChannelOutboundMedia } from "@butler/ports/core/channel-message.js"
import { runIlinkPollCycle, type IlinkCycleDeps, type IlinkPollState } from "./ilink-poller.js"
import { resetInboundOrdering } from "./inbound-ordering.js"
import { parseChannelOutboundMedia, toChannelOutboundMessages } from "./channel-outbound-media.js"

type InboundFixture = {
  readonly name: string
  readonly expect: {
    readonly ok: boolean
    readonly kind?: string
    readonly text?: string
    readonly scope?: string
  }
  readonly msg: unknown
}

const FIXTURE_DIR = join(process.cwd(), "tests/fixtures/wechat/ilink-inbound")

function loadFixtures(): readonly InboundFixture[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as InboundFixture)
}

type PostedInbound = {
  readonly fromUserId: string
  readonly content: string
  readonly messageId: string
}

function makeDeps(input: {
  readonly msg: unknown
  readonly postInbound: IlinkCycleDeps["postInbound"]
  readonly sendMessage?: IlinkCycleDeps["sendMessage"]
}): IlinkCycleDeps {
  return {
    getUpdates: async () => ({
      ok: true,
      value: { ret: 0, get_updates_buf: "cursor-next", msgs: [input.msg] },
    }),
    postInbound: input.postInbound,
    sendMessage: input.sendMessage ?? (async () => ({ ok: true, value: {} })),
    accountId: "bot-self",
    dmPolicy: "open",
    emptyPollDelayMs: 0,
    sessionExpiredSleepMs: 0,
    sleep: async () => undefined,
  }
}

function emptyState(): IlinkPollState {
  return { syncBuf: "", seenIds: new Set() }
}

describe("入站 fixture → 轮询编排", () => {
  const fixtures = loadFixtures()

  for (const fixture of fixtures) {
    it(`${fixture.name}：按协议类别放行或丢弃`, async () => {
      resetInboundOrdering()
      const posted: PostedInbound[] = []
      const stats = await runIlinkPollCycle(
        makeDeps({
          msg: fixture.msg,
          postInbound: async (input) => {
            posted.push(input)
            return { ok: true, value: "收到" }
          },
        }),
        emptyState(),
      )

      if (!fixture.expect.ok) {
        expect({
          processed: stats.processed,
          skipped: stats.skipped,
          posted: posted.length,
        }).toEqual({ processed: 0, skipped: 1, posted: 0 })
        return
      }
      if (fixture.expect.scope === "group") {
        // 默认 groupPolicy=drop：群消息不进管家链路。
        expect({
          processed: stats.processed,
          skipped: stats.skipped,
          posted: posted.length,
        }).toEqual({ processed: 0, skipped: 1, posted: 0 })
        return
      }
      expect(stats.processed).toBe(1)
      expect(stats.sent).toBe(1)
      expect(posted).toHaveLength(1)
      expect(posted[0]?.fromUserId.length).toBeGreaterThan(0)
      expect(posted[0]?.messageId.length).toBeGreaterThan(0)
      if (fixture.expect.text !== undefined) {
        expect(posted[0]?.content).toBe(fixture.expect.text)
      }
    })
  }
})

describe("出站协议 → iLink 回复编排", () => {
  const textFixture = { kind: "text", text: "在吗" }

  it("回复里的媒体标签在开关打开时拆成「文本 + reply-media」", async () => {
    resetInboundOrdering()
    const sentText: string[] = []
    const sentMedia: ChannelOutboundMedia[] = []
    const stats = await runIlinkPollCycle(
      {
        ...makeDeps({
          msg: {
            msg_id: "m-out-media",
            from_user_id: "u-wx",
            item_list: [{ type: "text", text_item: { content: textFixture.text } }],
          },
          postInbound: async () => ({
            ok: true,
            value: "图在这里\n[[media:/tmp/chart.png]]\n[[media:/tmp/report.pdf]]",
          }),
          sendMessage: async (input) => {
            sentText.push(input.text)
            return { ok: true, value: {} }
          },
        }),
        outboundMediaEnabled: true,
        sendMedia: async ({ media }) => {
          sentMedia.push(media)
          return { ok: true, value: {} }
        },
      },
      emptyState(),
    )

    expect(stats.sent).toBe(1)
    expect(sentText).toEqual(["图在这里"])
    expect(sentMedia).toEqual([
      { kind: "image", path: "/tmp/chart.png", name: "chart.png" },
      { kind: "file", path: "/tmp/report.pdf", name: "report.pdf" },
    ])
  })

  it("开关关闭时保留原始标签，行为与纯文本一致（向后兼容）", async () => {
    resetInboundOrdering()
    const sentText: string[] = []
    await runIlinkPollCycle(
      makeDeps({
        msg: {
          msg_id: "m-out-legacy",
          from_user_id: "u-wx",
          item_list: [{ type: "text", text_item: { content: textFixture.text } }],
        },
        postInbound: async () => ({ ok: true, value: "见图 [[media:/tmp/chart.png]]" }),
        sendMessage: async (input) => {
          sentText.push(input.text)
          return { ok: true, value: {} }
        },
      }),
      emptyState(),
    )
    expect(sentText).toEqual(["见图 [[media:/tmp/chart.png]]"])
  })

  it("只有附件且发送全部失败时补一条人读通知", async () => {
    resetInboundOrdering()
    const sentText: string[] = []
    await runIlinkPollCycle(
      {
        ...makeDeps({
          msg: {
            msg_id: "m-out-fail",
            from_user_id: "u-wx",
            item_list: [{ type: "text", text_item: { content: textFixture.text } }],
          },
          postInbound: async () => ({ ok: true, value: "[[media:/tmp/chart.png]]" }),
          sendMessage: async (input) => {
            sentText.push(input.text)
            return { ok: true, value: {} }
          },
        }),
        outboundMediaEnabled: true,
        sendMedia: async () => ({ ok: false, reason: "CDN upload HTTP 502" }),
      },
      emptyState(),
    )
    expect(sentText).toEqual(["附件发送失败，请稍后重试。"])
  })

  it("空回复不产生空文本消息，也不计入已发送", async () => {
    resetInboundOrdering()
    const sentText: string[] = []
    const stats = await runIlinkPollCycle(
      makeDeps({
        msg: {
          msg_id: "m-out-empty",
          from_user_id: "u-wx",
          item_list: [{ type: "text", text_item: { content: textFixture.text } }],
        },
        postInbound: async () => ({ ok: true, value: "   " }),
        sendMessage: async (input) => {
          sentText.push(input.text)
          return { ok: true, value: {} }
        },
      }),
      emptyState(),
    )
    expect(sentText).toEqual([])
    expect(stats.sent).toBe(0)
    expect(stats.processed).toBe(1)
  })
})

describe("回复标签 → 出站协议消息", () => {
  it("纯文本只产出一条 reply-text", () => {
    const result = toChannelOutboundMessages(parseChannelOutboundMedia("已改好 README"))
    expect(result).toEqual([
      { protocol: CHANNEL_PROTOCOL_VERSION, kind: "reply-text", text: "已改好 README" },
    ])
  })

  it("文本 + 重复媒体标签：标签剥离、路径去重、顺序固定为先文本后附件", () => {
    const result = toChannelOutboundMessages(
      parseChannelOutboundMedia(
        "产物在下面\n[[media:/tmp/a.png]]\n[[media:/tmp/b.pdf]]\n[[media:/tmp/a.png]]",
      ),
    )
    expect(result.map((message) => message.kind)).toEqual([
      "reply-text",
      "reply-media",
      "reply-media",
    ])
    expect(result[0]).toEqual({
      protocol: CHANNEL_PROTOCOL_VERSION,
      kind: "reply-text",
      text: "产物在下面",
    })
    expect(result.slice(1)).toEqual([
      {
        protocol: CHANNEL_PROTOCOL_VERSION,
        kind: "reply-media",
        text: "",
        media: { kind: "image", path: "/tmp/a.png", name: "a.png" },
      },
      {
        protocol: CHANNEL_PROTOCOL_VERSION,
        kind: "reply-media",
        text: "",
        media: { kind: "file", path: "/tmp/b.pdf", name: "b.pdf" },
      },
    ])
  })

  it("没有可发送内容时显式给出 noop", () => {
    const result = toChannelOutboundMessages(parseChannelOutboundMedia("   \n  "))
    expect(result).toEqual([
      { protocol: CHANNEL_PROTOCOL_VERSION, kind: "noop", reason: "empty reply" },
    ])
  })
})

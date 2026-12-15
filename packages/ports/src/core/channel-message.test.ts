/**
 * 渠道层 CI 锚点 0/3：协议 v1 自身的封闭性。
 *
 * 这里不测实现，只测「协议允许什么、不允许什么」：任何类别缺失校验或
 * 语义边界（媒体必须带 media、event 必须带 eventName、出站媒体只有
 * image/file）被放松，CI 立刻失败。
 */
import { describe, expect, it } from "vitest"
import {
  CHANNEL_INBOUND_KINDS,
  CHANNEL_OUTBOUND_KINDS,
  CHANNEL_PROTOCOL_VERSION,
  channelCapabilityViolations,
  channelInboundViolations,
  channelOutboundViolations,
  classifyChannelInboundText,
  isChannelInboundKind,
  isChannelOutboundKind,
  type ChannelCapabilities,
  type ChannelInboundMessage,
  type ChannelOutboundMessage,
} from "./channel-message.js"

const validText: ChannelInboundMessage = {
  protocol: CHANNEL_PROTOCOL_VERSION,
  channelKind: "wechat",
  kind: "text",
  messageId: "m-1",
  fromUserId: "wxid_owner",
  conversationId: "wxid_owner",
  scope: "dm",
  text: "帮我看看这个报错",
}

const validImage: ChannelInboundMessage = {
  protocol: CHANNEL_PROTOCOL_VERSION,
  channelKind: "wechat",
  kind: "image",
  messageId: "m-2",
  fromUserId: "wxid_owner",
  conversationId: "wxid_owner",
  scope: "dm",
  text: "",
  media: { kind: "image", fileName: "shot.png" },
}

describe("渠道消息协议 v1 的入站边界", () => {
  it("合法的文本/图片消息没有协议违规", () => {
    expect(channelInboundViolations(validText)).toEqual([])
    expect(channelInboundViolations(validImage)).toEqual([])
  })

  it("媒体类别必须带 media，且 media.kind 与 kind 一致", () => {
    const { media: _dropped, ...withoutMedia } = validImage
    const missingMedia = channelInboundViolations(withoutMedia)
    expect(missingMedia).toContain("kind image requires media")
    const mismatched = channelInboundViolations({
      ...validImage,
      media: { kind: "file" },
    })
    expect(mismatched).toContain("media.kind file must equal kind image")
    const textWithMedia = channelInboundViolations({ ...validText, media: { kind: "image" } })
    expect(textWithMedia).toContain("kind text must not carry media")
  })

  it("event 必须带已知 eventName，其他类别不许带", () => {
    const event = channelInboundViolations({
      ...validText,
      kind: "event",
      eventName: "approval",
    })
    expect(event).toEqual([])
    const unknownEvent = channelInboundViolations({
      ...validText,
      kind: "event",
      eventName: "not-a-thing" as unknown as ChannelInboundMessage["eventName"],
    })
    expect(unknownEvent).toContain("kind event requires a known eventName")
    const textWithEvent = channelInboundViolations({ ...validText, eventName: "approval" })
    expect(textWithEvent).toContain("kind text must not carry eventName")
  })

  it("text/command 的正文不允许空白，媒体类别允许空正文", () => {
    expect(channelInboundViolations({ ...validText, text: "  " })).toContain(
      "kind text requires non-blank text",
    )
    expect(channelInboundViolations({ ...validImage, text: "" })).toEqual([])
  })

  it("斜杠命令与普通文本的边界只由前缀决定", () => {
    expect(classifyChannelInboundText("/待办")).toBe("command")
    expect(classifyChannelInboundText("  /run tests")).toBe("command")
    expect(classifyChannelInboundText("请执行 /待办")).toBe("text")
    expect(classifyChannelInboundText("/ 不是命令")).toBe("text")
    expect(classifyChannelInboundText("https://example.com/a/b")).toBe("text")
  })

  it("类别守卫拒绝协议外的取值", () => {
    for (const kind of CHANNEL_INBOUND_KINDS) expect(isChannelInboundKind(kind)).toBe(true)
    for (const bad of ["sticker", "location", "link", "", "TEXT"]) {
      expect(isChannelInboundKind(bad)).toBe(false)
    }
  })
})

describe("渠道消息协议 v1 的出站边界", () => {
  it("reply-text 必须非空；reply-media 只允许 image/file", () => {
    const text: ChannelOutboundMessage = {
      protocol: CHANNEL_PROTOCOL_VERSION,
      kind: "reply-text",
      text: "已改好",
    }
    expect(channelOutboundViolations(text)).toEqual([])
    expect(
      channelOutboundViolations({
        protocol: CHANNEL_PROTOCOL_VERSION,
        kind: "reply-text",
        text: " ",
      }),
    ).toContain("kind reply-text requires non-blank text")

    const media: ChannelOutboundMessage = {
      protocol: CHANNEL_PROTOCOL_VERSION,
      kind: "reply-media",
      text: "",
      media: { kind: "file", path: "/tmp/report.pdf", name: "report.pdf" },
    }
    expect(channelOutboundViolations(media)).toEqual([])
    const voiceMedia = channelOutboundViolations({
      ...media,
      media: { kind: "voice" as unknown as "file", path: "/tmp/a.silk", name: "a.silk" },
    })
    expect(voiceMedia).toContain("reply-media requires an image/file media kind")
    const missingPath = channelOutboundViolations({
      ...media,
      media: { kind: "file", path: "", name: "report.pdf" },
    })
    expect(missingPath).toContain("reply-media requires a media path")
  })

  it("noop 必须说明原因，且四类出站都在协议内", () => {
    const noop: ChannelOutboundMessage = {
      protocol: CHANNEL_PROTOCOL_VERSION,
      kind: "noop",
      reason: "empty reply",
    }
    expect(channelOutboundViolations(noop)).toEqual([])
    expect(
      channelOutboundViolations({ protocol: CHANNEL_PROTOCOL_VERSION, kind: "noop", reason: "" }),
    ).toContain("noop requires a reason")
    for (const kind of CHANNEL_OUTBOUND_KINDS) expect(isChannelOutboundKind(kind)).toBe(true)
    expect(isChannelOutboundKind("reply-voice")).toBe(false)
  })
})

describe("渠道能力声明的交叉校验", () => {
  const complete: ChannelCapabilities = {
    channelKind: "wechat",
    inbound: ["text", "image", "voice", "file", "video", "command"],
    unsupportedInbound: ["event"],
    outbound: ["reply-text", "reply-media", "notice"],
    outboundMedia: ["image", "file"],
    maxTextChars: 3900,
    maxMediaBytes: 1024,
  }

  it("覆盖全集且不重叠时没有违规", () => {
    expect(channelCapabilityViolations(complete)).toEqual([])
  })

  it("漏声明类别会被发现（新增协议类别时渠道不能静默失联）", () => {
    const result = channelCapabilityViolations({ ...complete, inbound: ["text"] })
    expect(result).toContain("inbound kind image is not declared")
    expect(result).toContain("inbound kind voice is not declared")
  })

  it("同类别既算 supported 又算 unsupported 属于违规", () => {
    const result = channelCapabilityViolations({
      ...complete,
      unsupportedInbound: ["event", "text"],
    })
    expect(result).toContain("inbound kind text declared both supported and unsupported")
  })
})

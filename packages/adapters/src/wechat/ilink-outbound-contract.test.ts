/**
 * 渠道层 CI 锚点 2/3：出站协议 → iLink 请求体的 golden。
 *
 * 锁的是「协议类别 → 上游请求体」这条翻译链：reply-text 只能是单条 text
 * item；reply-media 只能走同一套 getuploadurl + CDN + sendmessage，并且
 * image/file 两种媒体分别映射到 ITEM_IMAGE 与 ITEM_FILE。上游字段改动会在
 * 这里暴露，而不是等用户收不到文件。
 */
import { describe, expect, it } from "vitest"
import {
  CHANNEL_OUTBOUND_MEDIA_KINDS,
  CHANNEL_PROTOCOL_VERSION,
  channelOutboundViolations,
  type ChannelOutboundMessage,
} from "@butler/ports/core/channel-message.js"
import {
  buildSendMessageBody,
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_TEXT,
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_IMAGE,
  MSG_STATE_FINISH,
  MSG_TYPE_BOT,
} from "./ilink-protocol.js"
import { sendOutboundMedia } from "./ilink-outbound.js"

const BASE_URL = "https://ilinkai.weixin.qq.com"
const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c"

function makeFakeFetch(): {
  readonly fetchImpl: typeof fetch
  readonly bodies: Record<string, unknown>[]
  readonly urls: string[]
} {
  const bodies: Record<string, unknown>[] = []
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    urls.push(url)
    if (url.includes("getuploadurl")) {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ ret: 0, upload_param: "up-1" }), { status: 200 })
    }
    if (url.includes("/upload?")) {
      return new Response("", { status: 200, headers: { "x-encrypted-param": "enc-1" } })
    }
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response(JSON.stringify({ ret: 0 }), { status: 200 })
  }) as typeof fetch
  return { fetchImpl, bodies, urls }
}

describe("出站协议 → iLink 请求体", () => {
  it("reply-text 映射为单条 text item，且不带媒体字段", () => {
    const outbound: ChannelOutboundMessage = {
      protocol: CHANNEL_PROTOCOL_VERSION,
      kind: "reply-text",
      text: "README 已补好",
    }
    expect(channelOutboundViolations(outbound)).toEqual([])
    const body = JSON.parse(
      buildSendMessageBody({ to: "wxid_owner", text: outbound.text, clientId: "client-1" }),
    ) as Record<string, unknown>
    expect(body).toEqual({
      msg: {
        from_user_id: "",
        to_user_id: "wxid_owner",
        client_id: "client-1",
        message_type: MSG_TYPE_BOT,
        message_state: MSG_STATE_FINISH,
        item_list: [{ type: ITEM_TEXT, text_item: { text: "README 已补好" } }],
      },
      base_info: { channel_version: "3.0.1", bot_agent: "OpenClaw" },
    })
  })

  for (const kind of CHANNEL_OUTBOUND_MEDIA_KINDS) {
    it(`reply-media(${kind}) 走同一套上传+发送，并映射到对应的 item 类型`, async () => {
      const name = kind === "image" ? "chart.png" : "report.pdf"
      const outbound: ChannelOutboundMessage = {
        protocol: CHANNEL_PROTOCOL_VERSION,
        kind: "reply-media",
        text: "",
        media: { kind, path: `/tmp/${name}`, name },
      }
      expect(channelOutboundViolations(outbound)).toEqual([])
      if (outbound.kind !== "reply-media") return

      const { fetchImpl, bodies, urls } = makeFakeFetch()
      const result = await sendOutboundMedia(
        { baseUrl: BASE_URL, token: "token", fetch: fetchImpl },
        {
          to: "wxid_owner",
          fileName: outbound.media.name,
          plaintext: Buffer.from("hello world"),
          cdnBaseUrl: CDN_BASE_URL,
          maxBytes: 1024 * 1024,
          contextToken: "ctx-1",
        },
      )
      expect(result.ok).toBe(true)
      // 顺序锚点：先申请上传地址，再发 CDN，最后 sendmessage。
      expect(urls[0]).toContain("getuploadurl")
      expect(urls[1]).toContain("/upload?")
      expect(urls[2]).toContain("sendmessage")

      const upload = bodies[0] ?? {}
      expect(upload["media_type"]).toBe(kind === "image" ? MEDIA_TYPE_IMAGE : MEDIA_TYPE_FILE)
      expect(upload["to_user_id"]).toBe("wxid_owner")

      const send = bodies[1] ?? {}
      const msg = send["msg"] as Record<string, unknown>
      const item = (msg["item_list"] as Record<string, unknown>[])[0] ?? {}
      expect(msg["message_type"]).toBe(MSG_TYPE_BOT)
      expect(msg["context_token"]).toBe("ctx-1")
      expect(item["type"]).toBe(kind === "image" ? ITEM_IMAGE : ITEM_FILE)
      expect(
        (
          (item[kind === "image" ? "image_item" : "file_item"] as Record<string, unknown>)[
            "media"
          ] as Record<string, unknown>
        )["encrypt_query_param"],
      ).toBe("enc-1")
    })
  }

  it("超过 maxBytes 的附件被拒绝，不会产生任何上游请求", async () => {
    const { fetchImpl, urls } = makeFakeFetch()
    const result = await sendOutboundMedia(
      { baseUrl: BASE_URL, token: "token", fetch: fetchImpl },
      {
        to: "wxid_owner",
        fileName: "big.png",
        plaintext: Buffer.alloc(2048),
        cdnBaseUrl: CDN_BASE_URL,
        maxBytes: 1024,
      },
    )
    expect(result.ok).toBe(false)
    expect(urls).toEqual([])
  })

  it("空文件与空收件人被拒绝，不会产生任何上游请求", async () => {
    const { fetchImpl, urls } = makeFakeFetch()
    const emptyFile = await sendOutboundMedia(
      { baseUrl: BASE_URL, token: "token", fetch: fetchImpl },
      {
        to: "wxid_owner",
        fileName: "empty.png",
        plaintext: Buffer.alloc(0),
        cdnBaseUrl: CDN_BASE_URL,
        maxBytes: 1024,
      },
    )
    const emptyRecipient = await sendOutboundMedia(
      { baseUrl: BASE_URL, token: "token", fetch: fetchImpl },
      {
        to: "  ",
        fileName: "a.png",
        plaintext: Buffer.from("x"),
        cdnBaseUrl: CDN_BASE_URL,
        maxBytes: 1024,
      },
    )
    expect(emptyFile.ok).toBe(false)
    expect(emptyRecipient.ok).toBe(false)
    expect(urls).toEqual([])
  })
})

/**
 * 渠道层 CI 锚点 1/3：iLink 入站报文 → 协议 v1 的归一化契约。
 *
 * 语料放在 `tests/fixtures/wechat/ilink-inbound/*.json`：新增上游形态时先加
 * fixture，再改实现。这样无论适配器怎么重构，`kind`/`scope`/`media` 的映射
 * 结果都被锁死；协议外的新类别会在这里直接失败。
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { normalizeIlinkInbound, WECHAT_CHANNEL_CAPABILITIES } from "./ilink-inbound.js"
import {
  CHANNEL_INBOUND_KINDS,
  CHANNEL_PROTOCOL_VERSION,
  channelCapabilityViolations,
  channelInboundViolations,
} from "@butler/ports/core/channel-message.js"

type InboundFixture = {
  readonly name: string
  readonly note?: string
  readonly expect: {
    readonly ok: boolean
    readonly kind?: string
    readonly text?: string
    readonly scope?: string
    readonly conversationId?: string
    readonly mediaKind?: string
    readonly mediaFileName?: string
    readonly transcript?: string
    readonly syntheticId?: boolean
    readonly reasonIncludes?: string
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

describe("iLink 入站 → 渠道协议 v1", () => {
  const fixtures = loadFixtures()

  it("语料至少覆盖全部入站类别（text/image/voice/file/video/command）", () => {
    const covered = new Set(
      fixtures.filter((fixture) => fixture.expect.ok).map((fixture) => fixture.expect.kind),
    )
    for (const kind of CHANNEL_INBOUND_KINDS) {
      // event 不是 iLink 报文形态（审批回调走 HTTP），语料里不要求。
      if (kind === "event") continue
      expect(covered.has(kind)).toBe(true)
    }
  })

  for (const fixture of fixtures) {
    it(`${fixture.name}：归一化结果符合协议`, () => {
      const result = normalizeIlinkInbound(fixture.msg)
      if (!fixture.expect.ok) {
        expect(result.ok).toBe(false)
        if (result.ok) return
        expect(result.reason).toContain(fixture.expect.reasonIncludes ?? "")
        return
      }
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const inbound = result.value

      // 协议不变量：任何 fixture 都不允许产出协议外的形状。
      expect(channelInboundViolations(inbound)).toEqual([])
      expect(inbound.protocol).toBe(CHANNEL_PROTOCOL_VERSION)
      expect(inbound.channelKind).toBe("wechat")
      expect(inbound.messageId.length).toBeGreaterThan(0)
      expect(inbound.kind).toBe(fixture.expect.kind)
      expect(inbound.scope).toBe(fixture.expect.scope ?? "dm")

      // 能力声明必须覆盖归一化实际产出的类别。
      const declared = [
        ...WECHAT_CHANNEL_CAPABILITIES.inbound,
        ...WECHAT_CHANNEL_CAPABILITIES.unsupportedInbound,
      ]
      expect(declared).toContain(inbound.kind)

      if (fixture.expect.text !== undefined) expect(inbound.text).toBe(fixture.expect.text)
      if (fixture.expect.conversationId !== undefined) {
        expect(inbound.conversationId).toBe(fixture.expect.conversationId)
      }
      if (fixture.expect.mediaKind !== undefined) {
        expect(inbound.media?.kind).toBe(fixture.expect.mediaKind)
      }
      if (fixture.expect.mediaFileName !== undefined) {
        expect(inbound.media?.fileName).toBe(fixture.expect.mediaFileName)
      }
      if (fixture.expect.transcript !== undefined) {
        expect(inbound.media?.transcript).toBe(fixture.expect.transcript)
      }
      if (fixture.expect.syntheticId === true) {
        expect(inbound.messageId.startsWith("ilink-")).toBe(true)
      }
    })
  }

  it("缺消息 id 时合成的 id 在重复投递下保持不变", () => {
    const fixture = fixtures.find((entry) => entry.expect.syntheticId === true)
    expect(fixture).toBeDefined()
    const first = normalizeIlinkInbound(fixture?.msg)
    const second = normalizeIlinkInbound(fixture?.msg)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.value.messageId).toBe(second.value.messageId)
  })
})

describe("微信渠道能力声明", () => {
  it("覆盖协议全集且 supported/unsupported 不重叠", () => {
    expect(channelCapabilityViolations(WECHAT_CHANNEL_CAPABILITIES)).toEqual([])
    const declared = [
      ...WECHAT_CHANNEL_CAPABILITIES.inbound,
      ...WECHAT_CHANNEL_CAPABILITIES.unsupportedInbound,
    ]
    expect([...declared].sort()).toEqual([...CHANNEL_INBOUND_KINDS].sort())
  })

  it("声明了既能收文本/媒体、也能发文本/附件", () => {
    expect(WECHAT_CHANNEL_CAPABILITIES.outbound).toEqual(["reply-text", "reply-media", "notice"])
    expect(WECHAT_CHANNEL_CAPABILITIES.outboundMedia).toEqual(["image", "file"])
  })
})

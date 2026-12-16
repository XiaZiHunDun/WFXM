import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ButlerModelPort } from "@butler/runtime/butler/index.js"
import { ButlerRuntime } from "@butler/runtime/butler/index.js"
import type { ChannelPort } from "@butler/ports/core/channel.js"
import type { ButlerAssembly } from "./assembly.js"
import { ChannelInboundError, handleChannelInbound } from "../wechat/channel-inbound.js"
import type { ButlerOwnerRef, ButlerRuntimeProvider } from "./runtime-provider.js"
import type { Wiring } from "../bootstrap/wiring.js"

const ALLOWLIST_KEY = "BUTLER_V5_CHANNEL_ALLOWLIST"
const PROJECTS_KEY = "BUTLER_V5_CHANNEL_PROJECTS"
const previousAllowlist = process.env[ALLOWLIST_KEY]
const previousProjects = process.env[PROJECTS_KEY]

beforeEach(() => {
  process.env[ALLOWLIST_KEY] = "slack"
  process.env[PROJECTS_KEY] = '{"slack":"p1"}'
})

afterEach(() => {
  if (previousAllowlist === undefined) delete process.env[ALLOWLIST_KEY]
  else process.env[ALLOWLIST_KEY] = previousAllowlist
  if (previousProjects === undefined) delete process.env[PROJECTS_KEY]
  else process.env[PROJECTS_KEY] = previousProjects
})

function fakeWiring(): Wiring {
  return {
    eventBridge: {
      async appendConversationEvent() {
        return undefined
      },
    },
  } as unknown as Wiring
}

function fakeModel(): ButlerModelPort {
  return {
    async complete() {
      return { content: "不应调用模型" }
    },
  }
}

function fakeProvider(
  butler: ButlerRuntime,
  options: { readonly fail?: Error } = {},
): ButlerRuntimeProvider & {
  readonly owners: Map<string, ButlerOwnerRef>
  assemblyCalls: number
} {
  const owners = new Map<string, ButlerOwnerRef>()
  const provider = {
    owners,
    assemblyCalls: 0,
    async assembly(): Promise<ButlerAssembly> {
      provider.assemblyCalls += 1
      if (options.fail) throw options.fail
      return { butler } as unknown as ButlerAssembly
    },
    rememberOwner(conversationId: string, owner: ButlerOwnerRef) {
      owners.set(conversationId, owner)
    },
  }
  return provider
}

function fakeChannel(): ChannelPort & { readonly sent: string[] } {
  const sent: string[] = []
  return {
    channelKind: "slack",
    sent,
    async sendText(input) {
      sent.push(input.content)
      return { ok: true, messageId: null }
    },
  }
}

describe("channel cutover", () => {
  it("routes a slack turn through the butler runtime when enabled", async () => {
    const provider = fakeProvider(new ButlerRuntime({ model: fakeModel() }))
    const channel = fakeChannel()

    const result = await handleChannelInbound({
      wiring: fakeWiring(),
      channelId: "slack",
      fromSubject: "U1",
      content: "/help",
      messageId: "m-1",
      conversationId: "c1",
      engine: "butler",
      butler: provider,
      channel,
      ownerThreadTs: "thread-1",
    })

    expect(result.meta.finalDecision).toBe("Respond")
    expect(result.reply).toContain("重试")
    expect(result.delivered).toBe(true)
    expect(channel.sent[0]).toContain("直接用中文吩咐")
    expect(provider.owners.get("c1")).toMatchObject({
      channelKind: "slack",
      address: "U1",
      threadTs: "thread-1",
    })
    expect(provider.assemblyCalls).toBe(1)
  })

  it("reports a missing provider as 503", async () => {
    await expect(
      handleChannelInbound({
        wiring: fakeWiring(),
        channelId: "slack",
        fromSubject: "U1",
        content: "/help",
        conversationId: "c1",
        engine: "butler",
      }),
    ).rejects.toMatchObject({ status: 503 })
  })

  it("reports an assembly failure as a readable 503", async () => {
    const provider = fakeProvider(new ButlerRuntime({ model: fakeModel() }), {
      fail: new Error("MINIMAX_API_KEY missing"),
    })

    await expect(
      handleChannelInbound({
        wiring: fakeWiring(),
        channelId: "slack",
        fromSubject: "U1",
        content: "/help",
        conversationId: "c1",
        engine: "butler",
        butler: provider,
      }),
    ).rejects.toBeInstanceOf(ChannelInboundError)
  })

  it("ignores the legacy engine switch and still routes through the butler", async () => {
    // P19-F1：收敛后只有一条执行路径，engine=legacy 只打印兼容 warn。
    const provider = fakeProvider(new ButlerRuntime({ model: fakeModel() }))
    const result = await handleChannelInbound({
      wiring: fakeWiring(),
      channelId: "slack",
      fromSubject: "U1",
      content: "/help",
      conversationId: "c1",
      engine: "legacy",
      butler: provider,
      channel: fakeChannel(),
    })

    expect(result.meta.finalDecision).toBe("Respond")
    expect(provider.assemblyCalls).toBe(1)
  })

  it("returns a fixed reply when the channel is rolled back", async () => {
    const previous = process.env["BUTLER_V5_CHANNEL_ROLLBACK"]
    process.env["BUTLER_V5_CHANNEL_ROLLBACK"] = "slack"
    try {
      const provider = fakeProvider(new ButlerRuntime({ model: fakeModel() }))
      const result = await handleChannelInbound({
        wiring: fakeWiring(),
        channelId: "slack",
        fromSubject: "U1",
        content: "/help",
        conversationId: "c1",
        butler: provider,
      })

      expect(result.meta.finalDecision).toBe("Rollback")
      expect(result.reply).toContain("暂时停用")
      expect(provider.assemblyCalls).toBe(0)
    } finally {
      if (previous === undefined) delete process.env["BUTLER_V5_CHANNEL_ROLLBACK"]
      else process.env["BUTLER_V5_CHANNEL_ROLLBACK"] = previous
    }
  })

  it("routes every channel through exactly one butler handle call (P19-F5)", async () => {
    const previousAllowlistValue = process.env[ALLOWLIST_KEY]
    process.env[ALLOWLIST_KEY] = "wechat,slack,telegram"
    try {
      for (const channelId of ["wechat", "slack", "telegram"]) {
        const butler = new ButlerRuntime({ model: fakeModel() })
        let calls = 0
        const original = butler.handle.bind(butler)
        butler.handle = async (input) => {
          calls += 1
          return original(input)
        }
        const provider = fakeProvider(butler)

        const result = await handleChannelInbound({
          wiring: fakeWiring(),
          channelId,
          fromSubject: "U1",
          content: "/help",
          conversationId: `c-${channelId}`,
          butler: provider,
        })

        expect(result.meta.finalDecision, channelId).toBe("Respond")
        expect(calls, channelId).toBe(1)
      }
    } finally {
      if (previousAllowlistValue === undefined) delete process.env[ALLOWLIST_KEY]
      else process.env[ALLOWLIST_KEY] = previousAllowlistValue
    }
  })

  it("forwards a stable idempotency id without a transport message id", async () => {
    const butler = new ButlerRuntime({ model: fakeModel() })
    const seen: (string | undefined)[] = []
    const original = butler.handle.bind(butler)
    butler.handle = async (input) => {
      seen.push(input.messageId)
      return original(input)
    }
    const provider = fakeProvider(butler)
    const input = {
      wiring: fakeWiring(),
      channelId: "slack",
      fromSubject: "U1",
      content: "/help",
      conversationId: "c1",
      engine: "butler" as const,
      butler: provider,
      channel: fakeChannel(),
    }

    await handleChannelInbound(input)
    await handleChannelInbound(input)

    expect(seen).toHaveLength(2)
    expect(seen[0]).toBeDefined()
    expect(seen[1]).toBe(seen[0])
  })
})

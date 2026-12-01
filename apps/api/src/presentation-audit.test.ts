import { describe, expect, it } from "vitest"
import type { AuditEventRecord, RuntimeStore } from "@butler/domain/runtime.js"
import type { PresentationEvent } from "@butler/runtime/butler/presentation-pipeline.js"
import {
  DELIVERY_DEDUPE_WINDOW_MS,
  PRESENTATION_RENDERED_ACTION,
  PRESENTATION_SENT_ACTION,
  combinePresentationObservers,
  createAuditPresentationObserver,
  createDeliveryLedger,
  type PresentationAuditStore,
} from "./presentation-audit.js"

type AppendInput = Parameters<RuntimeStore["appendAuditEvent"]>[0]

function makeStore(
  options: { rows?: readonly AuditEventRecord[]; failRead?: boolean; failWrite?: boolean } = {},
): { store: PresentationAuditStore; appended: AppendInput[] } {
  const appended: AppendInput[] = []
  const store: PresentationAuditStore = {
    async appendAuditEvent(input) {
      if (options.failWrite) throw new Error("audit down")
      appended.push(input)
    },
    async listRecentAuditEvents() {
      if (options.failRead) throw new Error("audit down")
      return options.rows ?? []
    },
  }
  return { store, appended }
}

function sentRow(deliveryKey: string): AuditEventRecord {
  return {
    auditId: "audit-1",
    runId: null,
    conversationId: null,
    action: PRESENTATION_SENT_ACTION,
    subject: "presentation",
    actor: "presentation",
    detail: { deliveryKey },
    createdAt: new Date(),
  }
}

const resultEvent: PresentationEvent = {
  kind: "result",
  channel: "wechat",
  correlationId: "task-1",
  inputChars: 100,
  outputChars: 50,
  summarized: true,
  degraded: "truncated",
  latencyMs: 3,
}

describe("presentation-audit：投递幂等账本（P4）", () => {
  it("无 store 时不启用账本", () => {
    expect(createDeliveryLedger(null)).toBeNull()
    expect(createDeliveryLedger(undefined)).toBeNull()
  })

  it("窗口内同一 deliveryKey 判定为已投递", async () => {
    const { store } = makeStore({ rows: [sentRow("task-1:result:0")] })
    const ledger = createDeliveryLedger(store)
    expect(await ledger?.hasDelivered("task-1:result:0")).toBe(true)
    expect(await ledger?.hasDelivered("task-1:result:1")).toBe(false)
  })

  it("其他 action 的同名字段不算重复", async () => {
    const row = { ...sentRow("task-1:result:0"), action: "tool.call" }
    const { store } = makeStore({ rows: [row] })
    expect(await createDeliveryLedger(store)?.hasDelivered("task-1:result:0")).toBe(false)
  })

  it("读账本失败按未投递处理，避免漏发", async () => {
    const { store } = makeStore({ failRead: true })
    expect(await createDeliveryLedger(store)?.hasDelivered("task-1:result:0")).toBe(false)
  })

  it("记录成功投递：写 presentation.sent 且只带计数不含正文", async () => {
    const { store, appended } = makeStore()
    await createDeliveryLedger(store)?.markDelivered("task-1:result:0", resultEvent)
    expect(appended).toHaveLength(1)
    const row = appended[0]
    expect(row?.action).toBe(PRESENTATION_SENT_ACTION)
    expect(row?.actor).toBe("presentation")
    expect(row?.detail["deliveryKey"]).toBe("task-1:result:0")
    expect(row?.detail["kind"]).toBe("result")
    expect(JSON.stringify(row)).not.toContain("正文")
  })

  it("写账本失败不抛错（已成功的投递不能被回滚）", async () => {
    const { store } = makeStore({ failWrite: true })
    await expect(
      createDeliveryLedger(store)?.markDelivered("task-1:result:0", resultEvent),
    ).resolves.toBeUndefined()
  })

  it("去重窗口为 10 分钟", () => {
    expect(DELIVERY_DEDUPE_WINDOW_MS).toBe(10 * 60_000)
  })
})

describe("presentation-audit：呈现事件落 audit（P4）", () => {
  it("每次呈现写一条 presentation.rendered，带指标不含正文", () => {
    const { store, appended } = makeStore()
    const observer = createAuditPresentationObserver({ store, conversationId: "conv-1" })
    observer?.observe(resultEvent)
    expect(appended).toHaveLength(1)
    const row = appended[0]
    expect(row?.action).toBe(PRESENTATION_RENDERED_ACTION)
    expect(row?.conversationId).toBe("conv-1")
    expect(row?.actor).toBe("presentation")
    expect(row?.detail).toMatchObject({
      kind: "result",
      channel: "wechat",
      correlationId: "task-1",
      inputChars: 100,
      outputChars: 50,
      summarized: true,
      degraded: "truncated",
      latencyMs: 3,
    })
    expect(JSON.stringify(row)).not.toContain("正文")
  })

  it("无 store 时不创建 observer", () => {
    expect(createAuditPresentationObserver({ store: null })).toBeNull()
  })

  it("写 audit 失败被吞掉", () => {
    const { store } = makeStore({ failWrite: true })
    const observer = createAuditPresentationObserver({ store })
    expect(() => observer?.observe(resultEvent)).not.toThrow()
  })

  it("flush 等待 audit 写入落地（避免与关闭中的存储竞争）", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const rows: AppendInput[] = []
    const store: PresentationAuditStore = {
      async appendAuditEvent(input) {
        await gate
        rows.push(input)
      },
      async listRecentAuditEvents() {
        return []
      },
    }
    const observer = createAuditPresentationObserver({ store })
    observer?.observe(resultEvent)
    let flushed = false
    const pending = observer?.flush().then(() => {
      flushed = true
    })
    expect(flushed).toBe(false)
    release()
    await pending
    expect(flushed).toBe(true)
    expect(rows).toHaveLength(1)
  })

  it("组合出口：单个 observer 抛错不影响其他 observer", () => {
    const seen: string[] = []
    const combined = combinePresentationObservers(
      {
        observe: () => {
          throw new Error("first down")
        },
      },
      { observe: (event) => seen.push(event.correlationId) },
      null,
    )
    expect(() => combined?.observe(resultEvent)).not.toThrow()
    expect(seen).toEqual(["task-1"])
  })
})

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { AuditEventRecord, RuntimeStore } from "@butler/domain/runtime.js"
import { createRuntimeStore } from "@butler/persistence/runtime-store.js"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import type { PresentationEvent } from "@butler/runtime/butler/presentation-pipeline.js"
import {
  DELIVERY_CLAIM_BUCKET_MS,
  DELIVERY_DEDUPE_WINDOW_MS,
  PRESENTATION_CLAIM_ACTION,
  PRESENTATION_RENDERED_ACTION,
  PRESENTATION_SENT_ACTION,
  combinePresentationObservers,
  createAuditPresentationObserver,
  createDeliveryLedger,
  type PresentationAuditStore,
} from "./presentation-audit.js"

type AppendInput = Parameters<RuntimeStore["appendAuditEvent"]>[0]
type ListQuery = Parameters<RuntimeStore["listRecentAuditEvents"]>[0]

interface FakeStoreOptions {
  readonly rows?: readonly AuditEventRecord[]
  readonly failRead?: boolean
  readonly failWrite?: boolean
}

function makeStore(options: FakeStoreOptions = {}): {
  store: PresentationAuditStore
  appended: AppendInput[]
} {
  const appended: AppendInput[] = []
  const auditIds = new Set<string>()
  const store: PresentationAuditStore = {
    async appendAuditEvent(input) {
      if (options.failWrite) throw new Error("audit down")
      if (auditIds.has(input.auditId)) {
        // 模拟 Postgres 主键冲突，供 claim 抢锁测试使用。
        throw Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
        })
      }
      auditIds.add(input.auditId)
      appended.push(input)
    },
    async listRecentAuditEvents(query: ListQuery) {
      if (options.failRead) throw new Error("audit down")
      return (options.rows ?? []).filter(
        (row) => query.actor === undefined || row.actor === query.actor,
      )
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
    actor: "delivery",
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

const fixedNow = (): number => 1_765_000_000_000

describe("presentation-audit：投递幂等账本（P4）", () => {
  it("无 store 时不启用账本", () => {
    expect(createDeliveryLedger(null)).toBeNull()
    expect(createDeliveryLedger(undefined)).toBeNull()
  })

  it("同一分钟桶内并发抢锁：只有一个 claimed", async () => {
    const { store } = makeStore()
    const ledger = createDeliveryLedger(store, { now: fixedNow })
    expect(await ledger?.claim("task-1:result:0")).toBe("claimed")
    expect(await ledger?.claim("task-1:result:0")).toBe("in-flight")
  })

  it("不同 deliveryKey 各自可抢到", async () => {
    const { store } = makeStore()
    const ledger = createDeliveryLedger(store, { now: fixedNow })
    expect(await ledger?.claim("task-1:result:0")).toBe("claimed")
    expect(await ledger?.claim("task-2:result:0")).toBe("claimed")
  })

  it("窗口内已有成功投递时直接返回 delivered", async () => {
    const { store } = makeStore({ rows: [sentRow("task-1:result:0")] })
    const ledger = createDeliveryLedger(store, { now: fixedNow })
    expect(await ledger?.claim("task-1:result:0")).toBe("delivered")
    expect(await ledger?.claim("task-1:result:1")).toBe("claimed")
  })

  it("读账本失败时仍放行发送（宁可重复也不漏发）", async () => {
    const { store } = makeStore({ failRead: true })
    expect(await createDeliveryLedger(store)?.claim("task-1:result:0")).toBe("claimed")
  })

  it("写账本非冲突失败时放行发送", async () => {
    const { store } = makeStore({ failWrite: true })
    expect(await createDeliveryLedger(store)?.claim("task-1:result:0")).toBe("claimed")
  })

  it("claim 行落 presentation.claim 且使用独立 actor", async () => {
    const { store, appended } = makeStore()
    await createDeliveryLedger(store, { now: fixedNow })?.claim("task-1:result:0")
    expect(appended).toHaveLength(1)
    expect(appended[0]?.action).toBe(PRESENTATION_CLAIM_ACTION)
    expect(appended[0]?.actor).toBe("delivery")
    expect(appended[0]?.detail["deliveryKey"]).toBe("task-1:result:0")
    // 抢锁 ID 必须是合法 UUID，否则真实 Postgres 会拒绝插入并退化成败发。
    expect(appended[0]?.auditId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })

  it("记录成功投递：写 presentation.sent 且只带计数不含正文", async () => {
    const { store, appended } = makeStore()
    await createDeliveryLedger(store)?.markDelivered("task-1:result:0", resultEvent)
    expect(appended).toHaveLength(1)
    const row = appended[0]
    expect(row?.action).toBe(PRESENTATION_SENT_ACTION)
    expect(row?.actor).toBe("delivery")
    expect(row?.correlationId).toBe("task-1:result:0")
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

  it("去重窗口 10 分钟、抢锁桶 1 分钟", () => {
    expect(DELIVERY_DEDUPE_WINDOW_MS).toBe(10 * 60_000)
    expect(DELIVERY_CLAIM_BUCKET_MS).toBe(60_000)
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

describe("presentation-audit：真实 PGlite 主键抢锁（P4）", () => {
  let db: TestDb

  beforeAll(async () => {
    db = await makeTestDb()
  })

  afterAll(async () => {
    await db.close()
  })

  it("并发 claim 同一 key 只有一个成功，投递后返回 delivered", async () => {
    const ledger = createDeliveryLedger(createRuntimeStore(db), { now: fixedNow })
    expect(ledger).not.toBeNull()
    const claims = await Promise.all([
      ledger?.claim("real-pglite:result:0"),
      ledger?.claim("real-pglite:result:0"),
    ])
    expect([...claims].sort()).toEqual(["claimed", "in-flight"])
    await ledger?.markDelivered("real-pglite:result:0", resultEvent)
    expect(await ledger?.claim("real-pglite:result:0")).toBe("delivered")
  })
})

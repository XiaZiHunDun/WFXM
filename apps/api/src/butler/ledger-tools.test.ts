import { describe, expect, it } from "vitest"
import {
  createLedgerStore,
  createReminderStore,
  type LedgerStore,
  type ReminderStore,
} from "@butler/persistence"
import { makeTestDb } from "@butler/persistence/testing.js"
import {
  formatYuan,
  makeLedgerTools,
  parseAmountCents,
  type LedgerToolContext,
} from "./ledger-tools.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function context(store: LedgerStore, reminderStore?: ReminderStore): LedgerToolContext {
  return {
    conversationId: "c1",
    wechatUserId: "u-owner",
    ledgerStore: store,
    ...(reminderStore === undefined ? {} : { reminderStore, env: {} }),
    nowMs: () => NOW,
  }
}

function tool(store: LedgerStore, name: string, reminderStore?: ReminderStore) {
  const found = makeLedgerTools(context(store, reminderStore)).find((item) => item.name === name)
  if (!found) throw new Error(`tool not found: ${name}`)
  return found
}

async function run(
  store: LedgerStore,
  name: string,
  args: Record<string, unknown> = {},
  reminderStore?: ReminderStore,
): Promise<{ ok: boolean; output?: string; reason?: string; meta?: Record<string, unknown> }> {
  return (await tool(store, name, reminderStore).run(args)) as {
    ok: boolean
    output?: string
    reason?: string
    meta?: Record<string, unknown>
  }
}

describe("ledger tools", () => {
  it("records an expense and echoes amount, category and merchant", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      const result = await run(store, "ledger_add", {
        amount: 35,
        category: "餐饮",
        merchant: "食堂",
      })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("已记支出")
      expect(result.output).toContain("¥35.00")
      expect(result.output).toContain("餐饮")
      expect(result.output).toContain("食堂")

      const rows = await store.listEntries({ subject: "u-owner" })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ amountCents: 3_500, direction: "expense", category: "餐饮" })
    } finally {
      await db.close()
    }
  })

  it("warns when the monthly budget is exceeded", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "budget_set", { amount: 800, category: "娱乐" })
      const result = await run(store, "ledger_add", { amount: 900, category: "娱乐" })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("本月预算")
      expect(result.output).toContain("娱乐已用 ¥900.00/¥800.00")
      expect(result.output).toContain("超支 ¥100.00")
    } finally {
      await db.close()
    }
  })

  it("summarizes a period by category", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "ledger_add", { amount: 35, category: "餐饮" })
      await run(store, "ledger_add", { amount: 15, category: "餐饮" })
      await run(store, "ledger_add", {
        amount: 28,
        category: "交通",
        occurredAt: "2026-12-08 09:00",
      })

      const result = await run(store, "ledger_query", { groupBy: "category" })
      expect(result.ok).toBe(true)
      expect(result.output).toContain("合计 ¥78.00")
      expect(result.output).toContain("餐饮 ¥50.00（2 笔）")
      expect(result.output).toContain("交通 ¥28.00（1 笔）")
    } finally {
      await db.close()
    }
  })

  it("queries last week and an empty last month", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "ledger_add", {
        amount: 28,
        category: "交通",
        occurredAt: "2026-12-08 09:00",
      })

      const lastWeek = await run(store, "ledger_query", { period: "last_week" })
      expect(lastWeek.ok).toBe(true)
      expect(lastWeek.output).toContain("上周")
      expect(lastWeek.output).toContain("¥28.00")

      const lastMonth = await run(store, "ledger_query", { period: "last_month" })
      expect(lastMonth.ok).toBe(true)
      expect(lastMonth.output).toContain("没有匹配的记录")
    } finally {
      await db.close()
    }
  })

  it("builds a monthly summary with week buckets and month-over-month", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "ledger_add", { amount: 35, category: "餐饮" })
      await run(store, "ledger_add", {
        amount: 100,
        category: "餐饮",
        occurredAt: "2026-11-10 12:00",
      })

      const result = await run(store, "ledger_summary", {})
      expect(result.ok).toBe(true)
      expect(result.output).toContain("2026-12")
      expect(result.output).toContain("按周支出")
      expect(result.output).toContain("环比上月（¥100.00）")
      expect(result.output).toContain("减少 ¥65.00")
    } finally {
      await db.close()
    }
  })

  it("reports budget status for the month", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "budget_set", { amount: 800, category: "娱乐" })
      await run(store, "budget_set", { amount: 3_000 })
      await run(store, "ledger_add", { amount: 900, category: "娱乐" })

      const status = await run(store, "budget_status")
      expect(status.ok).toBe(true)
      expect(status.output).toContain("已用 ¥900.00")
      expect(status.output).toContain("超支 ¥100.00")
      expect(status.output).toContain("总预算")
      expect(status.output).toContain("剩余 ¥2100.00")
    } finally {
      await db.close()
    }
  })

  it("creates a one-time reminder when an expense first crosses an alerted budget", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      const reminders = createReminderStore(db.db)
      const set = await run(
        store,
        "budget_set",
        { amount: 800, category: "娱乐", alertOnOverspend: true },
        reminders,
      )
      expect(set.ok).toBe(true)
      expect(set.output).toContain("超支时提醒已开启")

      const first = await run(store, "ledger_add", { amount: 900, category: "娱乐" }, reminders)
      expect(first.ok).toBe(true)
      expect(first.output).toContain("已创建超支提醒")
      expect(first.output).toContain("本月「娱乐」预算 ¥800.00 已超支")
      const rows = await reminders.listActiveBySubject({ subject: "u-owner" })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        repeat: "once",
        fireAtMs: NOW,
        content: "本月「娱乐」预算 ¥800.00 已超支：已用 ¥900.00（超支 ¥100.00）",
      })

      // 已经超支后继续消费不重复提醒。
      await run(store, "ledger_add", { amount: 50, category: "娱乐" }, reminders)
      expect(await reminders.listActiveBySubject({ subject: "u-owner" })).toHaveLength(1)

      // 未开启提醒的预算不创建提醒。
      await run(store, "budget_set", { amount: 500 }, reminders)
      await run(store, "ledger_add", { amount: 600, category: "餐饮" }, reminders)
      expect(await reminders.listActiveBySubject({ subject: "u-owner" })).toHaveLength(1)
    } finally {
      await db.close()
    }
  })

  it("adds, lists and cancels subscriptions", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await run(store, "subscription_add", {
        name: "Netflix",
        amount: 60,
        cycle: "monthly",
        nextChargeAt: "2026-12-20",
      })
      await run(store, "subscription_add", { name: "iCloud", amount: 120, cycle: "yearly" })

      const listed = await run(store, "subscription_list")
      expect(listed.ok).toBe(true)
      expect(listed.output).toContain("折算每月 ¥70.00")
      expect(listed.output).toContain("Netflix")

      const cancelled = await run(store, "subscription_update", {
        query: "Netflix",
        status: "cancelled",
      })
      expect(cancelled.ok).toBe(true)
      expect(cancelled.output).toContain("已更新订阅")
      expect(cancelled.output).toContain("已取消")

      const activeOnly = await run(store, "subscription_list")
      expect(activeOnly.output).toContain("在用 1 条")
      expect(activeOnly.output).not.toContain("Netflix")
    } finally {
      await db.close()
    }
  })

  it("rejects bad input and unknown subscriptions", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      expect((await run(store, "ledger_add", { amount: -5 })).ok).toBe(false)
      expect((await run(store, "ledger_query", { period: "yesterday" })).ok).toBe(false)
      expect((await run(store, "ledger_query", { from: "2026-12-01" })).ok).toBe(false)
      expect((await run(store, "subscription_add", { name: "", amount: 10 })).ok).toBe(false)
      expect((await run(store, "subscription_update", { query: "不存在" })).ok).toBe(false)
    } finally {
      await db.close()
    }
  })
})

describe("ledger amount parsing", () => {
  it("accepts yuan strings with symbols and rejects zero", () => {
    expect(parseAmountCents("¥35.50")).toBe(3_550)
    expect(parseAmountCents("1,035")).toBe(103_500)
    expect(parseAmountCents("0")).toBeNull()
    expect(parseAmountCents("abc")).toBeNull()
    expect(formatYuan(3_550)).toBe("¥35.50")
  })
})

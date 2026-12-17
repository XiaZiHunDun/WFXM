import { describe, expect, it } from "vitest"
import { createLedgerStore, type LedgerEntryRecord } from "./ledger-store.js"
import { makeTestDb } from "./testing.js"

const NOW = Date.UTC(2026, 11, 16, 2, 0) // 2026-12-16 10:00 +08:00

function entry(overrides: Partial<LedgerEntryRecord> = {}): LedgerEntryRecord {
  return {
    id: crypto.randomUUID(),
    subject: "owner",
    direction: "expense",
    amountCents: 3_500,
    category: "餐饮",
    merchant: "",
    note: "",
    occurredAtMs: NOW - 60_000,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    ...overrides,
  }
}

describe("ledger store", () => {
  it("lists entries by range, category and keyword", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await store.createEntry(entry({ merchant: "食堂" }))
      await store.createEntry(
        entry({
          category: "交通",
          merchant: "滴滴",
          amountCents: 2_800,
          occurredAtMs: NOW - 8 * 86_400_000,
        }),
      )
      await store.createEntry(entry({ subject: "other", category: "餐饮" }))

      const recent = await store.listEntries({
        subject: "owner",
        fromMs: NOW - 86_400_000,
        toMs: NOW,
      })
      expect(recent).toHaveLength(1)
      expect(recent[0]?.merchant).toBe("食堂")

      const byKeyword = await store.listEntries({ subject: "owner", keyword: "滴" })
      expect(byKeyword.map((row) => row.merchant)).toEqual(["滴滴"])

      const byCategory = await store.listEntries({ subject: "owner", category: "交通" })
      expect(byCategory.map((row) => row.category)).toEqual(["交通"])
    } finally {
      await db.close()
    }
  })

  it("treats LIKE wildcards in keywords as literals", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await store.createEntry(entry({ merchant: "100%折扣店" }))
      await store.createEntry(entry({ merchant: "食堂" }))

      expect(
        (await store.listEntries({ subject: "owner", keyword: "%" })).map((row) => row.merchant),
      ).toEqual(["100%折扣店"])
      expect(
        (await store.listEntries({ subject: "owner", keyword: "100%" })).map((row) => row.merchant),
      ).toEqual(["100%折扣店"])
      expect(
        (await store.listEntries({ subject: "owner", keyword: "_" })).map((row) => row.merchant),
      ).toEqual([])
    } finally {
      await db.close()
    }
  })

  it("totals and summarizes by category in descending order", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await store.createEntry(entry({ amountCents: 3_500 }))
      await store.createEntry(entry({ amountCents: 1_500 }))
      await store.createEntry(entry({ category: "交通", amountCents: 2_800 }))
      await store.createEntry(
        entry({ direction: "income", category: "工资", amountCents: 100_000 }),
      )

      const expenseTotal = await store.totalInRange({
        subject: "owner",
        fromMs: NOW - 86_400_000,
        toMs: NOW,
        direction: "expense",
      })
      expect(expenseTotal).toBe(7_800)

      const rows = await store.summarizeByCategory({
        subject: "owner",
        fromMs: NOW - 86_400_000,
        toMs: NOW,
        direction: "expense",
      })
      expect(rows.map((row) => [row.category, row.totalCents, row.count])).toEqual([
        ["餐饮", 5_000, 2],
        ["交通", 2_800, 1],
      ])
    } finally {
      await db.close()
    }
  })

  it("summarizes entries with count and income/expense totals, honoring filters", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await store.createEntry(entry({ amountCents: 3_500 }))
      await store.createEntry(entry({ category: "交通", amountCents: 2_800 }))
      await store.createEntry(
        entry({ direction: "income", category: "工资", amountCents: 100_000 }),
      )
      await store.createEntry(entry({ subject: "other", amountCents: 9_999 }))

      const all = await store.summarizeEntries({ subject: "owner" })
      expect(all).toEqual({ count: 3, expenseCents: 6_300, incomeCents: 100_000 })

      const onlyDining = await store.summarizeEntries({ subject: "owner", category: "餐饮" })
      expect(onlyDining).toEqual({ count: 1, expenseCents: 3_500, incomeCents: 0 })

      const keyword = await store.summarizeEntries({ subject: "owner", keyword: "交通" })
      expect(keyword).toEqual({ count: 1, expenseCents: 2_800, incomeCents: 0 })

      const none = await store.summarizeEntries({ subject: "nobody" })
      expect(none).toEqual({ count: 0, expenseCents: 0, incomeCents: 0 })
    } finally {
      await db.close()
    }
  })

  it("upserts monthly budgets per category", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      await store.upsertBudget({
        subject: "owner",
        period: "monthly",
        category: "",
        amountCents: 300_000,
        alertOnOverspend: false,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      })
      await store.upsertBudget({
        subject: "owner",
        period: "monthly",
        category: "娱乐",
        amountCents: 80_000,
        alertOnOverspend: false,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      })
      await store.upsertBudget({
        subject: "owner",
        period: "monthly",
        category: "娱乐",
        amountCents: 100_000,
        alertOnOverspend: true,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      })

      const rows = await store.listBudgets({ subject: "owner", period: "monthly" })
      expect(rows.map((row) => [row.category, row.amountCents])).toEqual([
        ["", 300_000],
        ["娱乐", 100_000],
      ])
      expect(
        await store.getBudget({ subject: "owner", period: "monthly", category: "娱乐" }),
      ).toMatchObject({ amountCents: 100_000, alertOnOverspend: true })
      expect(
        await store.getBudget({ subject: "owner", period: "monthly", category: "餐饮" }),
      ).toBeNull()
    } finally {
      await db.close()
    }
  })

  it("creates, lists and updates subscriptions with subject ownership", async () => {
    const db = await makeTestDb()
    try {
      const store = createLedgerStore(db.db)
      const netflix = {
        id: crypto.randomUUID(),
        subject: "owner",
        name: "Netflix",
        amountCents: 6_000,
        cycle: "monthly" as const,
        nextChargeAtMs: NOW + 5 * 86_400_000,
        status: "active" as const,
        note: "",
        createdAtMs: NOW,
        updatedAtMs: NOW,
      }
      await store.createSubscription(netflix)
      await store.createSubscription({
        ...netflix,
        id: crypto.randomUUID(),
        name: "旧订阅",
        status: "cancelled",
      })

      expect(await store.listSubscriptions({ subject: "owner" })).toHaveLength(2)
      expect(
        (await store.listSubscriptions({ subject: "owner", status: "active" })).map(
          (row) => row.name,
        ),
      ).toEqual(["Netflix"])

      const updated = await store.updateSubscription({
        id: netflix.id,
        subject: "owner",
        patch: { status: "cancelled", amountCents: 7_000 },
      })
      expect(updated).toMatchObject({ status: "cancelled", amountCents: 7_000 })

      expect(
        await store.updateSubscription({
          id: netflix.id,
          subject: "someone-else",
          patch: { status: "active" },
        }),
      ).toBeNull()
    } finally {
      await db.close()
    }
  })
})

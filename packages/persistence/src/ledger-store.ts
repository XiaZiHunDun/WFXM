import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm"
import { escapeLike } from "./butler-session-store.js"
import type { ButlerDb } from "./db.js"
import { ledgerBudgets, ledgerEntries, ledgerSubscriptions } from "./schema.js"

export type LedgerDirection = "expense" | "income"
export type LedgerPeriod = "monthly"
export type SubscriptionCycle = "monthly" | "quarterly" | "yearly"
export type SubscriptionStatus = "active" | "paused" | "cancelled"

export interface LedgerEntryRecord {
  readonly id: string
  readonly subject: string
  readonly direction: LedgerDirection
  /** 金额以「分」存储，永远为正数；方向由 `direction` 表达。 */
  readonly amountCents: number
  /** 空字符串表示未分类。 */
  readonly category: string
  readonly merchant: string
  readonly note: string
  readonly occurredAtMs: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface LedgerBudgetRecord {
  readonly subject: string
  readonly period: LedgerPeriod
  /** 空字符串表示总预算。 */
  readonly category: string
  readonly amountCents: number
  /** 当月首次超支时是否创建提醒。 */
  readonly alertOnOverspend: boolean
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface LedgerSubscriptionRecord {
  readonly id: string
  readonly subject: string
  readonly name: string
  readonly amountCents: number
  readonly cycle: SubscriptionCycle
  readonly nextChargeAtMs: number | null
  readonly status: SubscriptionStatus
  readonly note: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface LedgerCategoryTotal {
  /** 空字符串表示未分类。 */
  readonly category: string
  readonly totalCents: number
  readonly count: number
}

export interface LedgerEntryTotals {
  readonly count: number
  readonly expenseCents: number
  readonly incomeCents: number
}

export interface LedgerSubscriptionPatch {
  readonly name?: string
  readonly amountCents?: number
  readonly cycle?: SubscriptionCycle
  /** `null` 表示清空下次扣款日。 */
  readonly nextChargeAtMs?: number | null
  readonly status?: SubscriptionStatus
  readonly note?: string
}

export interface LedgerStore {
  readonly createEntry: (record: LedgerEntryRecord) => Promise<LedgerEntryRecord>
  readonly listEntries: (input: {
    readonly subject: string
    readonly fromMs?: number
    readonly toMs?: number
    readonly category?: string
    readonly direction?: LedgerDirection
    /** 匹配商户或备注。 */
    readonly keyword?: string
    readonly limit?: number
  }) => Promise<readonly LedgerEntryRecord[]>
  readonly totalInRange: (input: {
    readonly subject: string
    readonly fromMs: number
    readonly toMs: number
    readonly direction?: LedgerDirection
    readonly category?: string
  }) => Promise<number>
  /** 按类别汇总（金额降序），空类别归到 `""`。 */
  readonly summarizeByCategory: (input: {
    readonly subject: string
    readonly fromMs: number
    readonly toMs: number
    readonly direction?: LedgerDirection
    readonly category?: string
    readonly keyword?: string
  }) => Promise<readonly LedgerCategoryTotal[]>
  /** 与 listEntries 同口径的条数与收支合计，不受展示条数截断影响。 */
  readonly summarizeEntries: (input: {
    readonly subject: string
    readonly fromMs?: number
    readonly toMs?: number
    readonly category?: string
    readonly direction?: LedgerDirection
    readonly keyword?: string
  }) => Promise<LedgerEntryTotals>
  readonly upsertBudget: (record: LedgerBudgetRecord) => Promise<LedgerBudgetRecord>
  readonly listBudgets: (input: {
    readonly subject: string
    readonly period: LedgerPeriod
  }) => Promise<readonly LedgerBudgetRecord[]>
  readonly getBudget: (input: {
    readonly subject: string
    readonly period: LedgerPeriod
    readonly category: string
  }) => Promise<LedgerBudgetRecord | null>
  readonly createSubscription: (
    record: LedgerSubscriptionRecord,
  ) => Promise<LedgerSubscriptionRecord>
  readonly getSubscription: (id: string) => Promise<LedgerSubscriptionRecord | null>
  readonly listSubscriptions: (input: {
    readonly subject: string
    readonly status?: SubscriptionStatus
    readonly limit?: number
  }) => Promise<readonly LedgerSubscriptionRecord[]>
  readonly updateSubscription: (input: {
    readonly id: string
    readonly subject: string
    readonly patch: LedgerSubscriptionPatch
  }) => Promise<LedgerSubscriptionRecord | null>
}

function toEntry(row: typeof ledgerEntries.$inferSelect): LedgerEntryRecord {
  return {
    id: row.entryId,
    subject: row.subject,
    direction: row.direction as LedgerDirection,
    amountCents: row.amountCents,
    category: row.category,
    merchant: row.merchant,
    note: row.note,
    occurredAtMs: row.occurredAt.getTime(),
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

function toBudget(row: typeof ledgerBudgets.$inferSelect): LedgerBudgetRecord {
  return {
    subject: row.subject,
    period: row.period as LedgerPeriod,
    category: row.category,
    amountCents: row.amountCents,
    alertOnOverspend: row.alertOnOverspend,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

function toSubscription(row: typeof ledgerSubscriptions.$inferSelect): LedgerSubscriptionRecord {
  return {
    id: row.subscriptionId,
    subject: row.subject,
    name: row.name,
    amountCents: row.amountCents,
    cycle: row.cycle as SubscriptionCycle,
    nextChargeAtMs: row.nextChargeAt?.getTime() ?? null,
    status: row.status as SubscriptionStatus,
    note: row.note,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createLedgerStore(db: ButlerDb): LedgerStore {
  const entryFilters = (input: {
    readonly subject: string
    readonly fromMs?: number
    readonly toMs?: number
    readonly category?: string
    readonly direction?: LedgerDirection
    readonly keyword?: string
  }) => {
    const filters = [eq(ledgerEntries.subject, input.subject)]
    if (input.fromMs !== undefined) {
      filters.push(gte(ledgerEntries.occurredAt, new Date(input.fromMs)))
    }
    if (input.toMs !== undefined) {
      filters.push(lte(ledgerEntries.occurredAt, new Date(input.toMs)))
    }
    if (input.category !== undefined) {
      filters.push(eq(ledgerEntries.category, input.category))
    }
    if (input.direction !== undefined) {
      filters.push(eq(ledgerEntries.direction, input.direction))
    }
    const keyword = input.keyword?.trim().toLowerCase() ?? ""
    if (keyword.length > 0) {
      const like = `%${escapeLike(keyword)}%`
      filters.push(
        sql`(lower(${ledgerEntries.merchant}) like ${like} or lower(${ledgerEntries.note}) like ${like} or lower(${ledgerEntries.category}) like ${like})`,
      )
    }
    return filters
  }

  return {
    async createEntry(record) {
      await db.insert(ledgerEntries).values({
        entryId: record.id,
        subject: record.subject,
        direction: record.direction,
        amountCents: record.amountCents,
        category: record.category,
        merchant: record.merchant,
        note: record.note,
        occurredAt: new Date(record.occurredAtMs),
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async listEntries(input) {
      const rows = await db
        .select()
        .from(ledgerEntries)
        .where(and(...entryFilters(input)))
        .orderBy(desc(ledgerEntries.occurredAt), desc(ledgerEntries.createdAt))
        .limit(input.limit ?? 100)
      return rows.map(toEntry)
    },

    async totalInRange(input) {
      const filters = [
        eq(ledgerEntries.subject, input.subject),
        gte(ledgerEntries.occurredAt, new Date(input.fromMs)),
        lte(ledgerEntries.occurredAt, new Date(input.toMs)),
      ]
      if (input.direction !== undefined) {
        filters.push(eq(ledgerEntries.direction, input.direction))
      }
      if (input.category !== undefined) {
        filters.push(eq(ledgerEntries.category, input.category))
      }
      const rows = await db
        .select({
          total: sql<number>`cast(coalesce(sum(${ledgerEntries.amountCents}), 0) as integer)`,
        })
        .from(ledgerEntries)
        .where(and(...filters))
      return rows[0]?.total ?? 0
    },

    async summarizeByCategory(input) {
      const rows = await db
        .select({
          category: ledgerEntries.category,
          total: sql<number>`cast(coalesce(sum(${ledgerEntries.amountCents}), 0) as integer)`,
          count: sql<number>`cast(count(*) as integer)`,
        })
        .from(ledgerEntries)
        .where(and(...entryFilters(input)))
        .groupBy(ledgerEntries.category)
        .orderBy(desc(sql`sum(${ledgerEntries.amountCents})`), asc(ledgerEntries.category))
      return rows.map((row) => ({
        category: row.category,
        totalCents: row.total,
        count: row.count,
      }))
    },

    async summarizeEntries(input) {
      const rows = await db
        .select({
          count: sql<number>`cast(count(*) as integer)`,
          expenseCents: sql<number>`cast(coalesce(sum(case when ${ledgerEntries.direction} = 'expense' then ${ledgerEntries.amountCents} else 0 end), 0) as integer)`,
          incomeCents: sql<number>`cast(coalesce(sum(case when ${ledgerEntries.direction} = 'income' then ${ledgerEntries.amountCents} else 0 end), 0) as integer)`,
        })
        .from(ledgerEntries)
        .where(and(...entryFilters(input)))
      const row = rows[0]
      return {
        count: row?.count ?? 0,
        expenseCents: row?.expenseCents ?? 0,
        incomeCents: row?.incomeCents ?? 0,
      }
    },

    async upsertBudget(record) {
      const rows = await db
        .insert(ledgerBudgets)
        .values({
          subject: record.subject,
          period: record.period,
          category: record.category,
          amountCents: record.amountCents,
          alertOnOverspend: record.alertOnOverspend,
          createdAt: new Date(record.createdAtMs),
          updatedAt: new Date(record.updatedAtMs),
        })
        .onConflictDoUpdate({
          target: [ledgerBudgets.subject, ledgerBudgets.period, ledgerBudgets.category],
          set: {
            amountCents: record.amountCents,
            alertOnOverspend: record.alertOnOverspend,
            updatedAt: new Date(record.updatedAtMs),
          },
        })
        .returning()
      const row = rows[0]
      return row ? toBudget(row) : record
    },

    async listBudgets(input) {
      const rows = await db
        .select()
        .from(ledgerBudgets)
        .where(
          and(eq(ledgerBudgets.subject, input.subject), eq(ledgerBudgets.period, input.period)),
        )
        .orderBy(asc(ledgerBudgets.category))
      return rows.map(toBudget)
    },

    async getBudget(input) {
      const rows = await db
        .select()
        .from(ledgerBudgets)
        .where(
          and(
            eq(ledgerBudgets.subject, input.subject),
            eq(ledgerBudgets.period, input.period),
            eq(ledgerBudgets.category, input.category),
          ),
        )
        .limit(1)
      const row = rows[0]
      return row ? toBudget(row) : null
    },

    async createSubscription(record) {
      await db.insert(ledgerSubscriptions).values({
        subscriptionId: record.id,
        subject: record.subject,
        name: record.name,
        amountCents: record.amountCents,
        cycle: record.cycle,
        nextChargeAt: record.nextChargeAtMs === null ? null : new Date(record.nextChargeAtMs),
        status: record.status,
        note: record.note,
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async getSubscription(id) {
      const rows = await db
        .select()
        .from(ledgerSubscriptions)
        .where(eq(ledgerSubscriptions.subscriptionId, id))
        .limit(1)
      const row = rows[0]
      return row ? toSubscription(row) : null
    },

    async listSubscriptions(input) {
      const filters = [eq(ledgerSubscriptions.subject, input.subject)]
      if (input.status !== undefined) filters.push(eq(ledgerSubscriptions.status, input.status))
      const rows = await db
        .select()
        .from(ledgerSubscriptions)
        .where(and(...filters))
        .orderBy(asc(ledgerSubscriptions.nextChargeAt), asc(ledgerSubscriptions.name))
        .limit(input.limit ?? 100)
      return rows.map(toSubscription)
    },

    async updateSubscription(input) {
      const patch = input.patch
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (patch.name !== undefined) values["name"] = patch.name
      if (patch.amountCents !== undefined) values["amountCents"] = patch.amountCents
      if (patch.cycle !== undefined) values["cycle"] = patch.cycle
      if (patch.status !== undefined) values["status"] = patch.status
      if (patch.note !== undefined) values["note"] = patch.note
      if (patch.nextChargeAtMs !== undefined) {
        values["nextChargeAt"] =
          patch.nextChargeAtMs === null ? null : new Date(patch.nextChargeAtMs)
      }
      const rows = await db
        .update(ledgerSubscriptions)
        .set(values)
        .where(
          and(
            eq(ledgerSubscriptions.subscriptionId, input.id),
            eq(ledgerSubscriptions.subject, input.subject),
          ),
        )
        .returning()
      const row = rows[0]
      return row ? toSubscription(row) : null
    },
  }
}

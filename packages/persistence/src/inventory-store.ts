import { and, asc, eq, sql } from "drizzle-orm"
import { escapeLike } from "./butler-session-store.js"
import type { ButlerDb } from "./db.js"
import { inventoryItems } from "./schema.js"

export interface InventoryItemRecord {
  readonly id: string
  readonly subject: string
  readonly name: string
  readonly quantity: number
  readonly unit: string
  readonly category: string
  readonly expiresAtMs: number | null
  readonly note: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface InventoryItemPatch {
  readonly name?: string
  readonly quantity?: number
  readonly unit?: string
  readonly category?: string
  readonly expiresAtMs?: number | null
  readonly note?: string
}

export interface InventoryStore {
  readonly create: (record: InventoryItemRecord) => Promise<InventoryItemRecord>
  readonly get: (id: string) => Promise<InventoryItemRecord | null>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly keyword?: string
    readonly limit?: number
  }) => Promise<readonly InventoryItemRecord[]>
  readonly update: (input: {
    readonly id: string
    readonly subject: string
    readonly patch: InventoryItemPatch
  }) => Promise<InventoryItemRecord | null>
  readonly remove: (input: { readonly id: string; readonly subject: string }) => Promise<boolean>
}

function toRecord(row: typeof inventoryItems.$inferSelect): InventoryItemRecord {
  return {
    id: row.itemId,
    subject: row.subject,
    name: row.name,
    quantity: row.quantity,
    unit: row.unit,
    category: row.category,
    expiresAtMs: row.expiresAt?.getTime() ?? null,
    note: row.note,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createInventoryStore(db: ButlerDb): InventoryStore {
  return {
    async create(record) {
      await db.insert(inventoryItems).values({
        itemId: record.id,
        subject: record.subject,
        name: record.name,
        quantity: record.quantity,
        unit: record.unit,
        category: record.category,
        expiresAt: record.expiresAtMs === null ? null : new Date(record.expiresAtMs),
        note: record.note,
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async get(id) {
      const rows = await db
        .select()
        .from(inventoryItems)
        .where(eq(inventoryItems.itemId, id))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listBySubject(input) {
      const filters = [eq(inventoryItems.subject, input.subject)]
      const keyword = input.keyword?.trim().toLowerCase() ?? ""
      if (keyword.length > 0) {
        const like = `%${escapeLike(keyword)}%`
        filters.push(
          sql`(lower(${inventoryItems.name}) like ${like} or lower(${inventoryItems.category}) like ${like} or lower(${inventoryItems.note}) like ${like})`,
        )
      }
      const rows = await db
        .select()
        .from(inventoryItems)
        .where(and(...filters))
        .orderBy(asc(inventoryItems.expiresAt), asc(inventoryItems.createdAt))
        .limit(input.limit ?? 200)
      return rows.map(toRecord)
    },

    async update(input) {
      const patch = input.patch
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (patch.name !== undefined) values["name"] = patch.name
      if (patch.quantity !== undefined) values["quantity"] = patch.quantity
      if (patch.unit !== undefined) values["unit"] = patch.unit
      if (patch.category !== undefined) values["category"] = patch.category
      if (patch.expiresAtMs !== undefined) {
        values["expiresAt"] = patch.expiresAtMs === null ? null : new Date(patch.expiresAtMs)
      }
      if (patch.note !== undefined) values["note"] = patch.note
      const rows = await db
        .update(inventoryItems)
        .set(values)
        .where(and(eq(inventoryItems.itemId, input.id), eq(inventoryItems.subject, input.subject)))
        .returning()
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async remove(input) {
      const rows = await db
        .delete(inventoryItems)
        .where(and(eq(inventoryItems.itemId, input.id), eq(inventoryItems.subject, input.subject)))
        .returning()
      return rows.length > 0
    },
  }
}

import { and, asc, eq, sql } from "drizzle-orm"
import type { ButlerDb } from "./db.js"
import { todos } from "./schema.js"

export type TodoStatus = "open" | "done" | "cancelled"
export type TodoPriority = "low" | "normal" | "high"

export interface TodoRecord {
  readonly id: string
  readonly subject: string
  /** 空字符串表示默认清单；非空表示「搬家」这类个人项目分组。 */
  readonly listName: string
  readonly title: string
  readonly notes: string
  readonly status: TodoStatus
  readonly priority: TodoPriority
  readonly dueAtMs: number | null
  readonly completedAtMs: number | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface TodoPatch {
  readonly title?: string
  readonly notes?: string
  readonly listName?: string
  readonly priority?: TodoPriority
  /** `null` 表示清空截止时间。 */
  readonly dueAtMs?: number | null
  readonly status?: TodoStatus
  readonly completedAtMs?: number | null
}

export interface TodoStore {
  readonly create: (record: TodoRecord) => Promise<TodoRecord>
  readonly get: (id: string) => Promise<TodoRecord | null>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly status?: TodoStatus
    readonly listName?: string
    readonly limit?: number
  }) => Promise<readonly TodoRecord[]>
  /** 未完成、且创建时间早于 `createdBeforeMs` 的待办（「超过 30 天未完成」）。 */
  readonly listStale: (input: {
    readonly subject: string
    readonly createdBeforeMs: number
    readonly limit?: number
  }) => Promise<readonly TodoRecord[]>
  readonly update: (input: {
    readonly id: string
    readonly subject: string
    readonly patch: TodoPatch
  }) => Promise<TodoRecord | null>
  readonly remove: (input: { readonly id: string; readonly subject: string }) => Promise<boolean>
  readonly countOpenBySubject: (subject: string) => Promise<number>
}

function toRecord(row: typeof todos.$inferSelect): TodoRecord {
  return {
    id: row.todoId,
    subject: row.subject,
    listName: row.listName,
    title: row.title,
    notes: row.notes,
    status: row.status as TodoStatus,
    priority: row.priority as TodoPriority,
    dueAtMs: row.dueAt?.getTime() ?? null,
    completedAtMs: row.completedAt?.getTime() ?? null,
    createdAtMs: row.createdAt.getTime(),
    updatedAtMs: row.updatedAt.getTime(),
  }
}

export function createTodoStore(db: ButlerDb): TodoStore {
  return {
    async create(record) {
      await db.insert(todos).values({
        todoId: record.id,
        subject: record.subject,
        listName: record.listName,
        title: record.title,
        notes: record.notes,
        status: record.status,
        priority: record.priority,
        dueAt: record.dueAtMs === null ? null : new Date(record.dueAtMs),
        completedAt: record.completedAtMs === null ? null : new Date(record.completedAtMs),
        createdAt: new Date(record.createdAtMs),
        updatedAt: new Date(record.updatedAtMs),
      })
      return record
    },

    async get(id) {
      const rows = await db.select().from(todos).where(eq(todos.todoId, id)).limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listBySubject(input) {
      const filters = [eq(todos.subject, input.subject)]
      if (input.status !== undefined) filters.push(eq(todos.status, input.status))
      if (input.listName !== undefined) filters.push(eq(todos.listName, input.listName))
      const rows = await db
        .select()
        .from(todos)
        .where(and(...filters))
        .orderBy(asc(todos.dueAt), asc(todos.createdAt))
        .limit(input.limit ?? 100)
      return rows.map(toRecord)
    },

    async listStale(input) {
      const rows = await db
        .select()
        .from(todos)
        .where(
          and(
            eq(todos.subject, input.subject),
            eq(todos.status, "open"),
            sql`${todos.createdAt} <= ${new Date(input.createdBeforeMs)}`,
          ),
        )
        .orderBy(asc(todos.createdAt))
        .limit(input.limit ?? 100)
      return rows.map(toRecord)
    },

    async update(input) {
      const patch = input.patch
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (patch.title !== undefined) values["title"] = patch.title
      if (patch.notes !== undefined) values["notes"] = patch.notes
      if (patch.listName !== undefined) values["listName"] = patch.listName
      if (patch.priority !== undefined) values["priority"] = patch.priority
      if (patch.status !== undefined) values["status"] = patch.status
      if (patch.dueAtMs !== undefined) {
        values["dueAt"] = patch.dueAtMs === null ? null : new Date(patch.dueAtMs)
      }
      if (patch.completedAtMs !== undefined) {
        values["completedAt"] = patch.completedAtMs === null ? null : new Date(patch.completedAtMs)
      }
      const rows = await db
        .update(todos)
        .set(values)
        .where(and(eq(todos.todoId, input.id), eq(todos.subject, input.subject)))
        .returning()
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async remove(input) {
      const rows = await db
        .delete(todos)
        .where(and(eq(todos.todoId, input.id), eq(todos.subject, input.subject)))
        .returning()
      return rows.length > 0
    },

    async countOpenBySubject(subject) {
      const rows = await db
        .select({ count: sql<number>`cast(count(*) as integer)` })
        .from(todos)
        .where(and(eq(todos.subject, subject), eq(todos.status, "open")))
      return rows[0]?.count ?? 0
    },
  }
}

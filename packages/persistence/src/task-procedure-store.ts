import { and, desc, eq } from "drizzle-orm"
import type {
  ProcedureRecord,
  ProcedureStepTemplate,
  TaskRecord,
  TaskStatus,
} from "@butler/domain/knowledge/task-procedure.js"
import type { ButlerDb } from "./db.js"
import { procedures, tasks } from "./schema.js"

export interface ProcedureStore {
  readonly create: (record: ProcedureRecord) => Promise<ProcedureRecord>
  readonly get: (procedureId: string) => Promise<ProcedureRecord | null>
  readonly list: (limit?: number, offset?: number) => Promise<readonly ProcedureRecord[]>
}

export interface TaskStore {
  readonly create: (record: TaskRecord) => Promise<TaskRecord>
  readonly get: (taskId: string) => Promise<TaskRecord | null>
  readonly update: (record: TaskRecord) => Promise<TaskRecord>
  /** Atomic compare-and-update for one procedure step token. */
  readonly compareAndAdvance?: (args: {
    readonly next: TaskRecord
    readonly expectedUpdatedAt: number
    readonly expectedProcedureId: string
    readonly expectedStepIndex: number
  }) => Promise<boolean>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly status?: TaskStatus
    readonly limit?: number
    readonly offset?: number
  }) => Promise<readonly TaskRecord[]>
}

function toProcedure(row: typeof procedures.$inferSelect): ProcedureRecord {
  return {
    id: row.procedureId,
    name: row.name,
    version: row.version,
    steps: row.steps as readonly ProcedureStepTemplate[],
    createdAt: row.createdAt.getTime(),
  }
}

function toTask(row: typeof tasks.$inferSelect): TaskRecord {
  return {
    id: row.taskId,
    subject: row.subject,
    title: row.title,
    goal: row.goal,
    status: row.status as TaskStatus,
    conversationId: row.conversationId,
    procedureId: row.procedureId,
    procedureStepIndex: row.procedureStepIndex,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  }
}

export function createProcedureStore(db: ButlerDb): ProcedureStore {
  return {
    async create(record) {
      await db.insert(procedures).values({
        procedureId: record.id,
        name: record.name,
        version: record.version,
        steps: record.steps,
        createdAt: new Date(record.createdAt),
      })
      return record
    },
    async get(procedureId) {
      const rows = await db
        .select()
        .from(procedures)
        .where(eq(procedures.procedureId, procedureId))
        .limit(1)
      const row = rows[0]
      return row ? toProcedure(row) : null
    },
    async list(limit = 50, offset = 0) {
      const rows = await db
        .select()
        .from(procedures)
        .orderBy(desc(procedures.createdAt))
        .limit(limit)
        .offset(Math.max(offset, 0))
      return rows.map(toProcedure)
    },
  }
}

export function createTaskStore(db: ButlerDb): TaskStore {
  return {
    async create(record) {
      await db.insert(tasks).values({
        taskId: record.id,
        subject: record.subject,
        title: record.title,
        goal: record.goal,
        status: record.status,
        conversationId: record.conversationId,
        procedureId: record.procedureId,
        procedureStepIndex: record.procedureStepIndex,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date(record.updatedAt),
      })
      return record
    },
    async get(taskId) {
      const rows = await db.select().from(tasks).where(eq(tasks.taskId, taskId)).limit(1)
      const row = rows[0]
      return row ? toTask(row) : null
    },
    async update(record) {
      await db
        .update(tasks)
        .set({
          title: record.title,
          goal: record.goal,
          status: record.status,
          conversationId: record.conversationId,
          procedureId: record.procedureId,
          procedureStepIndex: record.procedureStepIndex,
          updatedAt: new Date(record.updatedAt),
        })
        .where(eq(tasks.taskId, record.id))
      return record
    },
    async compareAndAdvance({ next, expectedUpdatedAt, expectedProcedureId, expectedStepIndex }) {
      const rows = await db
        .update(tasks)
        .set({
          title: next.title,
          goal: next.goal,
          status: next.status,
          conversationId: next.conversationId,
          procedureId: next.procedureId,
          procedureStepIndex: next.procedureStepIndex,
          updatedAt: new Date(next.updatedAt),
        })
        .where(
          and(
            eq(tasks.taskId, next.id),
            eq(tasks.updatedAt, new Date(expectedUpdatedAt)),
            eq(tasks.procedureId, expectedProcedureId),
            eq(tasks.procedureStepIndex, expectedStepIndex),
            eq(tasks.status, "open"),
          ),
        )
        .returning()
      return rows.length === 1
    },
    async listBySubject(input) {
      const limit = input.limit ?? 50
      const offset = Math.max(input.offset ?? 0, 0)
      const rows = input.status
        ? await db
            .select()
            .from(tasks)
            .where(and(eq(tasks.subject, input.subject), eq(tasks.status, input.status)))
            .orderBy(desc(tasks.updatedAt))
            .limit(limit)
            .offset(offset)
        : await db
            .select()
            .from(tasks)
            .where(eq(tasks.subject, input.subject))
            .orderBy(desc(tasks.updatedAt))
            .limit(limit)
            .offset(offset)
      return rows.map(toTask)
    },
  }
}

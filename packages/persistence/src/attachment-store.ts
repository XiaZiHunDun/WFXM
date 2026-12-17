import { and, desc, eq, sql } from "drizzle-orm"
import type {
  AttachmentKind,
  AttachmentParseStatus,
  AttachmentProvenance,
  AttachmentRecord,
} from "@butler/domain/knowledge/attachment.js"
import { escapeLike } from "./butler-session-store.js"
import type { ButlerDb } from "./db.js"
import { attachments } from "./schema.js"

export interface AttachmentStore {
  readonly create: (record: AttachmentRecord) => Promise<AttachmentRecord>
  readonly get: (attachmentId: string) => Promise<AttachmentRecord | null>
  readonly listBySubject: (input: {
    readonly subject: string
    readonly limit?: number
    readonly offset?: number
    /** 文件名关键词（大小写不敏感，LIKE 通配符按字面处理）。 */
    readonly query?: string
  }) => Promise<readonly AttachmentRecord[]>
  readonly delete: (attachmentId: string) => Promise<boolean>
}

function toRecord(row: typeof attachments.$inferSelect): AttachmentRecord {
  return {
    id: row.attachmentId,
    subject: row.subject,
    filename: row.filename,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    kind: row.kind as AttachmentKind,
    storagePath: row.storagePath,
    extractedText: row.extractedText,
    parseStatus: row.parseStatus as AttachmentParseStatus,
    parseError: row.parseError,
    provenance: (row.provenance ?? {}) as AttachmentProvenance,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  }
}

export function createAttachmentStore(db: ButlerDb): AttachmentStore {
  return {
    async create(record) {
      await db.insert(attachments).values({
        attachmentId: record.id,
        subject: record.subject,
        filename: record.filename,
        mimeType: record.mimeType,
        byteSize: record.byteSize,
        kind: record.kind,
        storagePath: record.storagePath,
        extractedText: record.extractedText,
        parseStatus: record.parseStatus,
        parseError: record.parseError,
        provenance: record.provenance,
        createdAt: new Date(record.createdAt),
        updatedAt: new Date(record.updatedAt),
      })
      return record
    },

    async get(attachmentId) {
      const rows = await db
        .select()
        .from(attachments)
        .where(eq(attachments.attachmentId, attachmentId))
        .limit(1)
      const row = rows[0]
      return row ? toRecord(row) : null
    },

    async listBySubject(input) {
      const limit = input.limit ?? 50
      const offset = Math.max(input.offset ?? 0, 0)
      const conditions = [eq(attachments.subject, input.subject)]
      const query = input.query?.trim().toLowerCase() ?? ""
      if (query.length > 0) {
        conditions.push(sql`lower(${attachments.filename}) like ${`%${escapeLike(query)}%`}`)
      }
      const rows = await db
        .select()
        .from(attachments)
        .where(and(...conditions))
        .orderBy(desc(attachments.createdAt))
        .limit(limit)
        .offset(offset)
      return rows.map(toRecord)
    },

    async delete(attachmentId) {
      const deleted = await db
        .delete(attachments)
        .where(eq(attachments.attachmentId, attachmentId))
        .returning()
      return deleted.length > 0
    },
  }
}

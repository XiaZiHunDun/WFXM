import { randomBytes } from "node:crypto"
import {
  ERROR_CODES,
  resolveErrorCode,
  type TraceErrorCode,
} from "@butler/domain/observability/error-codes.js"
import type {
  IncidentListFilter,
  IncidentRecord,
  IncidentStage,
  IncidentStats,
  IncidentStatsFilter,
  IncidentStore,
  SupportTicketStore,
} from "@butler/persistence"

/**
 * Phase 1 手机端异常定位：生成面向用户的 `IN-XXXXXX` 编号、脱敏并落库。
 *
 * 运行时 / 频道层只通过这个服务记录失败，不直接依赖数据库。写库失败时仍
 * 返回编号并写 JSON/stderr 日志，保证用户始终能把编号报给运营。
 */

/** Crockford Base32（去掉 I/L/O/U），6 位约 10 亿组合。 */
const ID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ID_LENGTH = 6
const DEFAULT_WITHIN_MS = 24 * 60 * 60 * 1000
const MAX_SUMMARY_CHARS = 200
const MAX_NOTE_CHARS = 500

/**
 * `detail` 只允许这些字段进入数据库；其余（消息原文、密钥、文件内容、
 * 堆栈等）一律丢弃。`parameterKeys` 只存参数名，不存参数值。
 */
const DETAIL_ALLOWLIST: ReadonlySet<string> = new Set([
  "model",
  "durationMs",
  "toolName",
  "parameterKeys",
  "fileSize",
  "mimeType",
  "retryCount",
  "delegated",
  "toolCalls",
  "phase",
  "traceRef",
  "promptChars",
  "statusCode",
  "route",
  "configKey",
  "reasonCode",
])

export interface RecordIncidentInput {
  readonly stage: IncidentStage
  /** 显式错误码；缺省时由 `error` 推导。 */
  readonly errorCode?: TraceErrorCode
  /** 原始异常只用于推导错误码，不会进入数据库或用户回复。 */
  readonly error?: unknown
  readonly turnId?: string | null
  readonly messageId?: string | null
  readonly conversationId?: string | null
  readonly subject?: string
  readonly projectId?: string | null
  readonly taskId?: string | null
  readonly runId?: string | null
  readonly stepId?: string | null
  readonly toolName?: string | null
  /** 脱敏后的一句话原因；缺省用错误码标题。 */
  readonly summary?: string
  readonly detail?: Readonly<Record<string, unknown>>
  readonly appVersion?: string | null
}

export interface RecordIncidentResult {
  readonly incidentId: string
  /** false 表示写库失败或未配置存储，但编号仍然有效。 */
  readonly persisted: boolean
}

export interface CreateFeedbackInput {
  /** 不传时取该 owner 最近 24 小时最近一条 open incident。 */
  readonly incidentId?: string
  readonly subject: string
  /** 用户主动输入的补充说明；脱敏截断后保存。 */
  readonly note?: string
}

export interface CreateFeedbackResult {
  readonly ticketId: string
  readonly incidentId: string
  /** false 表示写库失败或未配置存储，但反馈编号仍然有效。 */
  readonly persisted: boolean
  /** true 表示复用了同一 incident 未关闭的反馈，避免刷单。 */
  readonly reused: boolean
}

export interface IncidentService {
  readonly record: (input: RecordIncidentInput) => Promise<RecordIncidentResult>
  /** 最近 24 小时（可覆盖）该 owner 最近一条 open incident。 */
  readonly findLastIncident: (
    subject: string,
    withinMs?: number,
  ) => Promise<IncidentRecord | null>
  readonly findIncident: (
    incidentId: string,
    subject?: string,
  ) => Promise<IncidentRecord | null>
  /** 运营列表：按 subject/stage/status/时间窗过滤。 */
  readonly listIncidents: (
    filter?: IncidentListFilter,
  ) => Promise<readonly IncidentRecord[]>
  /** 运营聚合：按错误码 / 阶段 / 版本计数；未配置存储时返回 null。 */
  readonly stats: (filter?: IncidentStatsFilter) => Promise<IncidentStats | null>
  /** 用户反馈；找不到可归属的 incident 或跨 owner 时返回 null。 */
  readonly createFeedback: (
    input: CreateFeedbackInput,
  ) => Promise<CreateFeedbackResult | null>
}

export interface IncidentLogger {
  info: (message: string, extra?: unknown) => void
  warn: (message: string, extra?: unknown) => void
  error: (message: string, error: unknown) => void
}

const defaultLogger: IncidentLogger = {
  info: (message, extra) => {
    // eslint-disable-next-line no-console -- operator-facing incident log
    console.info(message, extra ?? "")
  },
  warn: (message, extra) => {
    // eslint-disable-next-line no-console -- operator-facing incident log
    console.warn(message, extra ?? "")
  },
  error: (message, error) => {
    // eslint-disable-next-line no-console -- operator-facing incident log
    console.error(message, error)
  },
}

export interface CreateIncidentServiceOptions {
  readonly now?: () => number
  readonly logger?: IncidentLogger
  readonly appVersion?: string | null
  /** 用户反馈存储；未注入时仍生成反馈编号但不落库。 */
  readonly feedbackStore?: SupportTicketStore | null
}

function randomSuffix(): string {
  const bytes = randomBytes(ID_LENGTH)
  let suffix = ""
  for (let i = 0; i < ID_LENGTH; i += 1) {
    suffix += ID_ALPHABET[(bytes[i] ?? 0) % ID_ALPHABET.length]
  }
  return suffix
}

function randomIncidentId(): string {
  return `IN-${randomSuffix()}`
}

function randomTicketId(): string {
  return `FB-${randomSuffix()}`
}

function fallbackIncidentId(turnId: string | null | undefined): string {
  const base = (turnId ?? "").replace(/[^a-zA-Z0-9]/g, "").toUpperCase()
  return `IN-${base.padEnd(ID_LENGTH, "0").slice(0, ID_LENGTH)}`
}

function fallbackTicketId(incidentId: string): string {
  const base = incidentId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase()
  return `FB-${base.padEnd(ID_LENGTH, "0").slice(0, ID_LENGTH)}`
}

/** 只保留 allowlist 字段与标量值；数组仅用于参数名/重试等短字符串。 */
export function redactIncidentDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (detail === undefined) return out
  for (const [key, value] of Object.entries(detail)) {
    if (!DETAIL_ALLOWLIST.has(key)) continue
    if (typeof value === "string") {
      out[key] =
        value.length > MAX_SUMMARY_CHARS ? `${value.slice(0, MAX_SUMMARY_CHARS)}…` : value
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value
    } else if (typeof value === "boolean") {
      out[key] = value
    } else if (Array.isArray(value)) {
      out[key] = value
        .filter((item): item is string => typeof item === "string")
        .slice(0, 30)
        .map((item) => (item.length > 60 ? `${item.slice(0, 60)}…` : item))
    }
  }
  return out
}

/** 折叠换行、裁剪长度；调用方应传入 owner-safe 文案。 */
export function sanitizeIncidentSummary(summary: string): string {
  const collapsed = summary.replace(/\s+/g, " ").trim()
  return collapsed.length > MAX_SUMMARY_CHARS
    ? `${collapsed.slice(0, MAX_SUMMARY_CHARS)}…`
    : collapsed
}

/** 反馈补充说明只保留可读文本：脱敏常见密钥、去掉控制字符、折叠空白并截断。 */
export function sanitizeFeedbackNote(note: string | undefined): string {
  const collapsed = (note ?? "")
    .replace(/\b(sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, "$1-***")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
  return collapsed.length > MAX_NOTE_CHARS ? `${collapsed.slice(0, MAX_NOTE_CHARS)}…` : collapsed
}

export function createIncidentService(
  store: IncidentStore | null,
  options: CreateIncidentServiceOptions = {},
): IncidentService {
  const now = options.now ?? (() => Date.now())
  const logger = options.logger ?? defaultLogger
  const feedbackStore = options.feedbackStore ?? null
  const appVersion =
    options.appVersion ??
    process.env["BUTLER_APP_VERSION"] ??
    process.env["GIT_COMMIT"] ??
    null

  async function reserveId(turnId: string | null | undefined): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = randomIncidentId()
      if (store === null) return candidate
      const existing = await store.getById(candidate).catch(() => null)
      if (existing === null) return candidate
    }
    return fallbackIncidentId(turnId)
  }

  async function reserveTicketId(incidentId: string): Promise<string> {
    if (feedbackStore === null) return randomTicketId()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = randomTicketId()
      const existing = await feedbackStore.getById(candidate).catch(() => null)
      if (existing === null) return candidate
    }
    return fallbackTicketId(incidentId)
  }

  return {
    async record(input) {
      const code = input.errorCode ?? resolveErrorCode(input.error)
      const nowMs = now()
      const incidentId = await reserveId(input.turnId)
      const summary = sanitizeIncidentSummary(input.summary ?? ERROR_CODES[code].title)
      const detail = redactIncidentDetail(input.detail)
      const updatedAt = new Date(nowMs)

      if (store === null) {
        logger.warn(
          `[incident] no-store id=${incidentId} stage=${input.stage} code=${code} turnId=${
            input.turnId ?? "-"
          }`,
        )
        return { incidentId, persisted: false }
      }

      try {
        const stored = await store.record({
          incidentId,
          stage: input.stage,
          errorCode: code,
          createdAt: updatedAt,
          lastSeenAt: updatedAt,
          turnId: input.turnId ?? null,
          messageId: input.messageId ?? null,
          conversationId: input.conversationId ?? null,
          subject: input.subject ?? "",
          projectId: input.projectId ?? null,
          taskId: input.taskId ?? null,
          runId: input.runId ?? null,
          stepId: input.stepId ?? null,
          toolName: input.toolName ?? null,
          summary,
          detail,
          appVersion,
        })
        logger.info(
          `[incident] recorded id=${stored.incidentId} stage=${input.stage} code=${code} turnId=${
            input.turnId ?? "-"
          }`,
        )
        return { incidentId: stored.incidentId, persisted: true }
      } catch (error) {
        // 写库失败不阻塞用户：编号仍然返回，运营可凭日志里的编号追查。
        logger.error(
          `[incident] persist-failed id=${incidentId} stage=${input.stage} code=${code}`,
          error,
        )
        return { incidentId, persisted: false }
      }
    },

    async findLastIncident(subject, withinMs = DEFAULT_WITHIN_MS) {
      if (store === null) return null
      try {
        return await store.findLastOpen(subject, now() - withinMs)
      } catch (error) {
        logger.error("[incident] find-last-failed", error)
        return null
      }
    },

    async findIncident(incidentId, subject) {
      if (store === null) return null
      try {
        const record = await store.getById(incidentId.trim().toUpperCase())
        if (record === null) return null
        if (subject !== undefined && record.subject !== subject) return null
        return record
      } catch (error) {
        logger.error("[incident] find-failed", error)
        return null
      }
    },

    async listIncidents(filter = {}) {
      if (store === null) return []
      try {
        return await store.list(filter)
      } catch (error) {
        logger.error("[incident] list-failed", error)
        return []
      }
    },

    async stats(filter = {}) {
      if (store === null) return null
      try {
        return await store.stats(filter)
      } catch (error) {
        logger.error("[incident] stats-failed", error)
        return null
      }
    },

    async createFeedback(input) {
      if (store === null) return null
      const subject = input.subject
      const requestedId = input.incidentId?.trim().toUpperCase()
      const incident =
        requestedId === undefined || requestedId === ""
          ? await store.findLastOpen(subject, now() - DEFAULT_WITHIN_MS).catch(() => null)
          : await store.getById(requestedId).catch(() => null)
      // 越权保护：只能对同一 owner 的 incident 提交反馈。
      if (incident === null || incident.subject !== subject) return null

      const note = sanitizeFeedbackNote(input.note)

      if (feedbackStore !== null) {
        try {
          const existing = await feedbackStore.findOpenByIncident(incident.incidentId, subject)
          if (existing !== null) {
            return {
              ticketId: existing.ticketId,
              incidentId: incident.incidentId,
              persisted: true,
              reused: true,
            }
          }
        } catch (error) {
          logger.error("[feedback] lookup-failed", error)
        }
      }

      const ticketId = await reserveTicketId(incident.incidentId)
      if (feedbackStore === null) {
        logger.warn(`[feedback] no-store ticket=${ticketId} incident=${incident.incidentId}`)
        return { ticketId, incidentId: incident.incidentId, persisted: false, reused: false }
      }

      try {
        const stored = await feedbackStore.create({
          ticketId,
          incidentId: incident.incidentId,
          subject,
          note,
          createdAt: new Date(now()),
        })
        logger.info(
          `[feedback] recorded ticket=${stored.ticketId} incident=${incident.incidentId}`,
        )
        return {
          ticketId: stored.ticketId,
          incidentId: incident.incidentId,
          persisted: true,
          reused: false,
        }
      } catch (error) {
        logger.error(
          `[feedback] persist-failed ticket=${ticketId} incident=${incident.incidentId}`,
          error,
        )
        return { ticketId, incidentId: incident.incidentId, persisted: false, reused: false }
      }
    },
  }
}

import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  uuid,
  index,
  uniqueIndex,
  primaryKey,
  doublePrecision,
} from "drizzle-orm/pg-core"

export const eventStore = pgTable(
  "event_store",
  {
    eventId: uuid("event_id").primaryKey().notNull(),
    streamId: text("stream_id").notNull(),
    streamType: text("stream_type").notNull(),
    streamVersion: integer("stream_version").notNull(),
    eventType: text("event_type").notNull(),
    eventVersion: integer("event_version").notNull(),
    payload: jsonb("payload").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    causationId: text("causation_id"),
    correlationId: text("correlation_id").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id").notNull(),
  },
  (t) => ({
    streamIdx: index("event_store_stream_idx").on(t.streamId, t.streamVersion),
    streamUniq: uniqueIndex("event_store_stream_uniq").on(t.streamId, t.streamVersion),
  }),
)

export const outbox = pgTable(
  "outbox",
  {
    messageId: uuid("message_id").primaryKey().notNull(),
    streamId: text("stream_id").notNull(),
    aggregateType: text("aggregate_type").notNull(),
    payload: jsonb("payload").notNull(),
    status: text("status").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => ({
    statusIdx: index("outbox_status_idx").on(t.status, t.nextAttemptAt),
    leaseIdx: index("outbox_lease_idx").on(t.leaseUntil),
  }),
)

export const snapshots = pgTable("snapshots", {
  streamId: text("stream_id").primaryKey().notNull(),
  streamVersion: integer("stream_version").notNull(),
  payload: jsonb("payload").notNull(),
  takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
})

export const projections = pgTable("projections", {
  projectionName: text("projection_name").primaryKey().notNull(),
  version: integer("version").notNull(),
  state: jsonb("state").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})

export const conversations = pgTable("conversations", {
  conversationId: text("conversation_id").primaryKey().notNull(),
  projectId: text("project_id"),
  subject: text("subject").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})

export const messages = pgTable(
  "messages",
  {
    messageId: uuid("message_id").primaryKey().notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.conversationId),
    role: text("role").notNull(),
    content: jsonb("content").notNull(),
    triggerSource: text("trigger_source"),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    conversationIdx: index("messages_conversation_idx").on(t.conversationId, t.createdAt),
    idempotencyUniq: uniqueIndex("messages_idempotency_uniq").on(t.idempotencyKey),
  }),
)

export const runs = pgTable(
  "runs",
  {
    runId: uuid("run_id").primaryKey().notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.conversationId),
    parentRunId: uuid("parent_run_id"),
    triggerSource: text("trigger_source").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    subject: text("subject").notNull(),
    goal: text("goal").notNull(),
    status: text("status").notNull(),
    budget: jsonb("budget").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    idempotencyUniq: uniqueIndex("runs_idempotency_uniq").on(t.idempotencyKey),
    conversationIdx: index("runs_conversation_idx").on(t.conversationId, t.createdAt),
  }),
)

export const steps = pgTable(
  "steps",
  {
    stepId: uuid("step_id").primaryKey().notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.runId),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    runIdx: index("steps_run_idx").on(t.runId, t.createdAt),
  }),
)

export const scopedGrants = pgTable(
  "scoped_grants",
  {
    grantId: uuid("grant_id").primaryKey().notNull(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.runId),
    subject: text("subject").notNull(),
    scope: jsonb("scope").notNull(),
    remainingUses: integer("remaining_uses"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** When true, Child Run may receive a narrowed copy of this grant. Default false. */
    delegable: boolean("delegable").notNull().default(false),
    /** Waiting approval Step that issued this grant; null for Owner-preconfigured grants. */
    approvalId: uuid("approval_id"),
    /** Elevated sandbox profile when Grant lifts provider default isolation. */
    sandboxProfile: text("sandbox_profile"),
    /** host:port egress allowlist when sandboxProfile is network-allowlist (P2b). */
    networkAllowlist: jsonb("network_allowlist").$type<readonly string[] | null>(),
    /** D2.2: first-class capability column (DESIGN §10.3). Source-of-truth mirror of
     * scope->'capabilities'->0; nullable for legacy rows until backfill is verified. */
    capability: text("capability"),
  },
  (t) => ({
    runIdx: index("scoped_grants_run_idx").on(t.runId, t.expiresAt),
    approvalIdx: index("scoped_grants_approval_idx").on(t.approvalId),
  }),
)

export const auditEvents = pgTable(
  "audit_events",
  {
    auditId: uuid("audit_id").primaryKey().notNull(),
    runId: uuid("run_id"),
    conversationId: text("conversation_id"),
    action: text("action").notNull(),
    subject: text("subject").notNull(),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // D63 T3 (audit #9 F-04): optional correlation_id column for
    // request-scoped audit trail. Migration 0013 adds this column.
    // Nullable in the schema so existing emit sites (without
    // correlationId) keep working; future cycles thread correlationId
    // through the remaining ~15 emit sites.
    correlationId: text("correlation_id"),
    // D71 T1 (audit #12 CQ-009 / SO-001): actor column for owner identity.
    // Pre-D71 the subject column overloaded tool name + owner identity;
    // auditFatigueReader was forced to hardcode actor='owner' because
    // there was no schema-level actor field. Migration 0014 adds this
    // column with backfill to 'owner' for existing rows. Emit sites
    // now thread actor separately from subject; default 'owner' for
    // sites that don't yet pass it (preserves D70 T3 sentinel behavior).
    actor: text("actor").notNull().default("owner"),
  },
  (t) => ({
    conversationIdx: index("audit_events_conversation_idx").on(t.conversationId, t.createdAt),
    runIdx: index("audit_events_run_idx").on(t.runId, t.createdAt),
    // D71 T1: actor index mirrors the (conversation, createdAt) pattern
    // for owner-actor queries. listRecentAuditEvents({ actor }) uses
    // sequential scan today; the index lands now so post-migration
    // queries don't regress.
    actorIdx: index("audit_events_actor_idx").on(t.actor, t.createdAt),
  }),
)

/**
 * Phase 5 P0: durable local trace events. Mirrors `TraceEvent` from
 * `@butler/domain/observability/local-trace.js`. No foreign keys on
 * purpose — traces must outlive Run / conversation cleanup, and writes
 * must not be coupled to insert ordering.
 */
export const traceEvents = pgTable(
  "trace_events",
  {
    id: uuid("id").primaryKey().notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    turnId: text("turn_id"),
    conversationId: text("conversation_id"),
    runId: text("run_id"),
    stepId: text("step_id"),
    parentRunId: text("parent_run_id"),
    subject: text("subject"),
    triggerSource: text("trigger_source"),
    capability: text("capability"),
    policyDecision: text("policy_decision"),
    grantId: text("grant_id"),
    waitingStepId: text("waiting_step_id"),
    durationMs: integer("duration_ms"),
    tokenInput: integer("token_input"),
    tokenOutput: integer("token_output"),
    tokenTotal: integer("token_total"),
    costUsd: doublePrecision("cost_usd"),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    createdIdx: index("trace_events_created_idx").on(t.createdAt),
    runIdx: index("trace_events_run_idx").on(t.runId, t.createdAt),
    conversationIdx: index("trace_events_conversation_idx").on(t.conversationId, t.createdAt),
    turnIdx: index("trace_events_turn_idx").on(t.turnId, t.createdAt),
    kindIdx: index("trace_events_kind_idx").on(t.kind, t.createdAt),
  }),
)

export const durableMemories = pgTable(
  "durable_memories",
  {
    memoryId: uuid("memory_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    content: text("content").notNull(),
    sourceKind: text("source_kind").notNull(),
    status: text("status").notNull(),
    confidence: doublePrecision("confidence").notNull(),
    provenance: jsonb("provenance").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // D42 §12 G4 auto-promote (append-only; see migration 0012).
    promotedBy: text("promoted_by"), // 'owner' | 'sweeper' | null
    promotedAt: timestamp("promoted_at", { withTimezone: true }),
    rolledBackBy: text("rolled_back_by"),
    rolledBackAt: timestamp("rolled_back_at", { withTimezone: true }),
    rollbackReason: text("rollback_reason"),
    memoryKind: text("memory_kind").notNull().default("legacy"),
    canonicalKey: text("canonical_key"),
    payload: jsonb("payload"),
    supersedesMemoryId: uuid("supersedes_memory_id"),
    consolidatedIntoMemoryId: uuid("consolidated_into_memory_id"),
  },
  (t) => ({
    subjectStatusIdx: index("durable_memories_subject_status_idx").on(
      t.subject,
      t.status,
      t.updatedAt,
    ),
    expiresIdx: index("durable_memories_expires_idx").on(t.expiresAt),
  }),
)

export const documents = pgTable(
  "documents",
  {
    documentId: uuid("document_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    title: text("title").notNull(),
    format: text("format").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    extractedText: text("extracted_text").notNull(),
    status: text("status").notNull(),
    failureReason: text("failure_reason"),
    provenance: jsonb("provenance").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectUpdatedIdx: index("documents_subject_updated_idx").on(t.subject, t.updatedAt),
  }),
)

export const attachments = pgTable(
  "attachments",
  {
    attachmentId: uuid("attachment_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    kind: text("kind").notNull(),
    storagePath: text("storage_path").notNull(),
    extractedText: text("extracted_text").notNull().default(""),
    parseStatus: text("parse_status").notNull(),
    parseError: text("parse_error"),
    provenance: jsonb("provenance").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectCreatedIdx: index("attachments_subject_created_idx").on(t.subject, t.createdAt),
  }),
)

/**
 * 统一产物库：upload（附件）/ generated（Agent 生成）/ cache（频道缓存）。
 * `storage_path` 相对 artifacts root，形如 `<source>/<artifactId>/<filename>`。
 */
export const artifacts = pgTable(
  "artifacts",
  {
    artifactId: uuid("artifact_id").primaryKey().notNull(),
    source: text("source").notNull(),
    subject: text("subject").notNull().default(""),
    conversationId: text("conversation_id"),
    runId: text("run_id"),
    projectId: text("project_id"),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    sha256: text("sha256").notNull(),
    storagePath: text("storage_path").notNull(),
    metadata: jsonb("metadata").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => ({
    sourceCreatedIdx: index("artifacts_source_created_idx").on(t.source, t.createdAt),
    subjectCreatedIdx: index("artifacts_subject_created_idx").on(t.subject, t.createdAt),
    expiresIdx: index("artifacts_expires_idx").on(t.expiresAt),
  }),
)

/**
 * Phase 15: installed capability records. `project_id` is `''` for global
 * scope so the unique index can cover both scopes without NULL semantics.
 */
export const capabilityInstalls = pgTable(
  "capability_installs",
  {
    id: text("id").primaryKey().notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    scopeKind: text("scope_kind").notNull(),
    projectId: text("project_id").notNull().default(""),
    source: jsonb("source").notNull(),
    manifest: jsonb("manifest").notNull(),
    digest: text("digest").notNull(),
    status: text("status").notNull(),
    exposure: text("exposure").notNull(),
    installedBy: text("installed_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    lastError: text("last_error"),
    previousManifest: jsonb("previous_manifest"),
    previousDigest: text("previous_digest"),
    previousContent: text("previous_content"),
  },
  (t) => ({
    scopeUniq: uniqueIndex("capability_installs_scope_uniq").on(
      t.kind,
      t.name,
      t.scopeKind,
      t.projectId,
    ),
    statusIdx: index("capability_installs_status_idx").on(t.status, t.updatedAt),
  }),
)

/** Phase 15: pending/decided capability install requests. */
export const capabilityRequests = pgTable(
  "capability_requests",
  {
    requestId: text("request_id").primaryKey().notNull(),
    action: text("action").notNull(),
    capabilityId: text("capability_id").notNull(),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    scopeKind: text("scope_kind").notNull(),
    projectId: text("project_id").notNull().default(""),
    payload: jsonb("payload").notNull(),
    status: text("status").notNull(),
    requestedBy: text("requested_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: text("decided_by"),
    reason: text("reason"),
  },
  (t) => ({
    pendingIdx: index("capability_requests_pending_idx").on(t.status, t.createdAt),
  }),
)

export const projectKnowledgeItems = pgTable(
  "project_knowledge_items",
  {
    itemId: uuid("item_id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    kind: text("kind").notNull(),
    body: text("body").notNull(),
    byteSize: integer("byte_size").notNull(),
    provenance: jsonb("provenance").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    projectUpdatedIdx: index("project_knowledge_items_project_updated_idx").on(
      t.projectId,
      t.updatedAt,
    ),
  }),
)

export const procedures = pgTable(
  "procedures",
  {
    procedureId: uuid("procedure_id").primaryKey().notNull(),
    name: text("name").notNull(),
    version: integer("version").notNull(),
    steps: jsonb("steps").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    nameVersionUniq: uniqueIndex("procedures_name_version_uniq").on(t.name, t.version),
  }),
)

export const tasks = pgTable(
  "tasks",
  {
    taskId: uuid("task_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    title: text("title").notNull(),
    goal: text("goal").notNull(),
    status: text("status").notNull(),
    conversationId: text("conversation_id"),
    procedureId: uuid("procedure_id"),
    procedureStepIndex: integer("procedure_step_index"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectStatusIdx: index("tasks_subject_status_idx").on(t.subject, t.status, t.updatedAt),
  }),
)

/**
 * P4.2: butler-layer sessions. Owned by the butler runtime; agent-rag only
 * stores projections derived from these transcripts.
 */
export const butlerSessions = pgTable("butler_sessions", {
  conversationId: text("conversation_id").primaryKey().notNull(),
  userId: text("user_id").notNull(),
  projectId: text("project_id"),
  messages: jsonb("messages").notNull(),
  summary: text("summary"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
})

/**
 * P4.1: pi task-layer sessions. The task layer is stateless; this table is the
 * butler-side durable snapshot store (messages + pending approval step).
 */
export const taskSessions = pgTable(
  "task_sessions",
  {
    taskId: text("task_id").primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    cwd: text("cwd").notNull(),
    status: text("status").notNull(),
    snapshot: jsonb("snapshot").notNull(),
    pendingStep: jsonb("pending_step"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    statusUpdatedIdx: index("task_sessions_status_updated_idx").on(t.status, t.updatedAt),
  }),
)

/**
 * Phase 2 C1: owner reminders created from chat. The reminder worker sends
 * plain text only — no tool execution, no side effects.
 */
export const reminders = pgTable(
  "reminders",
  {
    reminderId: uuid("reminder_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    wechatUserId: text("wechat_user_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    content: text("content").notNull(),
    fireAt: timestamp("fire_at", { withTimezone: true }).notNull(),
    repeat: text("repeat").notNull(),
    /** Phase 20 P1: intended day-of-month for `monthly` reminders; null otherwise. */
    dayOfMonth: integer("day_of_month"),
    /** Phase 20：年度重复锚点月（yearly 使用），其余为 null。 */
    monthOfYear: integer("month_of_year"),
    /** Phase 20：年度提醒提前天数（生日提前提醒）。 */
    advanceDays: integer("advance_days").notNull().default(0),
    /** Phase 20：固定间隔提醒的间隔分钟数（repeat=interval 使用），其余为 null。 */
    intervalMinutes: integer("interval_minutes"),
    /** Phase 20：触发时若本地日历冲突则顺延的分钟数；null 表示不检查。 */
    delayIfBusyMinutes: integer("delay_if_busy_minutes"),
    status: text("status").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    firedAt: timestamp("fired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    statusFireIdx: index("reminders_status_fire_idx").on(t.status, t.fireAt),
    subjectStatusIdx: index("reminders_subject_status_idx").on(t.subject, t.status, t.fireAt),
  }),
)

/**
 * Phase 20 P0: owner personal todos. Pure local state — no external side
 * effects; written by the butler `todo_*` tools and read by `todo_list`.
 */
export const todos = pgTable(
  "todos",
  {
    todoId: uuid("todo_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    listName: text("list_name").notNull().default(""),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    status: text("status").notNull(),
    priority: text("priority").notNull().default("normal"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectStatusIdx: index("todos_subject_status_idx").on(t.subject, t.status, t.dueAt),
    subjectListIdx: index("todos_subject_list_idx").on(t.subject, t.listName, t.updatedAt),
  }),
)

/**
 * Phase 20 P0: owner local calendar. External calendars can be layered on
 * later (`source`); conflict detection runs over this table only.
 */
export const calendarEvents = pgTable(
  "calendar_events",
  {
    eventId: uuid("event_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    title: text("title").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    location: text("location").notNull().default(""),
    notes: text("notes").notNull().default(""),
    status: text("status").notNull(),
    source: text("source").notNull().default("local"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectRangeIdx: index("calendar_events_subject_range_idx").on(t.subject, t.startsAt),
    subjectStatusIdx: index("calendar_events_subject_status_idx").on(
      t.subject,
      t.status,
      t.startsAt,
    ),
  }),
)

/**
 * Phase 1 手机端异常定位：用户可见失败的结构化记录。`incident_id` 是面向
 * 用户的 `IN-XXXXXX` 编号，`detail` 只保存脱敏后的 allowlist 字段。同一轮
 * `(turn_id, stage, error_code)` 或通知类 `(message_id, stage, error_code)`
 * 重复失败只累加 `occurrence_count`，不新增行。
 */
export const incidents = pgTable(
  "incidents",
  {
    incidentId: text("incident_id").primaryKey().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    occurrenceCount: integer("occurrence_count").notNull().default(1),
    status: text("status").notNull().default("open"),
    stage: text("stage").notNull(),
    errorCode: text("error_code").notNull(),
    turnId: text("turn_id"),
    messageId: text("message_id"),
    conversationId: text("conversation_id"),
    subject: text("subject").notNull().default(""),
    projectId: text("project_id"),
    taskId: text("task_id"),
    runId: text("run_id"),
    stepId: text("step_id"),
    toolName: text("tool_name"),
    summary: text("summary").notNull().default(""),
    detail: jsonb("detail").notNull(),
    appVersion: text("app_version"),
  },
  (t) => ({
    subjectCreatedIdx: index("incidents_subject_created_idx").on(t.subject, t.createdAt),
    conversationCreatedIdx: index("incidents_conversation_created_idx").on(
      t.conversationId,
      t.createdAt,
    ),
    turnIdx: index("incidents_turn_idx").on(t.turnId),
    statusCreatedIdx: index("incidents_status_created_idx").on(t.status, t.createdAt),
  }),
)

/**
 * Durable transport-level idempotency for ordinary WeChat/C turns.
 * The response body is owner-visible business data and must be protected
 * like chat history; raw inbound content and credentials are not stored.
 */
export const inboundReceipts = pgTable(
  "inbound_receipts",
  {
    channel: text("channel").notNull(),
    messageId: text("message_id").notNull(),
    conversationId: text("conversation_id"),
    status: text("status").notNull(),
    requestHash: text("request_hash"),
    responseStatus: integer("response_status"),
    responseJson: jsonb("response_json").$type<unknown>(),
    responseHash: text("response_hash"),
    route: text("route"),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    receiptPk: primaryKey({ columns: [t.channel, t.messageId] }),
    statusLeaseIdx: index("inbound_receipts_status_lease_idx").on(t.status, t.leaseUntil),
    conversationIdx: index("inbound_receipts_conversation_idx").on(t.conversationId, t.createdAt),
  }),
)

/**
 * Phase 2 手机端异常定位：用户主动提交的反馈。`ticket_id` 是面向用户的
 * `FB-XXXXXX` 编号；同一 incident 的未关闭反馈复用同一条，避免刷单。
 * `note` 只存用户主动输入的补充说明（已脱敏截断），不附带聊天原文。
 */
export const supportTickets = pgTable(
  "support_tickets",
  {
    ticketId: text("ticket_id").primaryKey().notNull(),
    incidentId: text("incident_id"),
    subject: text("subject").notNull().default(""),
    note: text("note").notNull().default(""),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    incidentIdx: index("support_tickets_incident_idx").on(t.incidentId),
    subjectCreatedIdx: index("support_tickets_subject_created_idx").on(t.subject, t.createdAt),
    statusCreatedIdx: index("support_tickets_status_created_idx").on(t.status, t.createdAt),
  }),
)

/**
 * Phase 20 P1：本地记账。金额以「分」整数存储；category 为空表示未分类。
 * 纯本地状态，由 `ledger_*` 工具写入与汇总。
 */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    entryId: uuid("entry_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    direction: text("direction").notNull(),
    amountCents: integer("amount_cents").notNull(),
    category: text("category").notNull().default(""),
    merchant: text("merchant").notNull().default(""),
    note: text("note").notNull().default(""),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectOccurredIdx: index("ledger_entries_subject_occurred_idx").on(t.subject, t.occurredAt),
    subjectCategoryIdx: index("ledger_entries_subject_category_idx").on(
      t.subject,
      t.category,
      t.occurredAt,
    ),
  }),
)

/** Phase 20 P1：本地预算（按「月份 + 类别」唯一；category 为空表示总预算）。 */
export const ledgerBudgets = pgTable(
  "ledger_budgets",
  {
    subject: text("subject").notNull(),
    period: text("period").notNull(),
    category: text("category").notNull().default(""),
    amountCents: integer("amount_cents").notNull(),
    /** Phase 20：当月首次超支时是否创建一次性提醒。 */
    alertOnOverspend: boolean("alert_on_overspend").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    budgetPk: primaryKey({ columns: [t.subject, t.period, t.category] }),
  }),
)

/** Phase 20 P1：本地订阅清单（只记录周期与下次扣款日，不执行扣款）。 */
export const ledgerSubscriptions = pgTable(
  "ledger_subscriptions",
  {
    subscriptionId: uuid("subscription_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    name: text("name").notNull(),
    amountCents: integer("amount_cents").notNull(),
    cycle: text("cycle").notNull(),
    nextChargeAt: timestamp("next_charge_at", { withTimezone: true }),
    status: text("status").notNull(),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectStatusIdx: index("ledger_subscriptions_subject_status_idx").on(
      t.subject,
      t.status,
      t.nextChargeAt,
    ),
  }),
)

/**
 * Phase 20：本地生日档案。month/day 保存年度日期；advanceDays 用于提前提醒；
 * reminderId 关联由 birthday_add 创建的年度提醒。
 */
export const birthdays = pgTable(
  "birthdays",
  {
    birthdayId: uuid("birthday_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    name: text("name").notNull(),
    month: integer("month").notNull(),
    day: integer("day").notNull(),
    birthYear: integer("birth_year"),
    advanceDays: integer("advance_days").notNull().default(3),
    notes: text("notes").notNull().default(""),
    reminderId: uuid("reminder_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectBirthdayIdx: index("birthdays_subject_birthday_idx").on(t.subject, t.month, t.day),
  }),
)

/** Phase 20：本地库存/冰箱记录；expiresAt 为空表示未设置过期时间。 */
export const inventoryItems = pgTable(
  "inventory_items",
  {
    itemId: uuid("item_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    name: text("name").notNull(),
    quantity: integer("quantity").notNull().default(1),
    unit: text("unit").notNull().default("份"),
    category: text("category").notNull().default(""),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    note: text("note").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectExpiresIdx: index("inventory_items_subject_expires_idx").on(t.subject, t.expiresAt),
  }),
)

/**
 * Phase 20 P1：本地健康档案（手工记录）。纯本地状态，不接入外部运动设备。
 * value1 为主数值（血压为收缩压），value2 仅血压的舒张压使用。
 */
export const healthEntries = pgTable(
  "health_entries",
  {
    entryId: uuid("entry_id").primaryKey().notNull(),
    subject: text("subject").notNull(),
    kind: text("kind").notNull(),
    value1: doublePrecision("value1").notNull(),
    value2: doublePrecision("value2"),
    unit: text("unit").notNull().default(""),
    note: text("note").notNull().default(""),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    subjectOccurredIdx: index("health_entries_subject_occurred_idx").on(t.subject, t.occurredAt),
    subjectKindOccurredIdx: index("health_entries_subject_kind_occurred_idx").on(
      t.subject,
      t.kind,
      t.occurredAt,
    ),
  }),
)

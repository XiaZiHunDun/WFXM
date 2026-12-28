import type { EventBridge } from "@butler/persistence/event-bridge.js"
import type { RunEngine } from "@butler/runtime/run-engine.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ChannelKind, ChannelPort } from "@butler/ports/core/channel.js"
import type { ButlerSessionStore } from "@butler/ports/core/butler-session.js"
import {
  createInboundReceiptStore,
  type AttachmentStore,
  type ButlerDb,
  type DurableMemoryStore,
  type DocumentStore,
  type ProcedureStore,
  type ProjectKnowledgeStore,
  type ReminderStore,
  type TaskStore,
  type TodoStore,
  type CalendarStore,
  type LedgerStore,
  type BirthdayStore,
  type InventoryStore,
  type HealthStore,
  type TraceStore,
  type InboundReceiptStore,
} from "@butler/persistence"
import type { McpToolBundle } from "../mcp/bootstrap.js"
import type { McpSupervisor } from "../mcp/supervisor.js"
import type { AttachmentService } from "../wechat/attachment-service.js"
import type { ArtifactService } from "../artifacts/artifact-service.js"
import {
  createNoopCapabilityManager,
  type CapabilityManager,
} from "@butler/runtime/capabilities/index.js"
import type { IncidentService } from "../observability/incident-service.js"

export interface WiringConfig {
  readonly bridge: EventBridge
  readonly workerId: string
  readonly runtimeStore: RuntimeStore
  readonly runEngine: RunEngine
  readonly db: ButlerDb
  readonly backfillConversation: (conversationId: string) => Promise<void>
  readonly mcp?: McpToolBundle
  /** Phase 15：动态 MCP 视图；提供时 `wiring.mcp` 每次读取都会调用它。 */
  readonly mcpBundle?: () => McpToolBundle
  /** Phase 15：按项目过滤的动态 MCP 视图（global + 项目 scope）。 */
  readonly mcpFor?: (projectId?: string) => McpToolBundle
  /** Phase 15: capability center; defaults to a no-op manager. */
  readonly capabilities?: CapabilityManager
  /** Phase 15：MCP 连接状态与重连（控制台 / Owner API）。 */
  readonly mcpSupervisor?: McpSupervisor
  readonly durableMemoryStore?: DurableMemoryStore
  readonly documentStore?: DocumentStore
  readonly attachmentStore?: AttachmentStore
  readonly attachmentService?: AttachmentService
  readonly artifactService?: ArtifactService
  readonly projectKnowledgeStore?: ProjectKnowledgeStore
  readonly procedureStore?: ProcedureStore
  readonly taskStore?: TaskStore
  readonly reminderStore?: ReminderStore
  /** Phase 20 P0：个人待办（本地状态）。 */
  readonly todoStore?: TodoStore
  /** Phase 20 P0：本地日程（读、冲突检测、增删改）。 */
  readonly calendarStore?: CalendarStore
  /** Phase 20 P1：本地记账 / 预算 / 订阅。 */
  readonly ledgerStore?: LedgerStore
  /** Phase 20 P1：本地生日档案与年度提醒。 */
  readonly birthdayStore?: BirthdayStore
  /** Phase 20 P1：本地库存 / 冰箱过期记录。 */
  readonly inventoryStore?: InventoryStore
  /** Phase 20 P1：本地健康档案（手工记录）。 */
  readonly healthStore?: HealthStore
  /** Phase 5 P0: durable trace sink (optional; null disables dual-write). */
  readonly traceStore?: TraceStore
  /** Durable inbound idempotency; defaults to a store over `db`. */
  readonly inboundReceiptStore?: InboundReceiptStore
  /** Phase 1: 失败编号与结构化记录（可选；null 时只生成编号不落库）。 */
  readonly incidentService?: IncidentService
  /** ChannelPort registry, keyed by ChannelKind. Populated by Composition Root. */
  readonly channels?: ReadonlyMap<ChannelKind, ChannelPort>
  /** Phase S：可选 SQLite FTS 管家会话；未设时 assembly 用 Drizzle `butler_sessions`。 */
  readonly butlerSessionStore?: ButlerSessionStore
}

export interface Wiring {
  readonly eventBridge: EventBridge
  readonly workerId: string
  readonly version: "v5"
  readonly runtimeStore: RuntimeStore
  readonly runEngine: RunEngine
  readonly db: ButlerDb
  readonly backfillConversation: (conversationId: string) => Promise<void>
  readonly mcp: McpToolBundle
  /** Phase 15：按项目过滤的 MCP 视图；未注入时回落到 `mcp`。 */
  readonly mcpFor?: (projectId?: string) => McpToolBundle
  /** Phase 15: tool/skill/mcp/plugin management. */
  readonly capabilities: CapabilityManager
  /** Phase 15：MCP 连接状态与重连；未注入时不可用。 */
  readonly mcpSupervisor?: McpSupervisor
  readonly durableMemoryStore: DurableMemoryStore | null
  readonly documentStore: DocumentStore | null
  readonly attachmentStore: AttachmentStore | null
  readonly attachmentService: AttachmentService | null
  readonly artifactService: ArtifactService | null
  readonly projectKnowledgeStore: ProjectKnowledgeStore | null
  readonly procedureStore: ProcedureStore | null
  readonly taskStore: TaskStore | null
  readonly reminderStore: ReminderStore | null
  /** Phase 20 P0：个人待办；未注入时为 null（对应工具不出现）。 */
  readonly todoStore: TodoStore | null
  /** Phase 20 P0：本地日程；未注入时为 null（对应工具不出现）。 */
  readonly calendarStore: CalendarStore | null
  /** Phase 20 P1：本地记账；未注入时为 null（对应工具不出现）。 */
  readonly ledgerStore: LedgerStore | null
  /** Phase 20 P1：生日档案；未注入时为 null（对应工具不出现）。 */
  readonly birthdayStore: BirthdayStore | null
  /** Phase 20 P1：库存 / 冰箱记录；未注入时为 null（对应工具不出现）。 */
  readonly inventoryStore: InventoryStore | null
  /** Phase 20 P1：本地健康档案；未注入时为 null（对应工具不出现）。 */
  readonly healthStore: HealthStore | null
  readonly traceStore: TraceStore | null
  readonly inboundReceiptStore: InboundReceiptStore
  /** Phase 1: 失败编号与结构化记录；未注入时为 null。 */
  readonly incidentService: IncidentService | null
  /** ChannelPort registry — empty when Composition Root provides no env. */
  readonly channels: ReadonlyMap<ChannelKind, ChannelPort>
  /** Phase S：SQLite 管家会话；未注入时 createButlerAssembly 回落 Drizzle。 */
  readonly butlerSessionStore?: ButlerSessionStore
}

/**
 * Build the v5 wiring: bridge + runtime services + version label.
 * The server (apps/api/src/index.ts) wires Hono with this object; routes
 * consume `eventBridge` for domain events.
 */
export function makeWiring(config: WiringConfig): Wiring {
  return {
    eventBridge: config.bridge,
    workerId: config.workerId,
    version: "v5",
    runtimeStore: config.runtimeStore,
    runEngine: config.runEngine,
    db: config.db,
    backfillConversation: config.backfillConversation,
    // Phase 15：getter 让运行期安装/卸载的 MCP server 立即对所有
    // `wiring.mcp` 读取点生效，避免逐个调用方改造。
    get mcp(): McpToolBundle {
      return (
        config.mcpBundle?.() ??
        config.mcpFor?.(undefined) ??
        config.mcp ?? {
          runtimeTools: [],
          llmTools: [],
          mode: "off",
          discovered: [],
          servers: [],
          serverIdByCapability: {},
        }
      )
    },
    ...(config.mcpFor === undefined ? {} : { mcpFor: config.mcpFor }),
    ...(config.mcpSupervisor === undefined ? {} : { mcpSupervisor: config.mcpSupervisor }),
    capabilities: config.capabilities ?? createNoopCapabilityManager(),
    durableMemoryStore: config.durableMemoryStore ?? null,
    documentStore: config.documentStore ?? null,
    attachmentStore: config.attachmentStore ?? null,
    attachmentService: config.attachmentService ?? null,
    artifactService: config.artifactService ?? null,
    projectKnowledgeStore: config.projectKnowledgeStore ?? null,
    procedureStore: config.procedureStore ?? null,
    taskStore: config.taskStore ?? null,
    reminderStore: config.reminderStore ?? null,
    todoStore: config.todoStore ?? null,
    calendarStore: config.calendarStore ?? null,
    ledgerStore: config.ledgerStore ?? null,
    birthdayStore: config.birthdayStore ?? null,
    inventoryStore: config.inventoryStore ?? null,
    healthStore: config.healthStore ?? null,
    traceStore: config.traceStore ?? null,
    inboundReceiptStore: config.inboundReceiptStore ?? createInboundReceiptStore(config.db),
    incidentService: config.incidentService ?? null,
    channels: config.channels ?? new Map(),
    ...(config.butlerSessionStore === undefined
      ? {}
      : { butlerSessionStore: config.butlerSessionStore }),
  }
}

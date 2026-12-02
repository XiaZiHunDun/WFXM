import type { EventBridge } from "@butler/persistence/event-bridge.js"
import type { RunEngine } from "@butler/runtime/run-engine.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import type { ChannelKind, ChannelPort } from "@butler/ports/core/channel.js"
import type {
  AttachmentStore,
  ButlerDb,
  DurableMemoryStore,
  DocumentStore,
  ProcedureStore,
  ProjectKnowledgeStore,
  ReminderStore,
  TaskStore,
  TraceStore,
} from "@butler/persistence"
import type { McpToolBundle } from "./mcp-bootstrap.js"
import type { AttachmentService } from "./attachment-service.js"

export interface WiringConfig {
  readonly bridge: EventBridge
  readonly workerId: string
  readonly runtimeStore: RuntimeStore
  readonly runEngine: RunEngine
  readonly db: ButlerDb
  readonly backfillConversation: (conversationId: string) => Promise<void>
  readonly mcp?: McpToolBundle
  readonly durableMemoryStore?: DurableMemoryStore
  readonly documentStore?: DocumentStore
  readonly attachmentStore?: AttachmentStore
  readonly attachmentService?: AttachmentService
  readonly projectKnowledgeStore?: ProjectKnowledgeStore
  readonly procedureStore?: ProcedureStore
  readonly taskStore?: TaskStore
  readonly reminderStore?: ReminderStore
  /** Phase 5 P0: durable trace sink (optional; null disables dual-write). */
  readonly traceStore?: TraceStore
  /** ChannelPort registry, keyed by ChannelKind. Populated by Composition Root. */
  readonly channels?: ReadonlyMap<ChannelKind, ChannelPort>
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
  readonly durableMemoryStore: DurableMemoryStore | null
  readonly documentStore: DocumentStore | null
  readonly attachmentStore: AttachmentStore | null
  readonly attachmentService: AttachmentService | null
  readonly projectKnowledgeStore: ProjectKnowledgeStore | null
  readonly procedureStore: ProcedureStore | null
  readonly taskStore: TaskStore | null
  readonly reminderStore: ReminderStore | null
  readonly traceStore: TraceStore | null
  /** ChannelPort registry — empty when Composition Root provides no env. */
  readonly channels: ReadonlyMap<ChannelKind, ChannelPort>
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
    mcp: config.mcp ?? {
      runtimeTools: [],
      llmTools: [],
      mode: "off",
      discovered: [],
      servers: [],
      serverIdByCapability: {},
    },
    durableMemoryStore: config.durableMemoryStore ?? null,
    documentStore: config.documentStore ?? null,
    attachmentStore: config.attachmentStore ?? null,
    attachmentService: config.attachmentService ?? null,
    projectKnowledgeStore: config.projectKnowledgeStore ?? null,
    procedureStore: config.procedureStore ?? null,
    taskStore: config.taskStore ?? null,
    reminderStore: config.reminderStore ?? null,
    traceStore: config.traceStore ?? null,
    channels: config.channels ?? new Map(),
  }
}

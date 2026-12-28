// ─── 全局错误 ADT ────────────────────────────────────────
export { type LoopError, type GuardReason, toFixSuggestion } from "./errors.js"

// ─── 对话域 ──────────────────────────────────────────────
export {
  type ConversationId,
  type LoopId,
  type MessageRole,
  type Message,
  type ToolCallPayload,
  type ConversationState,
  type ConversationEvent,
  type AgentPersona,
  type ContextWindow,
  type ContextNode,
  // D60 T3.4: explicit LoopId factory — replaces `as unknown as LoopId`
  // at the 2 transitions.ts call sites.
  makeLoopId,
} from "./conversation/types.js"
export { transition } from "./conversation/transitions.js"
export { makeContextWindow, isNearLimit, chooseStrategy } from "./conversation/context.js"

// ─── 工具域 ──────────────────────────────────────────────
export {
  type MediaKind,
  type MediaUnit,
  type MediaPrice,
  type MediaUsageInput,
  type MediaUsageEstimate,
  parseMediaPricing,
  resolveMediaPrice,
  estimateMediaUsage,
} from "./media/media-usage.js"

export {
  type ToolId,
  type JSONSchema,
  type Tool,
  type ToolCall,
  type ToolResult,
  type ToolError,
  type DiscoveredTool,
} from "./tools/types.js"
export {
  classifyTool,
  validateToolCall,
  evaluateToolResult,
  isToolTimeout,
  sortToolsByPriority,
} from "./tools/pure.js"

// ─── 记忆域 ──────────────────────────────────────────────
export {
  type MemoryId,
  type MemoryRecord,
  type DreamPhase,
  type DreamResult,
} from "./memory/types.js"
export { scoreImportance, pickDreamPhase, pruneLowImportance } from "./memory/pure.js"

// ─── Durable Memory（知识层 2，按需）────────────────────
export {
  type DurableMemoryId,
  type DurableMemoryKind,
  type DurableMemoryPayload,
  type DurableMemorySourceKind,
  type DurableMemoryStatus,
  type DurableMemoryProvenance,
  type DurableMemoryRecord,
  type CreateDurableMemoryInput,
  type DurableMemoryValidation,
  DURABLE_MEMORY_KINDS,
  createDurableMemoryRecord,
  isDurableMemoryActive,
  matchDurableMemoryQuery,
  selectDurableMemoriesForWorkingSet,
  formatDurableMemoryPrefix,
  confirmDurableMemory,
  rejectDurableMemory,
} from "./knowledge/durable-memory.js"
export {
  type MemoryProposal,
  type MemoryProposalEvidence,
  createDurableMemoryFromProposal,
} from "./knowledge/memory-proposal.js"
export {
  type ConsolidationClusterPlan,
  buildConsolidationCandidateInput,
  isEligibleForConsolidation,
  markMemoryConsolidated,
  mergeConsolidationContent,
  planConsolidationClusters,
  validateConsolidationCandidate,
  buildConsolidationProfileSlotCandidate,
} from "./knowledge/memory-consolidation.js"
export {
  type ProfileSlotExtractionPlan,
  type ProfileSlotTarget,
  buildProfileSlotExtractionCandidate,
  isEligibleForProfileSlotExtraction,
  planProfileSlotExtractions,
  resolveProfileSlotTarget,
} from "./knowledge/profile-slot-extraction.js"
export {
  MEMORY_LLM_INTAKE_SYSTEM_PROMPT,
  type MemoryIntakeLlmPayload,
  type MemoryIntakeLlmRow,
  durableMemoryKindFromButlerFactKind,
  memoryProposalsFromIntakeRows,
  parseMemoryIntakeLlmJson,
  type MemoryIntakeLlmParseResult,
} from "./knowledge/memory-llm-intake.js"
export {
  type RetrievalChannel,
  type RetrievalChannelBudget,
  type RetrievalOrchestratorPlan,
  type DurableRetrievalHitMeta,
  DEFAULT_RETRIEVAL_PLAN,
  planRetrievalBudget,
  selectDurableForOrchestrator,
  formatDurableInjectPrefix,
  buildDurableRetrievalMeta,
  resolveRetrievalChannelLimit,
  clipRetrievalSnippets,
} from "./knowledge/retrieval-orchestrator.js"
export {
  type MemoryRecallInvariantVerdict,
  type MemoryRecallInvariantCase,
  assertRecalledMemoriesAreActiveConfirmed,
  runBuiltinMemoryRecallInvariantFixtures,
  evaluateBuiltinMemoryRecallInvariants,
} from "./knowledge/memory-recall-invariants.js"
export {
  type MemoryRecallTelemetryState,
  type RecallTelemetryChannel,
  EMPTY_MEMORY_RECALL_TELEMETRY,
  recordRecallSample,
  recallMissRate,
  formatRecallTelemetrySummary,
} from "./knowledge/memory-recall-telemetry.js"
export {
  type MemoryDoctorStats,
  type MemoryDoctorLine,
  formatMemoryDoctorLines,
  summarizeMemoryDoctor,
  memoryDoctorWorstSeverity,
} from "./knowledge/memory-doctor-metrics.js"
export {
  type DocumentId,
  type DocumentFormat,
  type DocumentStatus,
  type DocumentProvenance,
  type DocumentRecord,
  type IngestDocumentInput,
  type DocumentValidation,
  DOCUMENT_FORMATS,
  defaultMimeForFormat,
  parseDocumentFormat,
  ingestDocumentRecord,
  matchDocumentQuery,
  selectDocumentsForRecall,
  formatDocumentSnippet,
  type DocumentChunk,
  type ScoredDocumentChunk,
  type ChunkEmbeddingLookup,
  cosineSimilarity,
  chunkDocumentText,
  tokenizeRecallQuery,
  scoreRecallText,
  selectDocumentChunksForRecall,
  formatChunkSnippet,
} from "./knowledge/document-ingest.js"
export {
  type AttachmentKind,
  type AttachmentParseStatus,
  type AttachmentProvenance,
  type AttachmentRecord,
  type AttachmentLimits,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  DEFAULT_ATTACHMENT_MAX_CHARS,
  DEFAULT_ATTACHMENT_INLINE_CHARS,
  resolveAttachmentKind,
  isBlockedAttachmentMime,
  isAllowedAttachmentMime,
  resolveAttachmentLimits,
  sanitizeAttachmentFilename,
} from "./knowledge/attachment.js"
export { type ArtifactSource, type ArtifactRecord } from "./knowledge/artifact.js"
export {
  type ProjectKnowledgeId,
  type ProjectKnowledgeKind,
  type ProjectKnowledgeProvenance,
  type ProjectKnowledgeRecord,
  type CreateProjectKnowledgeInput,
  type ProjectKnowledgeValidation,
  PROJECT_KNOWLEDGE_KINDS,
  normalizeProjectId,
  resolveProjectKnowledgeInboundProjectId,
  listProjectKnowledgeInboundTargets,
  createProjectKnowledgeRecord,
  projectKnowledgeFromDocument,
  matchProjectKnowledgeQuery,
  selectProjectKnowledgeForRecall,
  selectProjectKnowledgeForWorkingSet,
  formatProjectKnowledgeSnippet,
  formatProjectKnowledgePrefix,
} from "./knowledge/project-knowledge.js"
export {
  type ProjectKnowledgeSourcesManifest,
  type ProjectKnowledgeSourcesProject,
  type ProjectKnowledgeSourcesParseResult,
  type ResolvedSourceFile,
  parseProjectKnowledgeSourcesJson,
  listManifestProjectIds,
  projectKnowledgeAlignmentWarnings,
  projectKnowledgeManifestGlobWarnings,
  globPatternToRegExp,
  matchGlobPath,
  extensionOf,
  isMarkitdownExtension,
  isTextSnapshotExtension,
  resolveManifestSourceFiles,
} from "./knowledge/project-knowledge-sources.js"
export {
  type TaskId,
  type ProcedureId,
  type TaskStatus,
  type ProcedureStepTemplate,
  type ProcedureRecord,
  type TaskRecord,
  type CreateProcedureInput,
  type CreateTaskInput,
  type TaskValidation,
  type ProcedureValidation,
  createProcedureRecord,
  createTaskRecord,
  resolveTaskRunGoal,
  advanceTaskAfterStep,
  defaultTaskConversationId,
} from "./knowledge/task-procedure.js"

// ─── Local tracing（可观测，默认本地）────────────────────
export {
  type TraceKind,
  type TraceEvent,
  type CreateTraceEventInput,
  type TraceExporterKind,
  type TraceConfig,
  redactTraceText,
  redactTraceValue,
  createTraceEvent,
  applyTraceRedaction,
  parseTraceConfig,
  parseTraceRetention,
  type TraceRetentionConfig,
  formatOtelStdoutLine,
  filterTraceEvents,
} from "./observability/local-trace.js"

// ─── 错误码注册表（Phase 5 P0）──────────────────────────
export {
  type TraceErrorCode,
  type ErrorCodeInfo,
  ERROR_CODES,
  UNKNOWN_ERROR_CODE,
  resolveErrorCode,
  turnIdShort,
  formatFailureEnvelope,
} from "./observability/error-codes.js"

// ─── 防错域 ──────────────────────────────────────────────
export {
  type IntentReceipt,
  type GuardFinding,
  type GuardName,
  type VerificationLevel,
  type LoadBearingMark,
  type LinkedFilesSpec,
  type HealLayer,
  type DeletionRisk,
  type ContractSnapshot,
  type ContractRule,
} from "./guards/types.js"

export {
  type ProjectId,
  type Project,
  type Spec,
  type DelegateTaskInput,
} from "./projects/types.js"
export {
  validateProjectPath,
  validateSpec,
  isSpecStale,
  validateDelegateTaskInput,
  sortProjectsByCreated,
  searchProjects,
} from "./projects/pure.js"

// ─── 权限域 ──────────────────────────────────────────────
// D59 T4 (audit #2 F-03): remove dead re-exports of Permission /
// decidePermission — the source module permissions/types.ts was deleted
// (duplicate ADT, never used in production). The live permission ADT
// lives in governance/types.ts (see packages/domain/src/governance/).

// ─── 事件溯源 ────────────────────────────────────────────
export {
  projectConversation,
  loadConversation,
  type DeltaChannel,
  delta,
  buildEnvelope,
  validateEnvelope,
  type DomainEvent,
  type StreamType,
  type ActorRef,
  type EventEnvelope,
  type EnvelopeValidation,
} from "./event-sourcing.js"

// ─── Target runtime domain ───────────────────────────────
export {
  type RunId,
  type StepId,
  type TriggerSource,
  type TrustLevel,
  type RunTrigger,
  type Conversation as RuntimeConversation,
  type Message as RuntimeMessage,
  type RunStatus,
  type RunBudget,
  type Run,
  type StepKind,
  type StepStatus,
  type Step,
  canTransitionRun,
  transitionRun as transitionRuntimeRun,
  type RunTransitionResult,
} from "./runtime/index.js"
export {
  ACTIVE_MAIN_RUN_STATUSES,
  isActiveMainRunStatus,
  type StoredMessage,
  type StoredConversation,
  type StoredRun,
  type StoredStep,
  type RuntimeStore,
  type ReadModelSource,
  DEFAULT_READ_MODEL_SOURCE,
  resolveReadModelSource,
} from "./runtime/store-contract.js"
export { inferProjectIdFromConversationId } from "./runtime/project-id.js"

// ─── Capability management（Phase 15）────────────────────
export {
  type CapabilityKind,
  type CapabilityExposure,
  type CapabilityStatus,
  type CapabilitySource,
  type CapabilityScope,
  type CapabilityRecord,
  type CapabilityActor,
  type CapabilityTarget,
  type CapabilityInstallInput,
  type CapabilityRequestAction,
  type CapabilityRequestStatus,
  type CapabilityInstallRequestRecord,
  type CapabilityRequestOutcome,
  type CapabilityListFilter,
  capabilityId,
  CAPABILITY_NAME_RE,
  isCapabilityKind,
  isCapabilityExposure,
} from "./capability/types.js"
export {
  type CapabilityManifest,
  type ManifestParseResult,
  parseCapabilityManifest,
} from "./capability/manifest.js"

// ─── Governance domain ───────────────────────────────────
export {
  type RiskLevel,
  type ActionKind,
  type ActionRequest,
  type PolicyDecision,
  type ScopedGrantScope,
  type ScopedGrantRecord,
  type PermissionPolicy,
  decidePolicy,
  consumeGrantUse,
  grantMatchesAction,
  buildScopedGrantScopeFromPending,
  normalizeGrantPath,
  normalizeGrantHost,
  actionRequiresNetworkGrant,
  grantAllowsNetworkHost,
  isMcpCapability,
  MCP_CAPABILITY_PREFIX,
} from "./governance/types.js"
export {
  type McpGrantScope,
  type McpToolCapability,
  type McpProviderMetadata,
  type McpAuditPolicy,
  toMcpCapabilityName,
  toMcpCapabilityNameForServer,
  parseMcpCapability,
  resolveMcpServerIdFromCapability,
  normalizeMcpServerId,
  normalizeMcpToolName,
  normalizeMcpGrantScope,
  grantScopeMatchesMcpTool,
  scopedGrantScopeTargetsMcpServer,
  defaultMcpProviderMetadata,
  mcpProviderMetadataFromManifest,
  DEFAULT_MCP_SANDBOX_PROFILE,
  DEFAULT_MCP_RISK,
  DEFAULT_MCP_AUDIT_POLICY,
} from "./governance/mcp-tool-capability.js"
export {
  WECHAT_OUTBOUND_NETWORK_HOSTS,
  WECHAT_OUTBOUND_NETWORK_HOST_SET,
} from "./governance/wechat-network-hosts.js"
export {
  mergeGrantNetworkHosts,
  mcpServerHostnameFromEnv,
  parseGrantNetworkHostsFromEnv,
  resolveGrantNetworkHosts,
  hostnameFromHttpUrl,
} from "./governance/grant-network-hosts.js"
export {
  SANDBOX_PROFILE_NETWORK_ALLOWLIST,
  MAX_NETWORK_ALLOWLIST_ENTRIES,
  DEFAULT_NETWORK_ALLOWLIST_PORT,
  normalizeNetworkAllowlistEntry,
  validateNetworkAllowlist,
  hostnamesFromNetworkAllowlist,
  resolveSandboxNetworkMode,
  isDestinationAllowedInNetworkAllowlist,
  destinationKey,
  envAllowPrivateEgress,
} from "./governance/network-allowlist.js"

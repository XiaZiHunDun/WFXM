import { EventBridge } from "@butler/persistence/event-bridge.js"
import { envTruthy } from "./env-util.js"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { recoverClaimedApprovalSteps } from "@butler/runtime/approval-runtime.js"
import {
  openButlerDatabase,
  openButlerSessionStoreFromEnv,
  createRuntimeStore,
  createDurableMemoryStore,
  createDocumentStore,
  createAttachmentStore,
  createArtifactStore,
  createProjectKnowledgeStore,
  createProcedureStore,
  createTaskStore,
  createReminderStore,
  createTodoStore,
  createCalendarStore,
  createLedgerStore,
  createBirthdayStore,
  createInventoryStore,
  createHealthStore,
  createTraceStore,
  createCapabilityStore,
  createIncidentStore,
  createSupportTicketStore,
  createInboundReceiptStore,
  backfillRuntimeFromEventStore,
} from "@butler/persistence"
import { readFile } from "node:fs/promises"
import {
  createCapabilityManager,
  loadCapabilityPolicy,
} from "@butler/runtime/capabilities/index.js"
import { parseTraceRetention } from "@butler/domain/observability/local-trace.js"
import { resetSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import { systemClock } from "@butler/ports/core/clock.js"
import type { ChannelKind, ChannelPort } from "@butler/ports/core/channel.js"
import {
  createWechatChannelPort,
  createOtlpTraceSinkFromEnv,
  createMediaAdapters,
} from "@butler/adapters"
import { makeWiring, type Wiring } from "./wiring.js"
import { createAttachmentService, resolveAttachmentRootDir } from "../wechat/attachment-service.js"
import { createArtifactService, resolveArtifactRootDir } from "../artifacts/artifact-service.js"
import { pushEventToSubscribers } from "../http/ws-routes.js"
import { bootstrapMcpTools, type McpToolBundle } from "../mcp/bootstrap.js"
import { createMcpSupervisor } from "../mcp/supervisor.js"
import { envAllowsPrivateMcpHosts, isBlockedMcpHost } from "../mcp/config.js"
import { parseProjectRoots } from "../butler/projects.js"
import { WEIBUTLER_LLM_TOOLS } from "../project/tools.js"
import { createIncidentService } from "../observability/incident-service.js"

/** Build the ChannelPort registry from env. Empty when no channel is enabled. */
function buildChannelPorts(env: NodeJS.ProcessEnv): ReadonlyMap<ChannelKind, ChannelPort> {
  const ports = new Map<ChannelKind, ChannelPort>()
  if (envTruthy(env["BUTLER_V5_ILINK_ENABLED"])) {
    const token = (env["WECHAT_TOKEN"] ?? "").trim()
    const baseUrl = (
      env["WECHAT_BASE_URL"] ??
      env["ILINK_BASE_URL"] ??
      "https://api.weixin.qq.com"
    ).trim()
    if (token) {
      ports.set("wechat", createWechatChannelPort({ baseUrl, token }))
    }
  }
  return ports
}

export interface ProductionWiringHandle {
  readonly wiring: Wiring
  readonly dbKind: string
  readonly mcp: McpToolBundle
  readonly close: () => Promise<void>
}

export type CreateProductionWiringResult =
  | { readonly ok: true; readonly value: ProductionWiringHandle }
  | { readonly ok: false; readonly reason: string }

/** Shared bootstrap for API server and CLI one-shot runs. */
export async function createProductionWiring(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CreateProductionWiringResult> {
  const openedDb = await openButlerDatabase(env)
  if (!openedDb.ok) {
    return { ok: false, reason: openedDb.reason }
  }
  const db = openedDb.value.db
  const butlerSessionOpened = await openButlerSessionStoreFromEnv(env, db)
  if (!butlerSessionOpened.ok) {
    await openedDb.value.close()
    return { ok: false, reason: butlerSessionOpened.reason }
  }
  const closeButlerSessionStore = butlerSessionOpened.value.close
  const traceStore = createTraceStore(db)
  // Phase 1 手机端异常定位：问题编号 + 脱敏结构化记录。
  const incidentStore = createIncidentStore(db)
  // Phase 2：用户反馈编号 FB-XXXXXX（同一 incident 未关闭反馈复用）。
  const supportTicketStore = createSupportTicketStore(db)
  const inboundReceiptStore = createInboundReceiptStore(db)
  const incidentService = createIncidentService(incidentStore, {
    feedbackStore: supportTicketStore,
  })
  // Phase 5 P0: dual-write traces (memory ring buffer + batched DB sink).
  // Phase 18: DB 为主写入，OTLP 失败只记录日志，不影响本地 trace。
  const otlpSink = createOtlpTraceSinkFromEnv(env)
  const traceSink =
    otlpSink === null
      ? traceStore
      : {
          async append(events: Parameters<typeof traceStore.append>[0]): Promise<void> {
            await traceStore.append(events)
            try {
              await otlpSink.append(events)
            } catch (error) {
              process.stderr.write(
                `[otlp] trace export failed: ${error instanceof Error ? error.message : String(error)}\n`,
              )
            }
          },
        }
  resetSharedLocalTracer(env, { sink: traceSink })
  const workerId = env["WORKER_ID"] ?? "w-default"
  const bridge = new EventBridge({
    db,
    workerId,
    // R8.x.8 / P0 真机补验：事件落库后推给订阅同一会话的 WS 客户端。
    onAppend: ({ streamId, event }) => {
      pushEventToSubscribers(streamId, event)
    },
  })
  const runtimeStore = createRuntimeStore(db)
  // P13-C：认领后崩溃的审批步骤在启动时结算，避免永久悬挂。
  try {
    await recoverClaimedApprovalSteps(runtimeStore)
  } catch (err) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[butler-v5] approval recovery scan failed on startup:", err)
  }
  const durableMemoryStore = createDurableMemoryStore(db)
  const documentStore = createDocumentStore(db)
  const attachmentStore = createAttachmentStore(db)
  const artifactService = createArtifactService({
    store: createArtifactStore(db),
    rootDir: resolveArtifactRootDir(env),
    env,
  })
  const mediaForOcr = createMediaAdapters({ env })
  const visionForOcr = mediaForOcr.vision
  const ocrEnabled = ["1", "true", "on", "yes"].includes(
    (env["BUTLER_V5_OCR_ENABLED"] ?? "").trim().toLowerCase(),
  )
  const ocr =
    ocrEnabled && visionForOcr !== undefined
      ? async (input: { bytes: Uint8Array; mimeType: string }): Promise<string> => {
          const result = await visionForOcr.understand({
            prompt: "提取图片中的全部文字，按阅读顺序输出；没有文字时返回空字符串。不要解释。",
            images: [{ bytes: input.bytes, mimeType: input.mimeType }],
          })
          return result.text
        }
      : undefined
  const attachmentService = createAttachmentService({
    store: attachmentStore,
    rootDir: resolveAttachmentRootDir(env),
    env,
    artifactService,
    ...(ocr === undefined ? {} : { ocr }),
  })
  // 产物 TTL 清理：启动扫一次，之后按需周期执行（<=0 关闭周期）。
  const pruneArtifacts = (): void => {
    void artifactService
      .pruneExpired()
      .then((result) => {
        if (result.deleted > 0 || result.failed > 0) {
          // eslint-disable-next-line no-console -- operator log when no logger injected
          console.error(
            `[butler-v5] artifact prune: deleted=${result.deleted} failed=${result.failed}`,
          )
        }
      })
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console -- operator log when no logger injected
        console.error("[butler-v5] artifact prune failed:", err)
      })
  }
  pruneArtifacts()
  const pruneMinutesRaw = Number((env["BUTLER_V5_ARTIFACT_PRUNE_INTERVAL_MINUTES"] ?? "60").trim())
  const pruneEveryMs =
    Number.isFinite(pruneMinutesRaw) && pruneMinutesRaw > 0 ? pruneMinutesRaw * 60_000 : 0
  const artifactPruneTimer =
    pruneEveryMs > 0 ? setInterval(pruneArtifacts, pruneEveryMs) : undefined
  artifactPruneTimer?.unref()
  const projectKnowledgeStore = createProjectKnowledgeStore(db)
  const procedureStore = createProcedureStore(db)
  const taskStore = createTaskStore(db)
  const reminderStore = createReminderStore(db)
  const todoStore = createTodoStore(db)
  const calendarStore = createCalendarStore(db)
  const ledgerStore = createLedgerStore(db)
  const birthdayStore = createBirthdayStore(db)
  const inventoryStore = createInventoryStore(db)
  const healthStore = createHealthStore(db)
  // Startup retention prune; a failure only logs and never blocks boot.
  try {
    await traceStore.prune(parseTraceRetention(env))
  } catch (err) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[butler-v5] trace retention prune failed on startup:", err)
  }
  // incident 与已关闭反馈保留 30 天（2026-12-04 决策）；启动时清理一次。
  try {
    await incidentStore.prune({ retentionDays: 30 })
    await supportTicketStore.pruneClosed({ retentionDays: 30 })
  } catch (err) {
    // eslint-disable-next-line no-console -- operator log when no logger injected
    console.error("[butler-v5] incident retention prune failed on startup:", err)
  }
  // Composition Root: 注入系统时钟；测试可用 fixedClock 注入假时钟做确定性断言。
  const runEngine = new RunEngine(runtimeStore, undefined, systemClock)
  const mcp = await bootstrapMcpTools(env, { runtimeStore })
  const channels = buildChannelPorts(env)
  const workspaceRoot = (env["BUTLER_V5_WORKSPACE_ROOT"] ?? process.cwd()).trim() || process.cwd()
  const projects = { wechat: workspaceRoot, ...parseProjectRoots(env), task: workspaceRoot }
  // Phase 15：动态安装的 MCP server 走 supervisor；基础 bundle 保持原样。
  const mcpSupervisor = createMcpSupervisor({
    env,
    base: mcp,
    runtimeStore,
    workspaceRoot,
    projects,
  })
  const capabilityPolicy = loadCapabilityPolicy({ cwd: workspaceRoot, env }).policy
  const capabilities = createCapabilityManager({
    store: createCapabilityStore(db),
    projects,
    env,
    cwd: workspaceRoot,
    readAttachment: async (attachmentId) => {
      const record = await attachmentStore.get(attachmentId)
      if (!record) return null
      if (record.extractedText.trim().length > 0) {
        return { filename: record.filename, content: record.extractedText }
      }
      try {
        const content = await readFile(record.storagePath, "utf8")
        return { filename: record.filename, content }
      } catch {
        return null
      }
    },
    mcpRuntime: {
      install: async ({ manifest, scope }) => {
        await mcpSupervisor.install(manifest, scope)
      },
      remove: async (serverId) => {
        await mcpSupervisor.remove(serverId)
      },
    },
    validateMcp: (manifest) => {
      const mcp = manifest.mcp
      if (!mcp) return "缺少 mcp 配置"
      if (mcp.transport === "stdio") return null
      try {
        const host = new URL(mcp.url ?? "").hostname
        if (!envAllowsPrivateMcpHosts(env) && isBlockedMcpHost(host)) {
          return `MCP host ${host} 属于私网/回环地址，已拒绝`
        }
        if (
          capabilityPolicy.mcp.hostAllowlist.length > 0 &&
          !capabilityPolicy.mcp.hostAllowlist.includes(host)
        ) {
          return `MCP host ${host} 不在策略白名单内`
        }
        return null
      } catch {
        return "MCP url 非法"
      }
    },
    knownToolNames: () => [
      ...WEIBUTLER_LLM_TOOLS.map((tool) => tool.name),
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "find",
      "ls",
      "skill",
    ],
    audit: async (event) => {
      await runtimeStore.appendAuditEvent({
        auditId: crypto.randomUUID(),
        runId: null,
        conversationId: null,
        correlationId: null,
        action: event.action,
        actor: "owner-direct",
        subject: "owner",
        detail: { ...event.detail },
        createdAt: new Date(),
      })
    },
  })
  await capabilities.reload()
  // 只重建"已启用"的 MCP；失败不阻塞启动，控制台可见错误日志。
  await mcpSupervisor.reload(capabilities.list({ kind: "mcp", status: "enabled" }))
  const wiring = makeWiring({
    capabilities,
    mcpSupervisor,
    mcpBundle: () => mcpSupervisor.current(),
    mcpFor: (projectId?: string) => mcpSupervisor.bundleFor(projectId),
    bridge,
    workerId,
    runtimeStore,
    runEngine,
    db,
    mcp,
    durableMemoryStore,
    documentStore,
    attachmentStore,
    attachmentService,
    artifactService,
    projectKnowledgeStore,
    procedureStore,
    taskStore,
    reminderStore,
    todoStore,
    calendarStore,
    ledgerStore,
    birthdayStore,
    inventoryStore,
    healthStore,
    traceStore,
    inboundReceiptStore,
    incidentService,
    channels,
    backfillConversation: async (conversationId) => {
      await backfillRuntimeFromEventStore(db, [conversationId])
    },
    ...(butlerSessionOpened.value.kind === "sqlite"
      ? { butlerSessionStore: butlerSessionOpened.value.store }
      : {}),
  })
  return {
    ok: true,
    value: {
      wiring,
      dbKind: openedDb.value.kind,
      mcp,
      close: async () => {
        if (artifactPruneTimer !== undefined) clearInterval(artifactPruneTimer)
        await capabilities.dispose()
        await mcpSupervisor.close()
        await mcp.close?.()
        closeButlerSessionStore?.()
        await openedDb.value.close()
      },
    },
  }
}

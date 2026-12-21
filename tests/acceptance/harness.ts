/**
 * 微信消息模拟验收 harness — 确定性、免人工、进 CI。
 *
 * 说明（重要）：本 harness 用**脚本化 LLM fixture** 注入生产 wiring，驱动
 * 真实 `/v1/wechat/inbound` 路径（routes.ts → runButlerLoop → loop → 审批 →
 * 回发）做验收断言。**不调真模型、不开真微信、不起活服务**，全部在本进程内完成，
 * 多次运行结果一致。
 *
 * 实现基于生产已内置的 fixture 缝：设 `BUTLER_V5_LLM_FIXTURE_DIR` 后，
 * `pickLLMForRole` 会通过 `makeFixtureLLMAdapter` 读取 `<dir>/<role>.json`
 * （plan/exec/intake）按序回放预设 LLM 应答，从而让真实 HTTP 路由走脚本化 LLM。
 *
 * wiring 装配镜像 production bootstrap-wiring（PGlite、完整 stores、MCP off），
 * 额外暴露 `db`（drizzle 句柄）与 `workspaceRoot`，供用例断言 run 状态 / 审计 /
 * 审批产物。无生产代码改动。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resetFixtureLLMCounters } from "@butler/adapters"
import { EventBridge } from "@butler/persistence/event-bridge.js"
import {
  openButlerDatabase,
  createRuntimeStore,
  createDurableMemoryStore,
  createDocumentStore,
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
  createIncidentStore,
  createSupportTicketStore,
  createCapabilityStore,
  backfillRuntimeFromEventStore,
  type ButlerDb,
} from "@butler/persistence"
import { RunEngine } from "@butler/runtime/run-engine.js"
import { createCapabilityManager } from "@butler/runtime/capabilities/index.js"
import { systemClock } from "@butler/ports/core/clock.js"
import { makeWiring, type Wiring } from "../../apps/api/src/bootstrap/wiring.js"
import { bootstrapMcpTools } from "../../apps/api/src/mcp/bootstrap.js"
import { createMcpSupervisor } from "../../apps/api/src/mcp/supervisor.js"
import { buildHonoApp } from "../../apps/api/src/acceptance/acceptance-app.js"
import { createButlerRuntimeProvider } from "../../apps/api/src/butler/runtime-provider.js"
import type { PiTaskRunner } from "@butler/runtime/execution/pi-task-runner.js"
import type { KeylessWebSearcher } from "@butler/runtime/web/index.js"
import { createIncidentService } from "../../apps/api/src/observability/incident-service.js"
import type { RoutesOptions } from "../../apps/api/src/http/routes.js"
import { extractToolNames } from "../eval/tool-selection.js"
import { countDuplicateToolCalls } from "../eval/experience-metrics.js"

/** 与 llm-fixture.ts 的 FixtureEntry 对齐（复制最小 shape，避免跨包类型依赖）。 */
export interface FixtureEntry {
  readonly content?: string
  readonly toolCalls?: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[]
  readonly stopReason?: "end_turn" | "tool_use" | "stop" | "max_tokens"
  /** 让该次调用失败，用于确定性验证 LLM 失败信封 / incident 链路。 */
  readonly error?: string
}

export interface InboundResult {
  readonly status: number
  readonly conversationId?: string
  readonly reply?: string
  readonly finalDecision?: string
  readonly toolCalls?: number
  /** `meta.iterations`：本轮 agent 迭代次数（体验指标用）。 */
  readonly iterations?: number
  /** 从 `meta.traces` 提取的去重工具名（`tool:<name>:<status>`）。 */
  readonly toolNames?: readonly string[]
  /** 从 `meta.traces` 统计的同名同参重复调用次数（`tool:<name>:duplicate`）。 */
  readonly duplicateToolCalls?: number
  readonly text: string
}

export interface AcceptanceApp {
  readonly request: (path: string, init: RequestInit) => Promise<Response>
  /** 真实 HTTP 服务（scripts/demo-server.ts）用；`env` 携带 loopback socket 信息。 */
  readonly fetch: (req: Request, env?: unknown) => Promise<Response>
  readonly wiring: Wiring
  readonly db: ButlerDb
  readonly workspaceRoot: string
  readonly fixtureDir: string
  /** 写 role json + 复位 LLM 调用计数。每次用例开始前调用。 */
  readonly setFixtures: (fixtures: {
    readonly plan?: readonly FixtureEntry[]
    readonly exec?: readonly FixtureEntry[]
    readonly intake?: readonly FixtureEntry[]
  }) => void
  readonly close: () => Promise<void>
}

const FIXTURE_DEFS: readonly { readonly role: string; readonly key: "plan" | "exec" | "intake" }[] =
  [
    { role: "plan", key: "plan" },
    { role: "exec", key: "exec" },
    { role: "intake", key: "intake" },
  ]

/**
 * 构造生产 wiring + 全新 Hono 路由，走脚本化 LLM fixture。
 *
 * 设置 `process.env.BUTLER_V5_LLM_FIXTURE_DIR` 与 `BUTLER_V5_WORKSPACE_ROOT`
 * （HTTP 路由内以 `process.env` 选择 LLM 与解析工作区根）。调用方须在
 * `afterAll` 调 `app.close()`。
 *
 * 同时给每个 acceptance app 配独立的 wechat-session-state 文件路径
 * （D53b task 7 借鉴 D50 wiring.test.ts 模式）。原因：wechat-session-state
 * 写入走 host-global `~/.config/wechat-session-state.json` +
 * 原子 `.tmp` → `rename`（wechat-session-state.ts:75）。vitest 默认多
 * worker 池并发跑多个 acceptance test 文件 → 跨 worker 同时写同一 `.tmp`
 * → ENOENT / rename 失败 / 500 D53b 撞点。每 app 一个 tmpdir 让每个文件
 * 互不干扰；和现实生产单进程写 host-global 不冲突，因为 env var 显式
 * override 只在 test process 内生效。
 */
export async function makeAcceptanceApp(opts?: {
  readonly overrides?: Readonly<Record<string, string>>
  /**
   * 可选：传入 PGlite data dir 路径（必须已存在），使新 harness 复用同一
   * 数据库。仅 audit-state 跨重启用例需要；不传则 mkdtempSync 新建一个。
   */
  readonly pgliteDataDir?: string
  /**
   * 可选：跳过 fixture 模式（不设 BUTLER_V5_LLM_FIXTURE_DIR）。让 pickLLMForRole
   * 走真实 LLM（需 MINIMAX_API_KEY 等 env）。仅 record-real-llm.ts 用。
   */
  readonly noFixture?: boolean
  /**
   * 可选：保留字段。分类/委派已统一在 ButlerRuntime 的 preTurn 中处理，
   * 该开关不再改变路由行为。
   */
  readonly intake?: boolean
  /**
   * 可选：注入长期记忆端口（Phase 8 Demo 联调用）。不传则与生产默认一致：
   * 记忆关闭，行为和既有验收剧本相同。
   */
  readonly memory?: RoutesOptions["memory"]
  /**
   * 可选：wiring 建好后构造记忆端口（Phase 8 §9）。demo-server 需要
   * `wiring.durableMemoryStore` 才能装配 `http>durable` 适配器链；`opts.memory`
   * 存在时优先。
   */
  readonly memoryFactory?: (wiring: Wiring) => Promise<RoutesOptions["memory"] | undefined>
  /**
   * 可选：注入 incident / support-ticket 存储，验证失败编号、反馈与
   * `/诊断 <编号>`。默认关闭，避免改变既有验收用例的失败回复文案。
   */
  readonly incidents?: boolean
  /** 可选：使用指定工作区（不自动建临时目录，close 也不删除）。 */
  readonly workspaceRoot?: string
  /**
   * 可选：注入任务层 runner 工厂（确定性 scripted streamFn + 真实 Drizzle 会话存储）。
   * 提供后，`/v1/wechat/inbound` 的 `/new`、审批、拒绝、恢复走真实任务层整链。
   */
  readonly createTaskRunner?: (wiring: Wiring) => PiTaskRunner
  /**
   * 可选：注入真实能力中心（CapabilityManager + 持久化 store）。默认关闭，
   * 保持既有验收行为不变；`/能力` 命令验收用。
   */
  readonly capabilityCenter?: boolean
  /**
   * 可选：注入真实 MCP supervisor（fake bootstrap，不连网）并启用能力中心，
   * 用于 `/mcp` 对话配置验收。
   */
  readonly mcpDynamic?: boolean
  /**
   * 可选：替换默认的无 key 浏览器检索（本地 stub smoke 用）。提供后即使未注入
   * 任务层 runner，也会用该 searcher 构造 provider，验证 `web_search` 真实路由链。
   */
  readonly keylessWebSearch?: KeylessWebSearcher
}): Promise<AcceptanceApp> {
  const fixtureDir = opts?.noFixture ? "" : mkdtempSync(join(tmpdir(), "wb-accept-fixture-"))
  const ownsWorkspaceRoot = opts?.workspaceRoot === undefined
  const workspaceRoot = opts?.workspaceRoot ?? mkdtempSync(join(tmpdir(), "wb-accept-ws-"))
  // 每个 acceptance app 独立的 wechat session state tmpdir（见函数 doc）。
  // mkdtempSync 是唯一的；prev env 在 close() 复原，保留 caller 自定义值。
  const sessionStateDir = mkdtempSync(join(tmpdir(), "wb-accept-session-state-"))
  const sessionStatePath = join(sessionStateDir, "session.json")
  const prevSessionStateEnv = process.env["BUTLER_V5_WECHAT_SESSION_STATE"]
  process.env["BUTLER_V5_WECHAT_SESSION_STATE"] = sessionStatePath
  if (!opts?.noFixture) {
    process.env["BUTLER_V5_LLM_FIXTURE_DIR"] = fixtureDir
  } else {
    delete process.env["BUTLER_V5_LLM_FIXTURE_DIR"]
  }
  process.env["BUTLER_V5_WORKSPACE_ROOT"] = workspaceRoot
  // run_command 的 cwd 优先读 BUTLER_V5_SANDBOX_WORKSPACE_ROOT（workspace-tools.ts:83）。
  // 生产 env 往往已设置该变量，若不覆盖，验收/评估里的命令会跑在真实工作区而
  // 不是本 app 的临时工作区。这里与 BUTLER_V5_WORKSPACE_ROOT 一起钉住并在 close 复原。
  const prevSandboxWsEnv = process.env["BUTLER_V5_SANDBOX_WORKSPACE_ROOT"]
  process.env["BUTLER_V5_SANDBOX_WORKSPACE_ROOT"] = workspaceRoot
  // 审批策略以 ownerSubject 判定读命令免审批（decidePolicy）。生产 env 常把
  // BUTLER_OWNER_WECHAT_ID 指向真实 owner，而验收里的 fromUserId 固定为
  // "u-owner"；不钉住会让测试用户被当成非 owner，连 `rg` 都触发审批。
  const prevOwnerEnv = process.env["BUTLER_OWNER_WECHAT_ID"]
  process.env["BUTLER_OWNER_WECHAT_ID"] = "u-owner"
  // 验收流量统一走生产 C 入口 `/v1/wechat/inbound`（ButlerRuntime）。
  // overrides 同时写入 process.env：inbound 路由与工具边界默认读 process.env，
  // 只合并进下方局部 env 无法让 subagent / 授权开关在真实路径生效。
  // 保存旧值供 close() 复原，避免跨 app 泄漏。
  const prevOverrideEnv = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(opts?.overrides ?? {})) {
    prevOverrideEnv.set(key, process.env[key])
    process.env[key] = value
  }
  // D63 T4 (audit #9 F-03) post-fix: seed the inbound shared secrets so
  // the FAIL-CLOSED auth checks pass. Acceptance tests already provide a
  // matching x-inbound-secret header in sendWechatMessage() below.
  process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] = "test-inbound-secret-9c2f"
  process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"] = "test-channel-secret-7a8b"
  // M5: the C entry assembles the pi task layer, which validates provider env
  // even for turns answered by rules. Seed placeholders when the caller has
  // no real provider configured; fixture/rule turns never dial out.
  const hasRealModelKey = Boolean(
    process.env["MINIMAX_API_KEY"]?.trim() ||
    process.env["MINIMAX_CN_API_KEY"]?.trim() ||
    process.env["DEEPSEEK_API_KEY"]?.trim() ||
    process.env["ANTHROPIC_API_KEY"]?.trim(),
  )
  const prevMinimaxBase = process.env["MINIMAX_BASE_URL"]
  const prevMinimaxKey = process.env["MINIMAX_API_KEY"]
  if (!hasRealModelKey) {
    process.env["MINIMAX_BASE_URL"] ??= "http://127.0.0.1:9"
    process.env["MINIMAX_API_KEY"] ??= "test-minimax-key"
  }

  const env: NodeJS.ProcessEnv = {
    BUTLER_V5_DB: "pglite",
    VITEST: "true",
    NODE_ENV: "test",
    BUTLER_V5_LLM_FIXTURE_DIR: fixtureDir,
    BUTLER_V5_WORKSPACE_ROOT: workspaceRoot,
    BUTLER_V5_MCP_ENABLED: "0",
    BUTLER_V5_WECHAT_SESSION_STATE: sessionStatePath,
    ...(opts?.overrides ?? {}),
    ...(opts?.pgliteDataDir ? { BUTLER_V5_PGLITE_DATA_DIR: opts.pgliteDataDir } : {}),
  }
  // openButlerDatabase → resolvePgliteDataDir 在 VITEST=true 或 NODE_ENV=test
  // 下强制返回 in-memory（design：tests 不污染磁盘）。跨"重启"用例需要文件
  // 持久化，向 openButlerDatabase 显式传去掉测试标记的 dbEnv，其它 env 字段
  // 保持不变。
  const dbEnv: NodeJS.ProcessEnv = opts?.pgliteDataDir
    ? (() => {
        const copy: NodeJS.ProcessEnv = { ...env }
        delete copy["VITEST"]
        delete copy["NODE_ENV"]
        return copy
      })()
    : env

  const opened = await openButlerDatabase(dbEnv)
  if (!opened.ok) {
    throw new Error(`openButlerDatabase failed: ${opened.reason}`)
  }
  const db = opened.value.db
  const workerId = "wb-accept"
  const bridge = new EventBridge({ db, workerId })
  const runtimeStore = createRuntimeStore(db)
  const durableMemoryStore = createDurableMemoryStore(db)
  const documentStore = createDocumentStore(db)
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
  const incidentService = opts?.incidents
    ? createIncidentService(createIncidentStore(db), {
        feedbackStore: createSupportTicketStore(db),
      })
    : undefined
  const runEngine = new RunEngine(runtimeStore, undefined, systemClock)
  const mcp = await bootstrapMcpTools(env, { runtimeStore })
  const mcpSupervisor =
    opts?.mcpDynamic === true
      ? createMcpSupervisor({
          env,
          base: mcp,
          runtimeStore,
          workspaceRoot,
          projects: { wechat: workspaceRoot },
          bootstrap: (async (serverId: string) => ({
            runtimeTools: [{ name: `mcp_${serverId}_echo` } as never],
            llmTools: [],
            mode: "http",
            discovered: [{ name: "echo" }],
            servers: [{ serverId, mode: "http", discovered: [{ name: "echo" }] }],
            serverIdByCapability: { [`mcp_${serverId}_echo`]: serverId },
            close: async () => undefined,
          })) as never,
        })
      : undefined
  const capabilityCenter =
    opts?.capabilityCenter === true || mcpSupervisor !== undefined
      ? createCapabilityManager({
          store: createCapabilityStore(db),
          projects: { wechat: workspaceRoot },
          env,
          cwd: workspaceRoot,
          ...(mcpSupervisor === undefined
            ? {}
            : {
                mcpRuntime: {
                  install: async ({
                    manifest,
                    scope,
                  }: {
                    manifest: Parameters<typeof mcpSupervisor.install>[0]
                    scope: Parameters<typeof mcpSupervisor.install>[1]
                  }) => {
                    await mcpSupervisor.install(manifest, scope)
                  },
                  remove: async (serverId: string) => {
                    await mcpSupervisor.remove(serverId)
                  },
                },
                validateMcp: () => null,
              }),
        })
      : undefined
  if (capabilityCenter !== undefined) await capabilityCenter.reload()
  const wiring = makeWiring({
    bridge,
    workerId,
    runtimeStore,
    runEngine,
    db,
    mcp,
    ...(capabilityCenter === undefined ? {} : { capabilities: capabilityCenter }),
    ...(mcpSupervisor === undefined
      ? {}
      : {
          mcpSupervisor,
          mcpBundle: () => mcpSupervisor.current(),
          mcpFor: (projectId?: string) => mcpSupervisor.bundleFor(projectId),
        }),
    durableMemoryStore,
    documentStore,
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
    channels: new Map(),
    ...(incidentService === undefined ? {} : { incidentService }),
    backfillConversation: async (conversationId) => {
      await backfillRuntimeFromEventStore(db, [conversationId])
    },
  })

  const injectedMemory =
    opts?.memory !== undefined ? opts.memory : await opts?.memoryFactory?.(wiring)
  const taskRunner = opts?.createTaskRunner?.(wiring)
  const butlerProvider =
    taskRunner === undefined && opts?.keylessWebSearch === undefined
      ? undefined
      : createButlerRuntimeProvider(wiring, {
          ...(injectedMemory === undefined ? {} : { memory: injectedMemory }),
          ...(taskRunner === undefined ? {} : { taskRunner }),
          ...(opts?.keylessWebSearch === undefined
            ? {}
            : { keylessWebSearch: opts.keylessWebSearch }),
        })
  const server = buildHonoApp(wiring, {
    ...(injectedMemory === undefined ? {} : { memory: injectedMemory }),
    ...(butlerProvider === undefined ? {} : { butler: butlerProvider }),
  })
  const request = server.request
  const fetch = server.fetch
  const setFixtures: AcceptanceApp["setFixtures"] = (fixtures) => {
    resetFixtureLLMCounters()
    for (const def of FIXTURE_DEFS) {
      const entries = fixtures[def.key] ?? []
      writeFileSync(
        join(fixtureDir, `${def.role}.json`),
        JSON.stringify({ responses: entries }),
        "utf8",
      )
    }
  }
  const close = async (): Promise<void> => {
    await capabilityCenter?.dispose()
    await mcpSupervisor?.close()
    await mcp.close?.()
    await opened.value.close()
    delete process.env["BUTLER_V5_LLM_FIXTURE_DIR"]
    delete process.env["BUTLER_V5_WORKSPACE_ROOT"]
    if (prevSandboxWsEnv === undefined) {
      delete process.env["BUTLER_V5_SANDBOX_WORKSPACE_ROOT"]
    } else {
      process.env["BUTLER_V5_SANDBOX_WORKSPACE_ROOT"] = prevSandboxWsEnv
    }
    if (prevOwnerEnv === undefined) {
      delete process.env["BUTLER_OWNER_WECHAT_ID"]
    } else {
      process.env["BUTLER_OWNER_WECHAT_ID"] = prevOwnerEnv
    }
    for (const [key, value] of prevOverrideEnv) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
    if (ownsWorkspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true })
    // 还原 caller 可能预设的 BUTLER_V5_WECHAT_SESSION_STATE；本 app 的 tmpdir
    // 一次性 rm。如果 caller 没预设（默认 undefined），按 D50 协议 delete。
    if (prevSessionStateEnv === undefined) {
      delete process.env["BUTLER_V5_WECHAT_SESSION_STATE"]
    } else {
      process.env["BUTLER_V5_WECHAT_SESSION_STATE"] = prevSessionStateEnv
    }
    rmSync(sessionStateDir, { recursive: true, force: true })
    // D63 T4 post-fix: clear the seeded inbound shared secrets so other
    // test files don't see them leaking between runs.
    delete process.env["BUTLER_V5_INBOUND_SHARED_SECRET"]
    delete process.env["BUTLER_V5_CHANNEL_INBOUND_SECRET"]
    if (prevMinimaxBase === undefined) {
      delete process.env["MINIMAX_BASE_URL"]
    } else {
      process.env["MINIMAX_BASE_URL"] = prevMinimaxBase
    }
    if (prevMinimaxKey === undefined) {
      delete process.env["MINIMAX_API_KEY"]
    } else {
      process.env["MINIMAX_API_KEY"] = prevMinimaxKey
    }
  }

  return { request, fetch, wiring, db, workspaceRoot, fixtureDir, setFixtures, close }
}

let msgSeq = 0

/**
 * POST the production C entry (`/v1/wechat/inbound`), returning status + parsed
 * fields. 响应仍是 legacy 兼容形状（`meta.*`），调用方可复用 `InboundResult`。
 */
export async function sendWechatMessage(
  app: AcceptanceApp,
  msg: {
    readonly content: string
    readonly conversationId?: string
    /** Optional fixed messageId (idempotency / replay trajectories). */
    readonly messageId?: string
    /** 审批卡片回调载荷（`approve:<taskId>` / `reject:<taskId>`）；给出时 content 可为空串。 */
    readonly approvalPayload?: string
    /** @deprecated Run 预算已不再由入站路由承载；保留字段兼容旧用例。 */
    readonly budget?: Readonly<Record<string, unknown>>
    /** Phase 9 P3: 显式声明 demo 呈现 profile（保留 Markdown）。 */
    readonly presentationProfile?: "demo"
  },
): Promise<InboundResult> {
  msgSeq += 1
  const res = await app.request("/v1/wechat/inbound", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // D63 T4 (audit #9 F-03) post-fix: butler-v5 now requires the
      // x-inbound-secret header to match BUTLER_V5_INBOUND_SHARED_SECRET
      // (FAIL-CLOSED when secret unset). Acceptance tests seed the
      // matching secret in createAcceptanceApp() above.
      "x-inbound-secret": "test-inbound-secret-9c2f",
      ...(msg.presentationProfile === undefined
        ? {}
        : { "x-presentation-profile": msg.presentationProfile }),
    },
    body: JSON.stringify({
      apiVersion: "v1",
      fromUserId: "u-owner",
      content: msg.content,
      messageId: msg.messageId ?? `m-${Date.now()}-${msgSeq}`,
      ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
      ...(msg.approvalPayload === undefined ? {} : { approvalPayload: msg.approvalPayload }),
      projectId: "wechat",
    }),
  })
  const text = await res.text()
  let parsed:
    | {
        conversationId?: string
        meta?: {
          finalDecision?: string
          toolCalls?: number
          iterations?: number
          traces?: readonly string[]
        }
        reply?: string
      }
    | undefined
  try {
    parsed = JSON.parse(text) as typeof parsed
  } catch {
    parsed = undefined
  }
  const toolNames =
    parsed?.meta?.traces === undefined ? undefined : extractToolNames(parsed.meta.traces)
  const duplicateToolCalls =
    parsed?.meta?.traces === undefined ? undefined : countDuplicateToolCalls(parsed.meta.traces)
  const iterations = parsed?.meta?.iterations
  return {
    status: res.status,
    conversationId: parsed?.conversationId,
    reply: parsed?.reply,
    finalDecision: parsed?.meta?.finalDecision,
    toolCalls: parsed?.meta?.toolCalls,
    ...(iterations === undefined ? {} : { iterations }),
    ...(toolNames === undefined ? {} : { toolNames }),
    ...(duplicateToolCalls === undefined ? {} : { duplicateToolCalls }),
    text,
  }
}

/**
 * POST the production C entry (`/v1/wechat/inbound`). Response shape is the
 * legacy-compatible one (`meta.*`), so callers can reuse `InboundResult`.
 */
export async function sendWechatMessageC(
  app: AcceptanceApp,
  msg: {
    readonly content: string
    readonly conversationId?: string
    readonly messageId?: string
  },
): Promise<InboundResult> {
  msgSeq += 1
  const res = await app.request("/v1/wechat/inbound", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-inbound-secret": "test-inbound-secret-9c2f",
    },
    body: JSON.stringify({
      apiVersion: "v1",
      fromUserId: "u-owner",
      content: msg.content,
      messageId: msg.messageId ?? `c-${Date.now()}-${msgSeq}`,
      ...(msg.conversationId ? { conversationId: msg.conversationId } : {}),
      projectId: "wechat",
    }),
  })
  const text = await res.text()
  let parsed:
    | {
        conversationId?: string
        meta?: {
          finalDecision?: string
          toolCalls?: number
          iterations?: number
          traces?: readonly string[]
        }
        reply?: string
      }
    | undefined
  try {
    parsed = JSON.parse(text) as typeof parsed
  } catch {
    parsed = undefined
  }
  const toolNames =
    parsed?.meta?.traces === undefined ? undefined : extractToolNames(parsed.meta.traces)
  const duplicateToolCalls =
    parsed?.meta?.traces === undefined ? undefined : countDuplicateToolCalls(parsed.meta.traces)
  const iterations = parsed?.meta?.iterations
  return {
    status: res.status,
    conversationId: parsed?.conversationId,
    reply: parsed?.reply,
    finalDecision: parsed?.meta?.finalDecision,
    toolCalls: parsed?.meta?.toolCalls,
    ...(iterations === undefined ? {} : { iterations }),
    ...(toolNames === undefined ? {} : { toolNames }),
    ...(duplicateToolCalls === undefined ? {} : { duplicateToolCalls }),
    text,
  }
}

/** 原生 tool_call 应答（policy 会对其做 side-effect 审批门控）。 */
export function toolCallEntry(
  name: string,
  args: Record<string, unknown>,
  id = "tc-1",
): FixtureEntry {
  return { content: "", toolCalls: [{ id, name, args }], stopReason: "tool_use" }
}

/** JSON-decision 应答（runButlerLoopBody 会借 decodeDecision 解析）。 */
export function decisionEntry(decision: Record<string, unknown>): FixtureEntry {
  return {
    content: JSON.stringify(decision),
    toolCalls: [],
    stopReason: "end_turn",
  }
}

/** 纯文本答复应答。 */
export function textEntry(content: string): FixtureEntry {
  return { content, toolCalls: [], stopReason: "end_turn" }
}

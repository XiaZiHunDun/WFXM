/**
 * Composition root for the Butler Runtime.
 *
 * Wires the pieces that must not know about each other:
 *   butler model port  <- existing LLM adapter (Effect) wrapped as Promise
 *   butler task port   <- PiTaskRunner adapter (project root map, approvals)
 *   memory ports       <- injected by the caller (agent-rag adapters)
 *   session store      <- Drizzle (butler_sessions) or an injected store
 *
 * Memory stays an injection point on purpose: WFXM does not import agent-rag.
 */
import { Effect } from "effect"
import type { AgentTool } from "@butler/pi-agent"
import { resolveApprovalTtlMs } from "../task/approval-config.js"
import { pickLLMForRole, type LLMAdapter, type LLMMessage, type LLMTool } from "@butler/adapters"
import {
  buildBubblewrapArgs,
  resolveSandboxProfile,
} from "@butler/adapters/sandbox/bubblewrap-runner.js"
import { DrizzleButlerSessionStore, type ButlerDb } from "@butler/persistence"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { ButlerMessage, ButlerSessionStore } from "@butler/ports/core/butler-session.js"
import { DEFAULT_MAX_CONCURRENT_TASKS, type ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { PiTaskSessionStore } from "@butler/ports/core/pi-task-session.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import { isMemoryLlmIntakeEnabled } from "../memory/memory-llm-intake-config.js"
import { ButlerRuntime, type ButlerRuntimeOptions } from "@butler/runtime/butler/butler-runtime.js"
import type { ButlerModelPort, ButlerToolSpec } from "@butler/runtime/butler/model-port.js"
import { getSharedLocalTracer } from "@butler/runtime/observability/local-tracer.js"
import {
  computeCostUsd,
  parseLlmPricing,
  resolveCurrentLlmModel,
} from "../observability/llm-pricing.js"
import {
  createPiTaskPortAdapter,
  type PiTaskPortAdapter,
} from "@butler/runtime/butler/pi-task-adapter.js"
import type { PiTaskRunner } from "@butler/runtime/execution/pi-task-runner.js"
import type { PiBashSandbox } from "@butler/runtime/execution/pi-native-tools.js"
import { readPromptOverride } from "@butler/runtime/prompts/index.js"
import { createSkillRegistry } from "@butler/runtime/skills/index.js"
import type { CapabilityManager } from "@butler/runtime/capabilities/index.js"
import {
  createBrowserTools,
  createWebTools,
  resolveBrowserToolsConfig,
} from "@butler/runtime/web/index.js"
import { resolveVerifyConfig } from "@butler/runtime/execution/write-verify.js"
import { parsePositiveInt } from "../bootstrap/env-util.js"

/**
 * 任务层工具调用预算。默认 24 对真实改造偏紧：读结构 + 改多文件 + 跑测试
 * 常在收尾前耗尽（验收 D2/D5 复现）。默认提到 40，并允许
 * `BUTLER_V5_TASK_MAX_TOOL_CALLS` 覆盖；上限 200 防止误配成无限。
 */
const DEFAULT_TASK_MAX_TOOL_CALLS = 40
const MAX_TASK_MAX_TOOL_CALLS = 200

export function resolveTaskMaxToolCalls(env: NodeJS.ProcessEnv): number {
  const parsed = parsePositiveInt(env["BUTLER_V5_TASK_MAX_TOOL_CALLS"], DEFAULT_TASK_MAX_TOOL_CALLS)
  return Math.min(parsed, MAX_TASK_MAX_TOOL_CALLS)
}

function toLlmMessages(messages: readonly ButlerMessage[]): readonly LLMMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.contentParts === undefined ? {} : { contentParts: message.contentParts }),
    ...(message.toolCalls === undefined
      ? {}
      : {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            name: call.name,
            args: { ...call.args },
          })),
        }),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolName === undefined ? {} : { toolName: message.toolName }),
  }))
}

function toLlmTools(tools: readonly ButlerToolSpec[]): readonly LLMTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: {
      type: "object",
      ...(tool.parameters.properties === undefined
        ? {}
        : { properties: { ...tool.parameters.properties } }),
      ...(tool.parameters.required === undefined
        ? {}
        : { required: [...tool.parameters.required] }),
    },
  }))
}

const DEFAULT_MODEL_CALL_TIMEOUT_MS = 30_000
const DEFAULT_TASK_TURN_TIMEOUT_MS = 30 * 60_000
// 与 task-context.ts 的 DEFAULT_TASK_CONTEXT_MAX_CHARS 保持一致（依据见该处注释）。
const DEFAULT_TASK_CONTEXT_MAX_CHARS = 96_000
const DEFAULT_SPILL_RETENTION_MS = 24 * 60 * 60_000

function resolveModelCallTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env["BUTLER_V5_LLM_TIMEOUT_MS"] ?? "").trim()
  if (!raw) return DEFAULT_MODEL_CALL_TIMEOUT_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MODEL_CALL_TIMEOUT_MS
}

/**
 * Approval TTL for pi-backed tasks. Undefined keeps the runner default
 * (30 minutes); `<= 0` disables expiry so pending steps wait forever.
 */
export function resolvePiApprovalTtlMs(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number | undefined {
  return resolveApprovalTtlMs(env, logger)
}

/**
 * Per-request context budget for task transcripts. `<= 0` disables compaction.
 */
export function resolveTaskContextMaxChars(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number {
  const raw = (env["BUTLER_V5_TASK_CONTEXT_MAX_CHARS"] ?? "").trim()
  if (!raw) return DEFAULT_TASK_CONTEXT_MAX_CHARS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    logger?.warn(`[butler] invalid BUTLER_V5_TASK_CONTEXT_MAX_CHARS=${raw}; using default`)
    return DEFAULT_TASK_CONTEXT_MAX_CHARS
  }
  return parsed <= 0 ? 0 : parsed
}

/**
 * Retention for task bash spill files. `<= 0` disables pruning.
 */
export function resolveSpillRetentionMs(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number {
  const raw = (env["BUTLER_V5_SPILL_RETENTION_HOURS"] ?? "").trim()
  if (!raw) return DEFAULT_SPILL_RETENTION_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    logger?.warn(`[butler] invalid BUTLER_V5_SPILL_RETENTION_HOURS=${raw}; using default`)
    return DEFAULT_SPILL_RETENTION_MS
  }
  return parsed <= 0 ? 0 : Math.floor(parsed * 60 * 60_000)
}

/**
 * 任务层 bash 的 bwrap 包装。
 *
 * 仅在 `BUTLER_V5_SANDBOX=bubblewrap` 时启用；参数构建失败直接 fail-closed，
 * 不回落宿主 bash（回落会绕过沙箱，等于没有沙箱）。
 */
export function resolveTaskBashSandbox(
  env: NodeJS.ProcessEnv = process.env,
): PiBashSandbox | undefined {
  if ((env["BUTLER_V5_SANDBOX"] ?? "").trim() !== "bubblewrap") return undefined
  return ({ command, cwd }) => {
    try {
      const profile = resolveSandboxProfile({
        workspaceRoot: cwd,
        profileName: "workspace-write-network-deny",
      })
      return { command: "bwrap", args: buildBubblewrapArgs(profile, ["bash", "-lc", command]) }
    } catch (error) {
      return {
        error: `bubblewrap sandbox unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }
    }
  }
}

/**
 * Upper bound for one task turn. Aligns background work with the 30-minute
 * approval window; `<= 0` disables the cap.
 */
export function resolvePiTaskTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number {
  const raw = (env["BUTLER_V5_TASK_TIMEOUT_MS"] ?? "").trim()
  if (!raw) return DEFAULT_TASK_TURN_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    logger?.warn(`[butler] invalid BUTLER_V5_TASK_TIMEOUT_MS=${raw}; using default`)
    return DEFAULT_TASK_TURN_TIMEOUT_MS
  }
  return parsed <= 0 ? 0 : parsed
}

/**
 * Cross-project task budget. Same-project tasks always stay serial; a value
 * beyond this cap is rejected by the task adapter instead of queued.
 */
export function resolveMaxConcurrentTasks(
  env: NodeJS.ProcessEnv = process.env,
  logger?: { warn(message: string): void },
): number {
  const raw = (env["BUTLER_V5_MAX_CONCURRENT_TASKS"] ?? "").trim()
  if (!raw) return DEFAULT_MAX_CONCURRENT_TASKS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger?.warn(`[butler] invalid BUTLER_V5_MAX_CONCURRENT_TASKS=${raw}; using default`)
    return DEFAULT_MAX_CONCURRENT_TASKS
  }
  return parsed
}

/**
 * Wraps the Effect-based LLM adapter into the butler's Promise port.
 *
 * F-01: every model call is bounded. The pi engine only sets a task-level
 * abort timer, which still let a single hung call block the whole Run.
 */
export function createButlerModelPort(
  adapter: LLMAdapter,
  options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
): ButlerModelPort {
  const timeoutMs = options.timeoutMs ?? resolveModelCallTimeoutMs(options.env)
  return {
    async complete({ messages, tools, context }) {
      const startedAt = Date.now()
      const env = options.env ?? process.env
      try {
        const response = await Effect.runPromise(
          adapter
            .complete(toLlmMessages(messages), {
              ...(tools === undefined ? {} : { tools: toLlmTools(tools) }),
            })
            .pipe(Effect.timeout(timeoutMs)),
        )
        if (context) {
          const model = resolveCurrentLlmModel(env)
          const costUsd =
            response.usage !== undefined && model !== null
              ? computeCostUsd(response.usage, model, parseLlmPricing(env))
              : null
          getSharedLocalTracer().record({
            kind: "step",
            name: "llm_call",
            status: "ok",
            conversationId: context.conversationId,
            turnId: context.turnId ?? null,
            ...(context.runId ? { runId: context.runId } : {}),
            ...(context.subject ? { subject: context.subject } : {}),
            durationMs: Date.now() - startedAt,
            ...(response.usage !== undefined ? { token: response.usage } : {}),
            costUsd,
            detail: {
              model,
              request: {
                messages: messages.length,
                tools: tools?.length ?? 0,
                promptChars: messages.reduce((sum, message) => sum + message.content.length, 0),
              },
            },
          })
        }
        const toolCalls = response.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          args: { ...call.args },
        }))
        return {
          content: response.content,
          ...(toolCalls.length === 0 ? {} : { toolCalls }),
          ...(response.usage === undefined ? {} : { usage: response.usage }),
        }
      } catch (error) {
        if (context) {
          getSharedLocalTracer().record({
            kind: "step",
            name: "llm_call",
            status: "error",
            conversationId: context.conversationId,
            turnId: context.turnId ?? null,
            ...(context.runId ? { runId: context.runId } : {}),
            ...(context.subject ? { subject: context.subject } : {}),
            durationMs: Date.now() - startedAt,
            detail: {
              reason: error instanceof Error ? error.message : String(error),
              model: resolveCurrentLlmModel(env),
              request: {
                messages: messages.length,
                tools: tools?.length ?? 0,
                promptChars: messages.reduce((sum, message) => sum + message.content.length, 0),
              },
            },
          })
        }
        throw error
      }
    },
  }
}

export interface ButlerAssemblyOptions {
  readonly env?: NodeJS.ProcessEnv
  /** Durable session store source; ignored when `sessionStore` is provided. */
  readonly db?: ButlerDb
  readonly sessionStore?: ButlerSessionStore
  /** projectId -> workspace root. Tasks for unknown projects are rejected. */
  readonly projects: Readonly<Record<string, string>>
  /** Defaults to the "plan" role from the existing model router. */
  readonly butlerAdapter?: LLMAdapter
  readonly butlerMemory?: ButlerMemoryPort
  /** Attached when the assembly builds the runner; injected runners own theirs. */
  readonly taskMemory?: TaskMemoryPort
  /** Tests / custom deployments can inject a prepared runner. */
  readonly taskRunner?: PiTaskRunner
  readonly taskSessionStore?: PiTaskSessionStore
  readonly detachedTasks?: boolean
  /** Overrides BUTLER_V5_MAX_CONCURRENT_TASKS; same-project tasks stay serial. */
  readonly maxConcurrentTasks?: number
  /** Detached-only: receives each settled task so the caller can push a notice. */
  readonly onTaskSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  /** 审批恢复后任务结束；用于补发完成推送与 WS 事件。 */
  readonly onApprovalSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  /** 审批成功关闭后推进关联 procedure；失败必须让调用方看到。 */
  readonly onProcedureSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  readonly newTaskId?: (projectId: string) => string
  readonly taskTimeoutMs?: number
  /** Overrides BUTLER_V5_APPROVAL_TTL_MS; undefined keeps the runner default. */
  readonly approvalTtlMs?: number
  readonly systemPrompt?: string
  /** Normalizes owner-supplied project names for `/project`. */
  readonly resolveProjectName?: (raw: string) => string | null
  /** Per-turn extra tools (read-only MCP allowlist, file sending). */
  readonly extraTools?: ButlerRuntimeOptions["extraTools"]
  /** P19-C：渠道 hook（垃圾检测、审批疲劳）。 */
  readonly hooks?: ButlerRuntimeOptions["hooks"]
  /** P19-E：显式记忆候选化。 */
  readonly stageMemory?: ButlerRuntimeOptions["stageMemory"]
  /** P19-E3：自动投影节流间隔（毫秒）。 */
  readonly summaryMinIntervalMs?: number
  /** P19-D：只读文件工具的工作区解析。 */
  readonly resolveWorkspaceRoot?: ButlerRuntimeOptions["resolveWorkspaceRoot"]
  /** 按任务追加的媒体工具；与 web/browser 工具合并。 */
  readonly extraTaskTools?: (input: {
    readonly cwd: string
    readonly taskId: string
    readonly projectId?: string
  }) => readonly AgentTool[]
  /** Phase 15: capability center for managed Skills and tool packs. */
  readonly capabilities?: CapabilityManager
  /** Channel commands / shortcuts, injected by the composition root. */
  readonly preTurn?: ButlerRuntimeOptions["preTurn"]
  /** Phase 1：工具失败上报（由频道层落库并生成问题编号）。 */
  readonly onIncident?: ButlerRuntimeOptions["onIncident"]
  /**
   * 跳过启动期的「中断任务回收」扫描。
   *
   * 只有进程首次装配时需要扫；配置变更（微信 `/set`）触发的重建不能扫，
   * 否则会把正在跑的任务当成孤儿标记掉。
   */
  readonly skipTaskRecovery?: boolean
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

export interface ButlerAssembly {
  readonly butler: ButlerRuntime
  readonly tasks: PiTaskPortAdapter
  readonly runner: PiTaskRunner
}

/**
 * Builds the assembly.
 *
 * The pi runner is imported lazily: pi ships ESM-only root exports, and this
 * module is reachable from the CJS eval harness. Loading pi eagerly would crash
 * that harness even when no butler task is ever started.
 */
export async function createButlerAssembly(
  options: ButlerAssemblyOptions,
): Promise<ButlerAssembly> {
  const env = options.env ?? process.env
  const maxConcurrentTasks =
    options.maxConcurrentTasks ?? resolveMaxConcurrentTasks(env, options.logger)
  const sessionStore =
    options.sessionStore ?? (options.db ? new DrizzleButlerSessionStore(options.db) : undefined)
  if (!sessionStore) {
    throw new Error("butler assembly requires either db or sessionStore")
  }

  let runner = options.taskRunner
  if (!runner) {
    const { createPiStreamFn, resolvePiModelFromEnv } =
      await import("@butler/runtime/execution/pi-model.js")
    const { createDefaultApprovalPolicy, PiTaskRunner } =
      await import("@butler/runtime/execution/pi-task-runner.js")
    const config = resolvePiModelFromEnv(env)
    const approvalTtlMs = options.approvalTtlMs ?? resolvePiApprovalTtlMs(env, options.logger)
    // 浏览器会话管理器只建一次：跨轮复用同一个 taskId 的 MCP 会话。
    const browserTools = createBrowserTools({
      ...resolveBrowserToolsConfig(env),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
    const bashSandbox = resolveTaskBashSandbox(env)
    runner = new PiTaskRunner({
      model: config.model,
      apiKey: config.apiKey,
      streamFn: createPiStreamFn({ model: config.model, apiKey: config.apiKey }),
      ...(options.taskSessionStore === undefined ? {} : { store: options.taskSessionStore }),
      ...(options.taskMemory === undefined ? {} : { memory: options.taskMemory }),
      ...(approvalTtlMs === undefined ? {} : { approvalTtlMs }),
      approvalPolicy: createDefaultApprovalPolicy(env),
      ...(bashSandbox === undefined ? {} : { bashSandbox }),
      maxConcurrentTasks,
      maxToolCalls: resolveTaskMaxToolCalls(env),
      contextMaxChars: resolveTaskContextMaxChars(env, options.logger),
      spillRetentionMs: resolveSpillRetentionMs(env, options.logger),
      // P14-C：任务层按项目目录发现 Skill；项目可用 .butler/prompts/ 覆盖提示词。
      // Phase 15：配置了能力中心时，由它统一管理托管 Skill 与工具包。
      skills: (cwd) =>
        options.capabilities === undefined
          ? createSkillRegistry({
              cwd,
              ...(options.logger === undefined ? {} : { logger: options.logger }),
            })
          : options.capabilities.skillRegistryFor(cwd),
      ...(options.capabilities === undefined
        ? {}
        : {
            capabilityToolNames: ({
              projectId,
              restricted,
            }: {
              projectId?: string
              restricted: boolean
            }) => {
              if (projectId === undefined) return undefined
              const names = options.capabilities?.exposure({
                layer: "task",
                projectId,
                ...(restricted ? { subagent: true } : {}),
              }).toolNames
              return names !== undefined && names.length > 0 ? names : undefined
            },
          }),
      resolveSystemPrompt: (input) =>
        readPromptOverride(input.cwd, input.parentTaskId === undefined ? "task" : "subagent") ??
        undefined,
      // P14-D：每轮构建一组 Web / 浏览器工具；浏览器默认关闭，按 ENV opt-in。
      verify: (cwd) => resolveVerifyConfig(cwd, env),
      extraTools: ({ cwd, taskId, projectId }) => [
        ...createWebTools({
          env,
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        }),
        ...(browserTools?.toolsFor({ cwd, taskId }) ?? []),
        ...(options.extraTaskTools?.({
          cwd,
          taskId,
          ...(projectId === undefined ? {} : { projectId }),
        }) ?? []),
      ],
      onTaskClosed: async (taskId) => {
        await browserTools?.close(taskId)
      },
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
  }

  // Restart recovery: do not leave orphaned running rows or expired approvals
  // looking actionable. Tool execution is never replayed automatically.
  // 配置变更导致的重建跳过这一步：那会误伤正在跑的任务。
  try {
    if (options.skipTaskRecovery === true) {
      // no-op: rebuild after config change
    } else {
      // PGlite is an exclusive single-process store, so a fresh assembly can
      // safely reclaim orphaned running rows. Postgres may be shared by another
      // live instance; do not fail its active tasks without an explicit opt-in.
      const postgresShared =
        (env["BUTLER_V5_DB"] ?? "").trim() === "postgres" ||
        ((env["DATABASE_URL"] ?? "").trim().length > 0 && env["NODE_ENV"] !== "test")
      if (!postgresShared || env["BUTLER_V5_RECOVER_INTERRUPTED_RUNS"] === "1") {
        await runner.recoverInterruptedRuns()
      }
      await runner.expirePendingApprovals()
    }
  } catch (error) {
    options.logger?.warn("[butler] task recovery scan failed", error)
  }

  const taskTimeoutMs = options.taskTimeoutMs ?? resolvePiTaskTimeoutMs(env, options.logger)
  const tasks = createPiTaskPortAdapter(runner, {
    resolveCwd: (projectId) => {
      const root = options.projects[projectId]
      if (!root) throw new Error(`unknown project: ${projectId}`)
      return root
    },
    ...(options.newTaskId === undefined ? {} : { newTaskId: options.newTaskId }),
    timeoutMs: taskTimeoutMs,
    maxConcurrentTasks,
    ...(options.detachedTasks === undefined ? {} : { detached: options.detachedTasks }),
    ...(options.onTaskSettled === undefined ? {} : { onSettled: options.onTaskSettled }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const butlerAdapter = options.butlerAdapter ?? pickLLMForRole(env, "plan")
  if (!butlerAdapter) {
    throw new Error("no LLM adapter configured for the butler runtime")
  }

  const butler = new ButlerRuntime({
    model: createButlerModelPort(butlerAdapter),
    tasks,
    store: sessionStore,
    ...(options.butlerMemory === undefined ? {} : { memory: options.butlerMemory }),
    ...(options.systemPrompt === undefined
      ? {
          // P14-C：未显式指定提示词时，允许项目用 .butler/prompts/butler.md 覆盖。
          resolveSystemPrompt: (projectId: string | undefined) => {
            const root = projectId === undefined ? undefined : options.projects[projectId]
            return root === undefined
              ? undefined
              : (readPromptOverride(root, "butler") ?? undefined)
          },
        }
      : { systemPrompt: options.systemPrompt }),
    ...(options.resolveProjectName === undefined
      ? {}
      : { resolveProjectName: options.resolveProjectName }),
    ...(options.extraTools === undefined ? {} : { extraTools: options.extraTools }),
    ...(options.onTaskSettled === undefined ? {} : { onTaskSettled: options.onTaskSettled }),
    ...(options.onApprovalSettled === undefined
      ? {}
      : { onApprovalSettled: options.onApprovalSettled }),
    ...(options.onProcedureSettled === undefined
      ? {}
      : { onProcedureSettled: options.onProcedureSettled }),
    ...(options.preTurn === undefined ? {} : { preTurn: options.preTurn }),
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.stageMemory === undefined ? {} : { stageMemory: options.stageMemory }),
    ...(options.summaryMinIntervalMs === undefined
      ? {}
      : { summaryMinIntervalMs: options.summaryMinIntervalMs }),
    memoryLlmIntakeEnabled: isMemoryLlmIntakeEnabled(env),
    // D4：只读文件工具需要知道项目工作区根目录；未知项目返回 undefined。
    resolveWorkspaceRoot:
      options.resolveWorkspaceRoot ??
      ((projectId) => (projectId === undefined ? undefined : options.projects[projectId])),
    ...(options.onIncident === undefined ? {} : { onIncident: options.onIncident }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  return { butler, tasks, runner }
}

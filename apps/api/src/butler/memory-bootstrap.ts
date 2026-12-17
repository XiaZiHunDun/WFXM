/**
 * agent-rag memory bootstrap for the Butler Runtime.
 *
 * agent-rag 是可选共享服务：这里通过动态 import 加载它的 client，并把适配器
 * 注入成普通端口，运行时永远不依赖 agent-rag。没有 agent-rag（未部署或未安装）
 * 时自动使用 WFXM 自带的本地 JSON 记忆，项目仍可正常运行。
 *
 * Modes (`BUTLER_V5_MEMORY_MODE`, default `local` — agent-rag 不默认接入):
 *   - local: bundled local JSON store (`BUTLER_V5_MEMORY_PATH`), ignores the URL.
 *   - auto: HTTP adapter first, local durable memory as fallback (Phase 8 §9);
 *           no URL or agent-rag unavailable → bundled local JSON memory.
 *   - http: agent-rag only; no local fallback.
 *   - off: memory disabled.
 *
 * Default owner is `owner`; multi-user deployments should set
 * `BUTLER_V5_OWNER_ID`. Every port swallows failures: memory never breaks a turn.
 */
import { homedir } from "node:os"
import type { DurableMemoryStore } from "@butler/persistence"
import { createDurableMemoryAdapter } from "../memory/local-memory.js"
import { createLocalMemoryPorts, resolveLocalMemoryPath } from "../memory/local-memory-store.js"
import { createMemoryChain } from "../memory/memory-runtime.js"
import { parseProjectRoots } from "./projects.js"
import {
  createHttpMemory,
  type AgentRagClientLike,
  type ProjectLocator,
  type SharedMemoryPorts,
} from "./memory-http.js"

export type ButlerMemoryMode = "local" | "http" | "http+durable"

export interface ButlerMemoryBootstrap {
  readonly ports: SharedMemoryPorts
  readonly ownerId: string
  readonly mode: ButlerMemoryMode
  /** File path (local) or base URL (http); never contains a token. */
  readonly target: string
  readonly projectId?: string
  /** Human-readable adapter chain, e.g. "http>durable". */
  readonly chain: string
  readonly fallback?: "durable"
}

export interface ButlerMemoryBootstrapDeps {
  /** Test seam; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
  /** Enables the durable fallback adapter in `auto` mode. */
  readonly durableMemoryStore?: DurableMemoryStore
  /** 测试/宿主注入的 agent-rag client；显式 null 表示强制不使用共享记忆。 */
  readonly agentRagClient?: AgentRagClientLike | null
  /**
   * Explicit project locator for this process. Wins over the workspace env:
   * the demo harness pins a temp `BUTLER_V5_WORKSPACE_ROOT`, which would
   * otherwise make agent-rag register (and recall from) the wrong project.
   */
  readonly project?: ProjectLocator
}

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function parseTimeout(raw: string): number | undefined {
  if (raw.length === 0) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function parseRetryMs(raw: string): number | undefined {
  if (raw.length === 0) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function projectLocatorFromEnv(env: NodeJS.ProcessEnv): ProjectLocator | undefined {
  const path = envValue(env, "BUTLER_V5_MEMORY_PROJECT_PATH")
  if (path.length > 0) return { localPath: path }

  const remote = envValue(env, "BUTLER_V5_MEMORY_PROJECT_REMOTE")
  if (remote.length > 0) return { remoteUrl: remote }

  const workspace =
    envValue(env, "BUTLER_V5_WORKSPACE_ROOT") || envValue(env, "BUTLER_V5_DEMO_WORKSPACE")
  return workspace.length === 0 ? undefined : { localPath: workspace }
}

/**
 * 每个 WFXM projectId 的 agent-rag 定位。`task`/`wechat`/`schedule` 都映射到
 * 工作区根目录，与 runtime-provider 的项目表保持一致；未知 projectId 回落默认项目。
 * 显式提供 project（如 demo harness 钉住临时工作区）时用它兜底，避免解析到临时目录。
 */
function projectLocatorsFromEnv(
  env: NodeJS.ProcessEnv,
  project?: ProjectLocator,
): Readonly<Record<string, ProjectLocator>> | undefined {
  const roots = parseProjectRoots(env)
  const map: Record<string, ProjectLocator> = {}
  for (const [projectId, path] of Object.entries(roots)) {
    map[projectId] = { localPath: path }
  }
  const workspace =
    envValue(env, "BUTLER_V5_WORKSPACE_ROOT") || envValue(env, "BUTLER_V5_DEMO_WORKSPACE")
  const defaultLocator = project ?? (workspace.length > 0 ? { localPath: workspace } : undefined)
  if (defaultLocator !== undefined) {
    for (const key of ["task", "wechat", "schedule"]) {
      if (map[key] === undefined) map[key] = defaultLocator
    }
  }
  return Object.keys(map).length === 0 ? undefined : map
}

function parseMode(env: NodeJS.ProcessEnv): "auto" | "http" | "local" | "off" {
  const raw = envValue(env, "BUTLER_V5_MEMORY_MODE").toLowerCase()
  // 默认只有 WFXM 自带本地记忆；agent-rag 必须显式配置 auto/http 才接入。
  if (raw.length === 0) return "local"
  if (raw === "auto" || raw === "http" || raw === "local" || raw === "off") return raw
  // eslint-disable-next-line no-console -- invalid operator config must be visible
  console.error(`[butler-memory] unknown BUTLER_V5_MEMORY_MODE="${raw}", falling back to local`)
  return "local"
}

function memoryTrace(event: string, detail?: Record<string, unknown>): void {
  const suffix = detail === undefined ? "" : ` ${JSON.stringify(detail)}`
  // eslint-disable-next-line no-console -- degraded memory paths must reach operators
  console.error(`[butler-memory] ${event}${suffix}`)
}

function createEmbeddedMemory(ownerId: string, path: string): ButlerMemoryBootstrap {
  return {
    ports: createLocalMemoryPorts({ path, ownerId }),
    ownerId,
    mode: "local",
    target: path,
    chain: "local",
  }
}

export async function createButlerMemoryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: ButlerMemoryBootstrapDeps = {},
): Promise<ButlerMemoryBootstrap | null> {
  const mode = parseMode(env)
  if (mode === "off") return null

  // 单 owner 部署可以零配置启动；多用户部署应显式设置 owner。
  const ownerId = envValue(env, "BUTLER_V5_OWNER_ID") || "owner"

  const baseUrl = envValue(env, "BUTLER_V5_MEMORY_URL")
  const localPath = resolveLocalMemoryPath(env, homedir())

  if (mode === "local") {
    return createEmbeddedMemory(ownerId, localPath)
  }

  if (baseUrl.length === 0) {
    if (mode === "http") {
      memoryTrace("http mode requires BUTLER_V5_MEMORY_URL; memory stays off")
      return null
    }
    // auto 且没有共享服务：使用 WFXM 自带本地存储，保证零依赖可用。
    return createEmbeddedMemory(ownerId, localPath)
  }

  if (deps.agentRagClient === null) {
    if (mode === "http") {
      memoryTrace("http mode: agent-rag disabled by host; memory stays off")
      return null
    }
    memoryTrace("agent-rag disabled by host; using local memory")
    return createEmbeddedMemory(ownerId, localPath)
  }

  const token =
    envValue(env, "BUTLER_V5_MEMORY_TOKEN") || envValue(env, "AGENT_RAG_TOKEN") || undefined
  const clientName = envValue(env, "BUTLER_V5_MEMORY_CLIENT") || "wfxm"
  const timeoutMs = parseTimeout(envValue(env, "BUTLER_V5_MEMORY_TIMEOUT_MS"))
  const projectRetryMs = parseRetryMs(envValue(env, "BUTLER_V5_MEMORY_PROJECT_RETRY_MS"))
  const project = deps.project ?? projectLocatorFromEnv(env)
  const projectLocators = projectLocatorsFromEnv(env, project)
  // HTTP ports swallow errors by design; relay them to the chain so it can
  // fall back instead of silently dropping the write.
  const failureListeners: ((operation: string, error: unknown) => void)[] = []
  const http = await createHttpMemory({
    baseUrl,
    ownerId,
    token,
    clientName,
    ...(project === undefined ? {} : { project }),
    ...(projectLocators === undefined ? {} : { projectLocators }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(projectRetryMs === undefined ? {} : { projectRetryMs }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    ...(deps.agentRagClient === undefined ? {} : { client: deps.agentRagClient }),
    onFailure: (operation, error) => {
      for (const listener of failureListeners) listener(operation, error)
    },
  })
  if (http === null) {
    if (mode === "http") {
      memoryTrace("http mode: agent-rag unavailable; memory stays off")
      return null
    }
    memoryTrace("agent-rag adapter unavailable; using local memory")
    return createEmbeddedMemory(ownerId, localPath)
  }

  const durableStore = mode === "auto" ? deps.durableMemoryStore : undefined
  const fallback =
    durableStore === undefined
      ? undefined
      : {
          id: "durable" as const,
          ports: createDurableMemoryAdapter({ store: durableStore, ownerId, env }),
        }
  const chain = createMemoryChain({
    primary: {
      id: "http",
      ports: http.ports,
      subscribeFailure: (listener) => {
        failureListeners.push(listener)
      },
    },
    ...(fallback === undefined ? {} : { fallback }),
    trace: memoryTrace,
  })
  const withDurable = fallback !== undefined

  return {
    ports: chain.ports,
    ownerId,
    mode: withDurable ? "http+durable" : "http",
    target: baseUrl,
    chain: chain.state().chain,
    ...(http.projectId === undefined ? {} : { projectId: http.projectId }),
    ...(withDurable ? { fallback: "durable" as const } : {}),
  }
}

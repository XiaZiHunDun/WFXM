/**
 * agent-rag memory bootstrap for the Butler Runtime.
 *
 * Modes (`BUTLER_V5_MEMORY_MODE`, default `local` → embedded when DB store is wired):
 *   - embedded / local: `durable_memories` via DurableMemoryStore when the host injects it.
 *   - legacy-json: bundled JSON (`BUTLER_V5_MEMORY_PATH`); opt-in only.
 *   - auto: HTTP adapter first, embedded durable fallback when store + URL/agent-rag path applies.
 *   - http: agent-rag only; no local fallback.
 *   - off: memory disabled.
 *
 * Default owner is `owner`. Every port swallows failures: memory never breaks a turn.
 */
import { homedir } from "node:os"
import type { DurableMemoryStore } from "@butler/persistence"
import { resolveOwnerMemorySubject } from "../bootstrap/env-util.js"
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

export type ButlerMemoryMode = "embedded" | "legacy-json" | "http" | "http+durable"

export interface ButlerMemoryBootstrap {
  readonly ports: SharedMemoryPorts
  readonly ownerId: string
  readonly mode: ButlerMemoryMode
  /** embedded target sentinel or JSON path / HTTP base URL */
  readonly target: string
  readonly projectId?: string
  /** Human-readable adapter chain, e.g. "http>embedded". */
  readonly chain: string
  readonly fallback?: "durable"
}

export interface ButlerMemoryBootstrapDeps {
  /** Test seam; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
  /** Embedded / auto fallback adapter (`durable_memories`). */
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

const EMBEDDED_TARGET = "embedded:durable_memories"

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

type ParsedMemoryMode = "auto" | "http" | "embedded" | "legacy-json" | "off"

function parseMode(env: NodeJS.ProcessEnv): ParsedMemoryMode {
  const raw = envValue(env, "BUTLER_V5_MEMORY_MODE").toLowerCase()
  if (raw.length === 0 || raw === "local" || raw === "embedded") return "embedded"
  if (raw === "legacy-json") return "legacy-json"
  if (raw === "auto" || raw === "http" || raw === "off") return raw
  // eslint-disable-next-line no-console -- invalid operator config must be visible
  console.error(`[butler-memory] unknown BUTLER_V5_MEMORY_MODE="${raw}", falling back to embedded`)
  return "embedded"
}

function memoryTrace(event: string, detail?: Record<string, unknown>): void {
  const suffix = detail === undefined ? "" : ` ${JSON.stringify(detail)}`
  // eslint-disable-next-line no-console -- degraded memory paths must reach operators
  console.error(`[butler-memory] ${event}${suffix}`)
}

function createLegacyJsonMemory(ownerId: string, path: string): ButlerMemoryBootstrap {
  return {
    ports: createLocalMemoryPorts({ path, ownerId }),
    ownerId,
    mode: "legacy-json",
    target: path,
    chain: "legacy-json",
  }
}

function createEmbeddedDurableMemory(
  ownerId: string,
  store: DurableMemoryStore,
  env: NodeJS.ProcessEnv,
): ButlerMemoryBootstrap {
  return {
    ports: createDurableMemoryAdapter({ store, ownerId, env }),
    ownerId,
    mode: "embedded",
    target: EMBEDDED_TARGET,
    chain: "embedded",
  }
}

/** `local` / `embedded` / unset: durable table when store present, else legacy JSON. */
function resolveBundledMemory(
  env: NodeJS.ProcessEnv,
  ownerId: string,
  localPath: string,
  store: DurableMemoryStore | undefined,
  forced: ParsedMemoryMode,
): ButlerMemoryBootstrap | null {
  if (forced === "legacy-json") {
    return createLegacyJsonMemory(ownerId, localPath)
  }
  if (store !== undefined) {
    return createEmbeddedDurableMemory(ownerId, store, env)
  }
  const rawMode = envValue(env, "BUTLER_V5_MEMORY_MODE").toLowerCase()
  if (rawMode === "embedded") {
    memoryTrace("embedded mode requires durableMemoryStore; memory stays off")
    return null
  }
  memoryTrace("no durableMemoryStore; falling back to legacy-json memory file")
  return createLegacyJsonMemory(ownerId, localPath)
}

export async function createButlerMemoryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: ButlerMemoryBootstrapDeps = {},
): Promise<ButlerMemoryBootstrap | null> {
  const mode = parseMode(env)
  if (mode === "off") return null

  // legacy-json 旧文件里的 ownerId 固定是 `owner`；保持旧解析，只有新形态才对齐配置的 owner subject。
  const configuredOwnerId = envValue(env, "BUTLER_V5_OWNER_ID") || "owner"
  const ownerId = mode === "legacy-json" ? configuredOwnerId : resolveOwnerMemorySubject(env)
  const baseUrl = envValue(env, "BUTLER_V5_MEMORY_URL")
  const localPath = resolveLocalMemoryPath(env, homedir())
  const store = deps.durableMemoryStore

  if (mode === "embedded" || mode === "legacy-json") {
    return resolveBundledMemory(env, ownerId, localPath, store, mode)
  }

  if (baseUrl.length === 0) {
    if (mode === "http") {
      memoryTrace("http mode requires BUTLER_V5_MEMORY_URL; memory stays off")
      return null
    }
    return resolveBundledMemory(env, ownerId, localPath, store, "embedded")
  }

  if (deps.agentRagClient === null) {
    if (mode === "http") {
      memoryTrace("http mode: agent-rag disabled by host; memory stays off")
      return null
    }
    memoryTrace("agent-rag disabled by host; using bundled memory")
    return resolveBundledMemory(env, ownerId, localPath, store, "embedded")
  }

  const token =
    envValue(env, "BUTLER_V5_MEMORY_TOKEN") || envValue(env, "AGENT_RAG_TOKEN") || undefined
  const clientName = envValue(env, "BUTLER_V5_MEMORY_CLIENT") || "wfxm"
  const timeoutMs = parseTimeout(envValue(env, "BUTLER_V5_MEMORY_TIMEOUT_MS"))
  const projectRetryMs = parseRetryMs(envValue(env, "BUTLER_V5_MEMORY_PROJECT_RETRY_MS"))
  const project = deps.project ?? projectLocatorFromEnv(env)
  const projectLocators = projectLocatorsFromEnv(env, project)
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
    memoryTrace("agent-rag adapter unavailable; using bundled memory")
    return resolveBundledMemory(env, ownerId, localPath, store, "embedded")
  }

  const fallback =
    mode === "auto" && store !== undefined
      ? {
          id: "durable" as const,
          ports: createDurableMemoryAdapter({ store, ownerId, env }),
        }
      : undefined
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
  const withEmbedded = fallback !== undefined

  return {
    ports: chain.ports,
    ownerId,
    mode: withEmbedded ? "http+durable" : "http",
    target: baseUrl,
    chain: chain.state().chain,
    ...(http.projectId === undefined ? {} : { projectId: http.projectId }),
    ...(withEmbedded ? { fallback: "durable" as const } : {}),
  }
}

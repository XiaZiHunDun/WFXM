/**
 * agent-rag memory bootstrap for the Butler Runtime.
 *
 * This is the only WFXM file that imports agent-rag: the adapters are wired
 * here and injected as plain ports, so runtimes stay storage-agnostic.
 *
 * Modes (`BUTLER_V5_MEMORY_MODE`, default `auto`):
 *   - auto: HTTP adapter first, local durable memory as fallback (Phase 8 §9).
 *   - http: agent-rag only; no local fallback.
 *   - local: embedded JSON store (`BUTLER_V5_MEMORY_PATH`), ignores the URL.
 *   - off: memory disabled.
 *
 * Legacy env (`BUTLER_V5_MEMORY_URL` / `_PATH` / `_TOKEN` / `_OWNER_ID` ...)
 * keeps its meaning. Memory is opt-in: without a mode target it stays off and
 * the butler keeps working without recall.
 */
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { ProjectLocator } from "@agent-rag/core"
import { createWfxmMemoryPorts } from "@agent-rag/adapters"
import { AgentRagClient } from "@agent-rag/client"
import { JsonTextStore } from "@agent-rag/store-text/json"
import type { DurableMemoryStore } from "@butler/persistence"
import { createDurableMemoryAdapter } from "./local-memory.js"
import { createMemoryChain } from "./memory-runtime.js"
import { createHttpMemory, type SharedMemoryPorts } from "./butler-memory-http.js"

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

function parseMode(env: NodeJS.ProcessEnv): "auto" | "http" | "local" | "off" {
  const raw = envValue(env, "BUTLER_V5_MEMORY_MODE").toLowerCase()
  if (raw.length === 0) return "auto"
  if (raw === "auto" || raw === "http" || raw === "local" || raw === "off") return raw
  // eslint-disable-next-line no-console -- invalid operator config must be visible
  console.error(`[butler-memory] unknown BUTLER_V5_MEMORY_MODE="${raw}", falling back to auto`)
  return "auto"
}

function memoryTrace(event: string, detail?: Record<string, unknown>): void {
  const suffix = detail === undefined ? "" : ` ${JSON.stringify(detail)}`
  // eslint-disable-next-line no-console -- degraded memory paths must reach operators
  console.error(`[butler-memory] ${event}${suffix}`)
}

async function createEmbeddedMemory(
  env: NodeJS.ProcessEnv,
  ownerId: string,
  path: string,
): Promise<ButlerMemoryBootstrap> {
  await mkdir(dirname(path), { recursive: true })
  const store = await JsonTextStore.open(path)
  const client = new AgentRagClient({ store })
  return {
    ports: createWfxmMemoryPorts({ client, ownerId }),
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

  const ownerId = envValue(env, "BUTLER_V5_OWNER_ID")
  if (ownerId.length === 0) return null

  const baseUrl = envValue(env, "BUTLER_V5_MEMORY_URL")
  const path = envValue(env, "BUTLER_V5_MEMORY_PATH")

  if (mode === "local") {
    if (path.length === 0) {
      memoryTrace("local mode requires BUTLER_V5_MEMORY_PATH; memory stays off")
      return null
    }
    return createEmbeddedMemory(env, ownerId, path)
  }

  if (baseUrl.length === 0) {
    if (mode === "http") {
      memoryTrace("http mode requires BUTLER_V5_MEMORY_URL; memory stays off")
      return null
    }
    // auto without a URL: keep the pre-existing embedded behaviour.
    if (path.length === 0) return null
    return createEmbeddedMemory(env, ownerId, path)
  }

  const token =
    envValue(env, "BUTLER_V5_MEMORY_TOKEN") || envValue(env, "AGENT_RAG_TOKEN") || undefined
  const clientName = envValue(env, "BUTLER_V5_MEMORY_CLIENT") || "wfxm"
  const timeoutMs = parseTimeout(envValue(env, "BUTLER_V5_MEMORY_TIMEOUT_MS"))
  const projectRetryMs = parseRetryMs(envValue(env, "BUTLER_V5_MEMORY_PROJECT_RETRY_MS"))
  const project = deps.project ?? projectLocatorFromEnv(env)
  // HTTP ports swallow errors by design; relay them to the chain so it can
  // fall back instead of silently dropping the write.
  const failureListeners: ((operation: string, error: unknown) => void)[] = []
  const http = await createHttpMemory({
    baseUrl,
    ownerId,
    token,
    clientName,
    ...(project === undefined ? {} : { project }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(projectRetryMs === undefined ? {} : { projectRetryMs }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    onFailure: (operation, error) => {
      for (const listener of failureListeners) listener(operation, error)
    },
  })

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

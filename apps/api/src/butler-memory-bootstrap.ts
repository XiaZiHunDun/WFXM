/**
 * agent-rag memory bootstrap for the Butler Runtime.
 *
 * This is the only WFXM file that imports agent-rag: the adapters are wired
 * here and injected as plain ports, so runtimes stay storage-agnostic.
 *
 * Two modes:
 *   - HTTP (Phase 8): BUTLER_V5_MEMORY_URL + BUTLER_V5_OWNER_ID. Shared with
 *     dsh-wfxm through one agent-rag `serve` process.
 *   - Embedded: BUTLER_V5_MEMORY_PATH + BUTLER_V5_OWNER_ID. Local JSON file,
 *     kept for offline/dev use.
 *
 * Memory is opt-in: without either mode it is disabled and the butler keeps
 * working without recall.
 */
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { ProjectLocator } from "@agent-rag/core"
import { createWfxmMemoryPorts } from "@agent-rag/adapters"
import { AgentRagClient } from "@agent-rag/client"
import { JsonTextStore } from "@agent-rag/store-text/json"
import { createHttpMemory, type SharedMemoryPorts } from "./butler-memory-http.js"

export interface ButlerMemoryBootstrap {
  readonly ports: SharedMemoryPorts
  readonly ownerId: string
  readonly mode: "local" | "http"
  /** File path (local) or base URL (http); never contains a token. */
  readonly target: string
  readonly projectId?: string
}

export interface ButlerMemoryBootstrapDeps {
  /** Test seam; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
}

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function parseTimeout(raw: string): number | undefined {
  if (raw.length === 0) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : undefined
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

export async function createButlerMemoryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: ButlerMemoryBootstrapDeps = {},
): Promise<ButlerMemoryBootstrap | null> {
  const ownerId = envValue(env, "BUTLER_V5_OWNER_ID")
  if (ownerId.length === 0) return null

  const baseUrl = envValue(env, "BUTLER_V5_MEMORY_URL")
  if (baseUrl.length > 0) {
    const token =
      envValue(env, "BUTLER_V5_MEMORY_TOKEN") || envValue(env, "AGENT_RAG_TOKEN") || undefined
    const clientName = envValue(env, "BUTLER_V5_MEMORY_CLIENT") || "wfxm"
    const timeoutMs = parseTimeout(envValue(env, "BUTLER_V5_MEMORY_TIMEOUT_MS"))
    const project = projectLocatorFromEnv(env)
    const http = await createHttpMemory({
      baseUrl,
      ownerId,
      token,
      clientName,
      ...(project === undefined ? {} : { project }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    })
    return {
      ports: http.ports,
      ownerId,
      mode: "http",
      target: baseUrl,
      ...(http.projectId === undefined ? {} : { projectId: http.projectId }),
    }
  }

  const path = envValue(env, "BUTLER_V5_MEMORY_PATH")
  if (path.length === 0) return null

  await mkdir(dirname(path), { recursive: true })
  const store = await JsonTextStore.open(path)
  const client = new AgentRagClient({ store })
  return {
    ports: createWfxmMemoryPorts({ client, ownerId }),
    ownerId,
    mode: "local",
    target: path,
  }
}

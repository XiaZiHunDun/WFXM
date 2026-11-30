/**
 * Phase 8: HTTP-backed agent-rag memory ports.
 *
 * The embedded mode (BUTLER_V5_MEMORY_PATH) stores memory in a per-process
 * JSON file, so WFXM and dsh-wfxm cannot see each other's records. When
 * BUTLER_V5_MEMORY_URL is configured we talk to a shared agent-rag server
 * instead: both assistants read/write the same owner + project scopes.
 *
 * This module is the only place that maps WFXM's ports onto agent-rag's HTTP
 * contract. Memory failures must never break a task, so every port method
 * degrades to a no-op (with an operator log) instead of throwing.
 */
import { AgentRagHttpClient } from "@agent-rag/client"
import type { ProjectLocator } from "@agent-rag/core"
import type {
  ButlerMemoryFact,
  ButlerMemoryPort,
  ButlerProfileSnapshot,
  ButlerSessionSummaryEvent,
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryEvent, TaskMemoryPort } from "@butler/ports/core/task-memory.js"

/** Concrete butler port used by both local and HTTP modes. */
export interface SharedButlerMemory extends ButlerMemoryPort {
  recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void>
  recallUserMemory(
    query: string,
    limit?: number,
    userId?: string,
  ): Promise<readonly RecalledUserMemory[]>
}

export interface SharedMemoryPorts {
  readonly butler: SharedButlerMemory
  readonly task: TaskMemoryPort
}

/** Minimal client surface used by the ports (keeps tests free of the class). */
export interface HttpMemoryClient {
  reportSession(input: Parameters<AgentRagHttpClient["reportSession"]>[0]): Promise<unknown>
  reportTask(input: Parameters<AgentRagHttpClient["reportTask"]>[0]): Promise<unknown>
  recall(
    input: Parameters<AgentRagHttpClient["recall"]>[0],
  ): Promise<readonly { readonly record: { readonly title: string; readonly text: string } }[]>
  remember(input: Parameters<AgentRagHttpClient["remember"]>[0]): Promise<unknown>
}

export interface HttpMemoryPortsOptions {
  readonly client: HttpMemoryClient
  readonly ownerId: string
  /** Recorded in source.client on the server, e.g. "wfxm". */
  readonly clientName?: string
  /** Resolved at bootstrap; when absent project recall is skipped. */
  readonly projectId?: string
  /**
   * Called when `projectId` is still missing (bootstrap resolve failed because
   * agent-rag was not up yet). Implementations should throttle re-resolution.
   */
  readonly ensureProjectId?: () => Promise<string | undefined>
  /** Sent on task reports when projectId resolution failed. */
  readonly project?: ProjectLocator
  readonly userLimit?: number
  readonly projectLimit?: number
  /**
   * Phase 8 §9: the ports swallow errors so a turn never fails, but the
   * adapter chain still needs to see them to fall back to durable memory.
   */
  readonly onFailure?: (operation: string, error: unknown) => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logMemoryIssue(message: string): void {
  // eslint-disable-next-line no-console -- memory failures must reach operators
  console.error(`[butler-memory] ${message}`)
}

function profileOf(
  profile: ButlerProfileSnapshot | undefined,
): Parameters<AgentRagHttpClient["reportSession"]>[0]["profile"] {
  if (profile === undefined) return undefined
  return {
    ...(profile.displayName === undefined ? {} : { displayName: profile.displayName }),
    ...(profile.communicationStyle === undefined
      ? {}
      : { communicationStyle: profile.communicationStyle }),
    ...(profile.preferences === undefined ? {} : { preferences: profile.preferences }),
    ...(profile.commitments === undefined ? {} : { commitments: profile.commitments }),
    ...(profile.relationships === undefined ? {} : { relationships: profile.relationships }),
  }
}

function factOf(fact: ButlerMemoryFact): {
  title: string
  text: string
  kind?: NonNullable<ButlerMemoryFact["kind"]>
  tags?: readonly string[]
} {
  return {
    title: fact.title,
    text: fact.text,
    ...(fact.kind === undefined ? {} : { kind: fact.kind }),
    ...(fact.tags === undefined ? {} : { tags: fact.tags }),
  }
}

/**
 * Build WFXM ports on top of a shared agent-rag client.
 *
 * User memory is always recalled; project memory is recalled too once
 * `resolveProject` succeeded, so conventions written by dsh-wfxm show up in
 * WFXM turns (and vice versa).
 */
export function createHttpMemoryPorts(options: HttpMemoryPortsOptions): SharedMemoryPorts {
  const userLimit = options.userLimit ?? 6
  const projectLimit = options.projectLimit ?? 5
  const clientName = options.clientName ?? "wfxm"
  // WFXM 的内部 subject（微信 openid / demo 用户名）不是 agent-rag 的 owner。
  // 共享模式下统一用配置的 owner，避免读到空 scope；本地模式保持原行为。
  const sharedOwnerId = options.ownerId

  // A demo/gateway may start before agent-rag, so the bootstrap resolve can
  // fail and leave the project scope invisible for the rest of the process.
  // Retry lazily instead of requiring a restart.
  async function currentProjectId(): Promise<string | undefined> {
    if (options.projectId !== undefined) return options.projectId
    return options.ensureProjectId === undefined ? undefined : options.ensureProjectId()
  }

  const butler: SharedButlerMemory = {
    async recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void> {
      try {
        await options.client.reportSession({
          ownerId: sharedOwnerId,
          sessionId: event.sessionId,
          summary: event.summary,
          ...(event.profile === undefined ? {} : { profile: profileOf(event.profile) }),
          ...(event.facts === undefined ? {} : { facts: event.facts.map(factOf) }),
          client: clientName,
          occurredAt: event.occurredAt,
        })
      } catch (error) {
        options.onFailure?.("recordSessionSummary", error)
        logMemoryIssue(`session report failed: ${errorMessage(error)}`)
      }
    },

    async rememberUserMemory(input): Promise<void> {
      try {
        await options.client.remember({
          ownerId: sharedOwnerId,
          scope: "user",
          kind: input.fact.kind ?? "note",
          title: input.fact.title,
          text: input.fact.text,
          ...(input.fact.tags === undefined ? {} : { tags: input.fact.tags }),
          client: clientName,
        })
      } catch (error) {
        options.onFailure?.("rememberUserMemory", error)
        logMemoryIssue(`remember failed: ${errorMessage(error)}`)
      }
    },

    async recallUserMemory(
      query: string,
      limit?: number,
      _userId?: string,
    ): Promise<readonly RecalledUserMemory[]> {
      const owner = sharedOwnerId
      try {
        const userHits = await options.client.recall({
          ownerId: owner,
          text: query,
          limit: limit ?? userLimit,
        })
        const projectId = await currentProjectId()
        const projectHits =
          projectId === undefined
            ? []
            : await options.client.recall({
                ownerId: owner,
                projectId,
                text: query,
                limit: projectLimit,
              })
        const seen = new Set<string>()
        const merged: RecalledUserMemory[] = []
        for (const hit of [...userHits, ...projectHits]) {
          const key = `${hit.record.title}\u0000${hit.record.text}`
          if (seen.has(key)) continue
          seen.add(key)
          merged.push({ title: hit.record.title, text: hit.record.text })
        }
        return merged
      } catch (error) {
        options.onFailure?.("recallUserMemory", error)
        logMemoryIssue(`recall failed: ${errorMessage(error)}`)
        return []
      }
    },
  }

  const task: TaskMemoryPort = {
    async recordTaskOutcome(event: TaskMemoryEvent): Promise<void> {
      const projectId = await currentProjectId()
      const target =
        projectId !== undefined
          ? { projectId }
          : options.project === undefined
            ? null
            : { project: options.project }
      if (target === null) {
        logMemoryIssue("task report skipped: set BUTLER_V5_MEMORY_PROJECT_PATH or _PROJECT_REMOTE")
        return
      }
      try {
        await options.client.reportTask({
          ownerId: options.ownerId,
          ...target,
          taskId: event.taskId,
          goal: event.goal,
          summary: event.summary,
          status: event.status,
          ...(event.changedFiles === undefined ? {} : { changedFiles: event.changedFiles }),
          ...(event.tests === undefined ? {} : { tests: event.tests }),
          client: clientName,
          occurredAt: event.occurredAt,
        })
      } catch (error) {
        options.onFailure?.("recordTaskOutcome", error)
        logMemoryIssue(`task report failed: ${errorMessage(error)}`)
      }
    },
  }

  return { butler, task }
}

export interface HttpMemoryBootstrapOptions {
  readonly baseUrl: string
  readonly ownerId: string
  readonly token?: string
  readonly clientName?: string
  readonly project?: ProjectLocator
  readonly timeoutMs?: number
  /** Minimum gap between lazy re-resolution attempts; default 5000ms. */
  readonly projectRetryMs?: number
  readonly fetchImpl?: typeof fetch
  /** Phase 8 §9: forwarded to the ports so the chain can observe failures. */
  readonly onFailure?: (operation: string, error: unknown) => void
}

export interface HttpMemoryBootstrap {
  readonly ports: SharedMemoryPorts
  readonly ownerId: string
  readonly projectId?: string
}

/**
 * Create HTTP ports and try to resolve the project once.
 *
 * Resolution failure is non-fatal: user recall and task reporting (which can
 * carry the locator itself) keep working, and the next restart retries.
 */
export async function createHttpMemory(
  options: HttpMemoryBootstrapOptions,
): Promise<HttpMemoryBootstrap> {
  const client = new AgentRagHttpClient({
    baseUrl: options.baseUrl,
    ownerId: options.ownerId,
    client: options.clientName ?? "wfxm",
    ...(options.token === undefined || options.token.length === 0 ? {} : { token: options.token }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetch: options.fetchImpl }),
  })

  let projectId: string | undefined
  let lastProjectAttemptAt = 0
  const projectRetryMs = options.projectRetryMs ?? 5_000

  async function ensureProjectId(): Promise<string | undefined> {
    if (projectId !== undefined) return projectId
    if (options.project === undefined) return undefined
    const now = Date.now()
    if (now - lastProjectAttemptAt < projectRetryMs) return undefined
    lastProjectAttemptAt = now
    try {
      projectId = (await client.resolveProject(options.project)).projectId
      logMemoryIssue(`project resolved: ${projectId}`)
      return projectId
    } catch (error) {
      logMemoryIssue(`project resolve failed: ${errorMessage(error)}`)
      return undefined
    }
  }
  await ensureProjectId()

  return {
    ports: createHttpMemoryPorts({
      client,
      ownerId: options.ownerId,
      ...(options.clientName === undefined ? {} : { clientName: options.clientName }),
      ...(projectId === undefined ? {} : { projectId }),
      ensureProjectId,
      ...(options.project === undefined ? {} : { project: options.project }),
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    }),
    ownerId: options.ownerId,
    ...(projectId === undefined ? {} : { projectId }),
  }
}

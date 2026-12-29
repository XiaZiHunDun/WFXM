/**
 * Memory adapter chain (Phase 8 §9).
 *
 * `runButlerLoop` only knows the `SharedMemoryPorts` surface, so availability
 * is decided here at the composition root: agent-rag first, local durable
 * memory when the shared service is empty, failing, slow, or circuit-broken.
 *
 * Invariants:
 *   - no port ever throws: a memory failure must not fail a turn;
 *   - reads fall back on empty/error/timeout, writes fall back on error/timeout;
 *   - the breaker opens after `failureThreshold` consecutive failures and is
 *     probed again after `cooldownMs`.
 */
import type {
  ButlerSessionSummaryEvent,
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryEvent } from "@butler/ports/core/task-memory.js"
import type { SharedMemoryPorts } from "../butler/memory-http.js"

export type MemoryAdapterId = "http" | "durable" | "off"

export interface MemoryAdapter {
  readonly id: MemoryAdapterId
  readonly ports: SharedMemoryPorts
  /**
   * HTTP ports swallow their own errors (a turn must never fail), so they
   * report failures through this hook; the chain then knows a call that
   * "succeeded" actually lost its write and should fall back.
   */
  readonly subscribeFailure?: (listener: (operation: string, error: unknown) => void) => void
}

export interface MemoryChainState {
  /** e.g. "http>durable", "http", "durable". */
  readonly chain: string
  readonly breakerOpen: boolean
  readonly consecutiveFailures: number
  readonly lastError?: string
}

export interface MemoryChainOptions {
  readonly primary?: MemoryAdapter
  readonly fallback?: MemoryAdapter
  /** Recall budget; default 800ms. */
  readonly readTimeoutMs?: number
  /** Write budget; default 1500ms. */
  readonly writeTimeoutMs?: number
  readonly failureThreshold?: number
  readonly cooldownMs?: number
  readonly now?: () => number
  readonly trace?: (event: string, detail?: Record<string, unknown>) => void
}

export interface MemoryChain {
  readonly ports: SharedMemoryPorts
  readonly state: () => MemoryChainState
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logMemoryIssue(message: string): void {
  // eslint-disable-next-line no-console -- memory failures must reach operators
  console.error(`[butler-memory] ${message}`)
}

/**
 * Race `work` against a deadline. The loser's rejection is always observed,
 * so a late failure after a timeout never becomes an unhandled rejection.
 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function createMemoryChain(options: MemoryChainOptions): MemoryChain {
  const primary = options.primary
  const fallback = options.fallback
  const readTimeoutMs = options.readTimeoutMs ?? 800
  const writeTimeoutMs = options.writeTimeoutMs ?? 1500
  const failureThreshold = options.failureThreshold ?? 3
  const cooldownMs = options.cooldownMs ?? 30_000
  const now = options.now ?? Date.now
  const trace = options.trace ?? (() => {})

  const chain =
    primary !== undefined && fallback !== undefined
      ? `${primary.id}>${fallback.id}`
      : primary !== undefined
        ? primary.id
        : fallback !== undefined
          ? fallback.id
          : "off"

  let consecutiveFailures = 0
  let breakerOpenedAt: number | null = null
  let lastError: string | undefined

  function breakerOpen(): boolean {
    if (breakerOpenedAt === null) return false
    if (now() - breakerOpenedAt >= cooldownMs) {
      breakerOpenedAt = null
      consecutiveFailures = 0
      trace("memory.breaker.closed")
      return false
    }
    return true
  }

  function noteSuccess(): void {
    consecutiveFailures = 0
    breakerOpenedAt = null
  }

  function noteFailure(operation: string, error: unknown): void {
    consecutiveFailures += 1
    lastError = `${operation}: ${errorMessage(error)}`
    trace("memory.primary.failed", {
      operation,
      consecutiveFailures,
      error: errorMessage(error),
    })
    if (consecutiveFailures >= failureThreshold && breakerOpenedAt === null) {
      breakerOpenedAt = now()
      logMemoryIssue(`breaker open after ${consecutiveFailures} failures: ${lastError}`)
      trace("memory.breaker.open", { operation })
    }
  }

  primary?.subscribeFailure?.((operation, error) => noteFailure(operation, error))

  async function writeWithFallback(
    operation: string,
    run: (ports: SharedMemoryPorts) => Promise<void>,
    fallbackRun: (ports: SharedMemoryPorts) => Promise<void>,
  ): Promise<void> {
    if (primary !== undefined && !breakerOpen()) {
      const failuresBefore = consecutiveFailures
      try {
        await withTimeout(run(primary.ports), writeTimeoutMs, operation)
        // HTTP ports report failures through the hook instead of throwing.
        if (consecutiveFailures === failuresBefore) {
          noteSuccess()
          return
        }
        trace("memory.primary.swallowed", { operation })
      } catch (error) {
        noteFailure(operation, error)
      }
    } else if (primary !== undefined) {
      trace("memory.primary.skipped", { operation, reason: "breaker" })
    }

    if (fallback === undefined) {
      logMemoryIssue(`${operation} dropped: no fallback adapter`)
      return
    }
    try {
      await withTimeout(fallbackRun(fallback.ports), writeTimeoutMs, `${operation}:fallback`)
      trace("memory.fallback.durable", { operation })
    } catch (error) {
      lastError = `${operation}:fallback: ${errorMessage(error)}`
      logMemoryIssue(`${operation} failed in fallback too: ${errorMessage(error)}`)
    }
  }

  const ports: SharedMemoryPorts = {
    butler: {
      async listExistingMemories(input) {
        const targets: MemoryAdapter[] = []
        if (primary !== undefined && !breakerOpen()) targets.push(primary)
        if (fallback !== undefined) targets.push(fallback)
        for (const target of targets) {
          const method = target.ports.butler.listExistingMemories
          if (!method) continue
          try {
            return await withTimeout(
              method.call(target.ports.butler, input),
              readTimeoutMs,
              "listExistingMemories",
            )
          } catch (error) {
            if (target === primary) noteFailure("listExistingMemories", error)
            else lastError = `listExistingMemories:fallback: ${errorMessage(error)}`
          }
        }
        return []
      },

      async recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void> {
        await writeWithFallback(
          "recordSessionSummary",
          (target) => target.butler.recordSessionSummary(event),
          (target) => target.butler.recordSessionSummary(event),
        )
      },

      async rememberUserMemory(input): Promise<void> {
        await writeWithFallback(
          "rememberUserMemory",
          (target) => target.butler.rememberUserMemory?.(input) ?? Promise.resolve(),
          (target) => target.butler.rememberUserMemory?.(input) ?? Promise.resolve(),
        )
      },

      async recallUserMemory(
        query: string,
        limit?: number,
        userId?: string,
        projectId?: string,
      ): Promise<readonly RecalledUserMemory[]> {
        if (primary !== undefined && !breakerOpen()) {
          const failuresBefore = consecutiveFailures
          try {
            const hits = await withTimeout(
              projectId === undefined
                ? primary.ports.butler.recallUserMemory(query, limit, userId)
                : primary.ports.butler.recallUserMemory(query, limit, userId, projectId),
              readTimeoutMs,
              "recallUserMemory",
            )
            const failed = consecutiveFailures > failuresBefore
            if (!failed) noteSuccess()
            if (hits.length > 0) return hits
            trace(failed ? "memory.primary.swallowed" : "memory.primary.empty", { query })
          } catch (error) {
            noteFailure("recallUserMemory", error)
          }
        } else if (primary !== undefined) {
          trace("memory.primary.skipped", { operation: "recallUserMemory", reason: "breaker" })
        }

        if (fallback === undefined) return []
        try {
          const hits = await withTimeout(
            projectId === undefined
              ? fallback.ports.butler.recallUserMemory(query, limit, userId)
              : fallback.ports.butler.recallUserMemory(query, limit, userId, projectId),
            readTimeoutMs,
            "recallUserMemory:fallback",
          )
          if (hits.length > 0) trace("memory.fallback.recall", { count: hits.length })
          return hits
        } catch (error) {
          lastError = `recallUserMemory:fallback: ${errorMessage(error)}`
          logMemoryIssue(`recall failed in fallback too: ${errorMessage(error)}`)
          return []
        }
      },
    },

    task: {
      async recordTaskOutcome(event: TaskMemoryEvent): Promise<void> {
        await writeWithFallback(
          "recordTaskOutcome",
          (target) => target.task.recordTaskOutcome(event),
          (target) => target.task.recordTaskOutcome(event),
        )
      },
    },
  }

  return {
    ports,
    state: () => ({
      chain,
      breakerOpen: breakerOpenedAt !== null,
      consecutiveFailures,
      ...(lastError === undefined ? {} : { lastError }),
    }),
  }
}

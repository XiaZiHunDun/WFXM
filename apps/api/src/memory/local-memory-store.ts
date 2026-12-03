/**
 * WFXM 自带的本地记忆存储（不依赖 agent-rag）。
 *
 * agent-rag 是可选共享服务；没有它时，WFXM 仍需要一个可用的默认记忆存储。
 * 这里用单文件 JSON 实现 `SharedMemoryPorts`：写入追加、读取按关键词打分，
 * 所有错误只记录日志，绝不打断对话。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type {
  ButlerSessionSummaryEvent,
  RecalledUserMemory,
} from "@butler/ports/core/butler-memory.js"
import type { TaskMemoryEvent } from "@butler/ports/core/task-memory.js"
import type { SharedMemoryPorts } from "../butler/memory-http.js"

const DEFAULT_MAX_RECORDS = 2_000
const DEFAULT_RECALL_LIMIT = 6
const MAX_TEXT_CHARS = 4_000

interface LocalMemoryRecord {
  readonly ownerId: string
  readonly scope: "user" | "project"
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly client: string
  readonly occurredAt: string
}

interface LocalMemoryFile {
  version: 1
  records: LocalMemoryRecord[]
}

export interface LocalMemoryOptions {
  readonly path: string
  readonly ownerId: string
  readonly clientName?: string
  readonly maxRecords?: number
  readonly now?: () => number
}

function logMemoryIssue(message: string): void {
  // eslint-disable-next-line no-console -- 降级路径需要被运维看到
  console.error(`[butler-memory] ${message}`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function truncate(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= MAX_TEXT_CHARS ? trimmed : `${trimmed.slice(0, MAX_TEXT_CHARS - 1)}…`
}

function titleOf(text: string, fallback: string): string {
  const first = text.split("\n", 1)[0]?.trim() ?? ""
  if (first.length === 0) return fallback
  return first.length > 40 ? `${first.slice(0, 39)}…` : first
}

function tokensOf(query: string): readonly string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
}

function scoreRecord(record: LocalMemoryRecord, query: string, tokens: readonly string[]): number {
  const haystack = `${record.title}\n${record.text}`.toLowerCase()
  let score = tokens.reduce((total, token) => (haystack.includes(token) ? total + 1 : total), 0)
  // 中文没有空格时按整句子串再给一次分，避免 token 切分失效。
  if (
    tokens.length <= 1 &&
    query.trim().length > 0 &&
    haystack.includes(query.trim().toLowerCase())
  ) {
    score += 1
  }
  return score
}

/** 默认本地记忆文件：显式 `_PATH` 优先，否则放 `~/.butler/memory/memory.json`。 */
export function resolveLocalMemoryPath(env: NodeJS.ProcessEnv, homeDir: string): string {
  const explicit = (env["BUTLER_V5_MEMORY_PATH"] ?? "").trim()
  if (explicit.length > 0) return explicit
  return join(homeDir, ".butler", "memory", "memory.json")
}

export function createLocalMemoryPorts(options: LocalMemoryOptions): SharedMemoryPorts {
  const clientName = options.clientName ?? "wfxm-local"
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS
  const now = options.now ?? Date.now
  let cache: LocalMemoryFile | null = null
  let writeChain: Promise<void> = Promise.resolve()

  async function load(): Promise<LocalMemoryFile> {
    if (cache !== null) return cache
    try {
      const parsed = JSON.parse(await readFile(options.path, "utf8")) as Partial<LocalMemoryFile>
      cache =
        Array.isArray(parsed.records) && parsed.records.length > 0
          ? { version: 1, records: parsed.records }
          : { version: 1, records: [] }
    } catch {
      cache = { version: 1, records: [] }
    }
    return cache
  }

  async function persist(data: LocalMemoryFile): Promise<void> {
    if (data.records.length > maxRecords) {
      data.records = data.records.slice(-maxRecords)
    }
    await mkdir(dirname(options.path), { recursive: true, mode: 0o700 })
    const temp = `${options.path}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 })
    await rename(temp, options.path)
  }

  function append(record: LocalMemoryRecord): Promise<void> {
    const next = writeChain
      .then(async () => {
        const data = await load()
        const duplicate = data.records.some(
          (existing) =>
            existing.ownerId === record.ownerId &&
            existing.title === record.title &&
            existing.text === record.text,
        )
        if (duplicate) return
        data.records.push(record)
        await persist(data)
      })
      .catch((error: unknown) => {
        logMemoryIssue(`local write failed: ${errorMessage(error)}`)
      })
    writeChain = next
    return next
  }

  function add(input: {
    readonly scope: "user" | "project"
    readonly kind: string
    readonly title: string
    readonly text: string
  }): Promise<void> {
    const text = truncate(input.text)
    if (text.length === 0) return Promise.resolve()
    return append({
      ownerId: options.ownerId,
      scope: input.scope,
      kind: input.kind,
      title: truncate(input.title) || titleOf(text, "长期记忆"),
      text,
      client: clientName,
      occurredAt: new Date(now()).toISOString(),
    })
  }

  return {
    butler: {
      async recordSessionSummary(event: ButlerSessionSummaryEvent): Promise<void> {
        await add({ scope: "user", kind: "session", title: "会话摘要", text: event.summary })
        for (const fact of event.facts ?? []) {
          await add({
            scope: "user",
            kind: fact.kind ?? "note",
            title: fact.title,
            text: `${fact.title}\n${fact.text}`,
          })
        }
      },

      async rememberUserMemory(input): Promise<void> {
        await add({
          scope: "user",
          kind: input.fact.kind ?? "note",
          title: input.fact.title,
          text: `${input.fact.title}\n${input.fact.text}`,
        })
      },

      async recallUserMemory(
        query: string,
        limit?: number,
      ): Promise<readonly RecalledUserMemory[]> {
        const trimmed = query.trim()
        if (trimmed.length === 0) return []
        try {
          const data = await load()
          const tokens = tokensOf(trimmed)
          return data.records
            .filter((record) => record.ownerId === options.ownerId)
            .map((record) => ({ record, score: scoreRecord(record, trimmed, tokens) }))
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit ?? DEFAULT_RECALL_LIMIT)
            .map((entry) => ({ title: entry.record.title, text: entry.record.text }))
        } catch (error) {
          logMemoryIssue(`local recall failed: ${errorMessage(error)}`)
          return []
        }
      },
    },

    task: {
      async recordTaskOutcome(event: TaskMemoryEvent): Promise<void> {
        const lines = [`任务：${event.goal}`, `结果：${event.status}`, event.summary]
        if (event.changedFiles !== undefined && event.changedFiles.length > 0) {
          lines.push(`变更文件：${event.changedFiles.join(", ")}`)
        }
        await add({
          scope: "project",
          kind: "task",
          title: event.goal,
          text: lines.join("\n"),
        })
      },
    },
  }
}

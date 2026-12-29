/**
 * Phase 19-E：管家检索与只读工具执行。
 *
 * 从 `butler-runtime.ts` 抽出的读侧实现：会话检索、长期记忆召回（含改写与缓存）、
 * 只读工具分发、项目概况。运行时只保留编排与写路径，读侧的预算、项目隔离、
 * 降级全部集中在这里。
 */
import type { ButlerMemoryPort, RecalledUserMemory } from "@butler/ports/core/butler-memory.js"
import type {
  ButlerMessage,
  ButlerSessionRecord,
  ButlerSessionSearchHit,
  ButlerSessionStore,
} from "@butler/ports/core/butler-session.js"
import type { ButlerTaskPort, ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { ButlerModelReply } from "./model-port.js"
import { planRetrievalBudget } from "@butler/domain"
import { recordMemoryRecallSample } from "../observability/recall-telemetry.js"
import { isReadOnlyButlerTool, runReadOnlyButlerTool } from "./read-only-tools.js"

const MAX_SESSION_SEARCH_LIMIT = 10
const DEFAULT_RECALL_CACHE_TTL_MS = 300_000
const MAX_RECALL_CACHE_ENTRIES = 100
/** 指代不明的追问单独检索不到东西，需要先改写。 */
const REWRITE_HINT = /这个|那个|它|刚才|上面|之前|那次|该|此/

export function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`
}

export function roleLabel(role: ButlerMessage["role"]): string {
  switch (role) {
    case "user":
      return "用户"
    case "assistant":
      return "助手"
    case "tool":
      return "工具"
    default:
      return "系统"
  }
}

export interface ButlerRetrievalOptions {
  readonly store: ButlerSessionStore
  readonly memory?: ButlerMemoryPort
  readonly tasks?: ButlerTaskPort
  readonly recallLimit?: number
  readonly recallCacheTtlMs?: number
  readonly resolveWorkspaceRoot?: (projectId: string | undefined) => string | undefined
  readonly knowledgeRecall?: {
    readonly document?: (query: string, limit: number) => Promise<readonly string[]>
    readonly projectKnowledge?: (query: string, limit: number) => Promise<readonly string[]>
  }
  readonly clock: () => string
  readonly logger: { warn(message: string, extra?: unknown): void }
  readonly complete: (request: {
    readonly messages: readonly ButlerMessage[]
    readonly context?: { readonly conversationId: string }
  }) => Promise<ButlerModelReply>
}

export class ButlerRetrieval {
  private readonly cache = new Map<string, { block: string; expiresAt: string }>()

  constructor(private readonly options: ButlerRetrievalOptions) {}

  /** 记忆投影变化或会话删除后，召回缓存整体失效。 */
  clearCache(): void {
    this.cache.clear()
  }

  /** E4：召回块；缓存键带项目，避免不同项目互相污染。 */
  async recallBlock(
    session: ButlerSessionRecord,
    query: string,
    traces: string[],
    projectId: string | undefined,
  ): Promise<string> {
    if (!this.options.memory?.recallUserMemory) return ""
    const plan = planRetrievalBudget({ query })
    const limit = Math.min(this.options.recallLimit ?? plan.durable.limit, plan.durable.limit)
    const cacheKey = `${session.userId}|${projectId ?? ""}|${limit}|${query.trim()}`
    const cached = this.readCache(cacheKey)
    if (cached !== undefined) {
      traces.push("memory:recall:cache")
      return cached
    }

    let hits = await this.safeRecall(query, limit, traces, session.userId, projectId)
    if (hits.length === 0 && this.shouldRewrite(query, session)) {
      const rewritten = await this.rewriteQuery(session, query, traces)
      if (rewritten !== null) {
        traces.push("memory:rewrite")
        hits = await this.safeRecall(rewritten, limit, traces, session.userId, projectId)
        if (hits.length === 0) {
          // 改写仍空时退回最近有效记忆，避免整轮丢掉画像。
          hits = await this.safeRecall("", limit, traces, session.userId, projectId)
          if (hits.length > 0) traces.push("memory:recall:fallback")
        }
      }
    }

    const block =
      hits.length === 0
        ? ""
        : `\n\n已知长期记忆（用户与项目，仅供参考）：\n${hits
            .map((hit) => {
              const id = hit.id ? `[${hit.id.slice(0, 8)}] ` : ""
              return `- ${id}${hit.title}：${hit.text}`
            })
            .join("\n")}`
    this.writeCache(cacheKey, block)
    return block
  }

  /**
   * P14-B：只读历史检索。按 owner + 项目隔离，片段总量受预算限制；
   * 检索失败只降级为“不可用”，不影响本轮回复。
   */
  async sessionSearch(args: {
    readonly input: Readonly<Record<string, unknown>>
    readonly userId: string
    readonly conversationId: string
    readonly projectId: string | undefined
  }): Promise<string> {
    const query = typeof args.input["query"] === "string" ? args.input["query"].trim() : ""
    if (query.length === 0) return "请提供检索关键词。"
    const rawLimit = args.input["limit"]
    const plan = planRetrievalBudget({ query })
    const planDefault = plan.sessionSearch.limit
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.floor(rawLimit), 1), MAX_SESSION_SEARCH_LIMIT)
        : Math.min(planDefault, MAX_SESSION_SEARCH_LIMIT)

    let hits: readonly ButlerSessionSearchHit[]
    try {
      hits = await this.options.store.search({
        userId: args.userId,
        query,
        limit,
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
      })
    } catch (error) {
      this.options.logger.warn(`[butler] ${args.conversationId} session search failed`, error)
      return "会话历史检索暂时不可用，先按当前上下文处理。"
    }
    recordMemoryRecallSample({
      channel: "session_search",
      hadQuery: query.length > 0,
      hitCount: hits.length,
    })
    if (hits.length === 0) return "没有找到相关的历史会话。"

    const lines: string[] = ["历史会话检索结果（只读，仅供参考）："]
    let budget = plan.sessionSearch.maxChars
    for (const hit of hits) {
      if (budget <= 0) break
      const snippet = hit.snippet.slice(0, budget)
      if (snippet.length === 0) continue
      const project = hit.projectId === null ? "" : ` / ${hit.projectId}`
      const line = `- [${hit.conversationId.slice(0, 8)}${project} ${hit.updatedAt.slice(
        0,
        10,
      )}] ${snippet}`
      lines.push(line)
      budget -= line.length
    }
    return lines.join("\n")
  }

  /** D4：只读工具的统一入口，依赖按配置裁剪。 */
  async readOnly(
    name: string,
    args: Readonly<Record<string, unknown>>,
    input: { readonly userId: string; readonly conversationId: string },
    projectId: string | undefined,
  ): Promise<string> {
    if (!isReadOnlyButlerTool(name)) return `[error] 未实现工具：${name}`
    const workspaceRoot = this.options.resolveWorkspaceRoot?.(projectId)
    const tasks = this.options.tasks
    const knowledge = this.options.knowledgeRecall
    const memory = this.options.memory?.recallUserMemory
    return runReadOnlyButlerTool(name, args, {
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      userId: input.userId,
      ...(projectId === undefined ? {} : { projectId }),
      now: () => this.options.clock(),
      ...(memory === undefined
        ? {}
        : {
            recallMemory: (query: string, limit: number, userId: string) =>
              memory(query, limit, userId, projectId),
          }),
      recallHistory: (query: string, limit: number) =>
        this.sessionSearch({
          input: { query, limit },
          userId: input.userId,
          conversationId: input.conversationId,
          projectId,
        }),
      ...(knowledge?.document === undefined ? {} : { recallDocument: knowledge.document }),
      ...(knowledge?.projectKnowledge === undefined
        ? {}
        : { recallProjectKnowledge: knowledge.projectKnowledge }),
      ...(tasks === undefined
        ? {}
        : { summarizeToday: () => this.projectStatus(tasks, projectId) }),
    })
  }

  /** 项目概况：任务计数、待审批、最近失败；`project_status` 与 `summarize_today` 共用。 */
  async projectStatus(tasks: ButlerTaskPort, projectId: string | undefined): Promise<string> {
    let items: readonly ButlerTaskRef[]
    try {
      items = await tasks.list(projectId)
    } catch (error) {
      this.options.logger.warn("[butler] project status lookup failed", error)
      return "任务层查询失败，稍后再试。"
    }
    const counts = { running: 0, paused: 0, failed: 0, other: 0 }
    for (const item of items) {
      if (item.status === "running") counts.running += 1
      else if (item.status === "paused") counts.paused += 1
      else if (item.status === "failed") counts.failed += 1
      else counts.other += 1
    }
    const lines = [
      `项目：${projectId ?? "未绑定"}`,
      `任务：共 ${items.length} 个（执行中 ${counts.running} / 待审批 ${counts.paused} / 失败 ${counts.failed} / 其他 ${counts.other}）`,
    ]
    const paused = items.filter((item) => item.status === "paused")
    if (paused.length > 0) lines.push(`待审批：${paused.map((item) => item.taskId).join("、")}`)
    for (const item of items.filter((item) => item.status === "failed").slice(-2)) {
      lines.push(`最近失败：${item.taskId}${item.error ? `：${clip(item.error, 120)}` : ""}`)
    }
    return lines.join("\n")
  }

  private async safeRecall(
    query: string,
    limit: number,
    traces: string[],
    userId: string,
    projectId?: string,
  ): Promise<readonly RecalledUserMemory[]> {
    const recall = this.options.memory?.recallUserMemory
    if (!recall) return []
    try {
      const hits = await recall(query, limit, userId, projectId)
      traces.push(`memory:recall:${hits.length}`)
      return hits
    } catch (error) {
      traces.push("memory:recall:error")
      this.options.logger.warn("[butler] memory recall failed", error)
      return []
    }
  }

  private readCache(key: string): string | undefined {
    const ttl = this.options.recallCacheTtlMs ?? DEFAULT_RECALL_CACHE_TTL_MS
    if (ttl <= 0) return undefined
    const entry = this.cache.get(key)
    if (!entry) return undefined
    if (Date.parse(entry.expiresAt) <= Date.parse(this.options.clock())) {
      this.cache.delete(key)
      return undefined
    }
    return entry.block
  }

  private writeCache(key: string, block: string): void {
    const ttl = this.options.recallCacheTtlMs ?? DEFAULT_RECALL_CACHE_TTL_MS
    if (ttl <= 0) return
    if (this.cache.size >= MAX_RECALL_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next()
      if (!oldest.done) this.cache.delete(oldest.value)
    }
    this.cache.set(key, {
      block,
      expiresAt: new Date(Date.parse(this.options.clock()) + ttl).toISOString(),
    })
  }

  /** 指代型追问无法单独检索，需要结合最近对话改写。 */
  private shouldRewrite(query: string, session: ButlerSessionRecord): boolean {
    const trimmed = query.trim()
    if (trimmed.length === 0) return false
    if (session.messages.length === 0) return false
    return trimmed.length <= 8 || REWRITE_HINT.test(trimmed)
  }

  private async rewriteQuery(
    session: ButlerSessionRecord,
    query: string,
    traces: string[],
  ): Promise<string | null> {
    const history = session.messages
      .filter((message) => message.role !== "system")
      .slice(-6)
      .map((message) => `${roleLabel(message.role)}：${clip(message.content, 160)}`)
      .join("\n")
    try {
      const completion = await this.options.complete({
        messages: [
          {
            role: "system",
            content:
              "把当前问题改写成一个不依赖上下文、可直接检索的短句。只输出改写后的查询，不要解释，不要引号。",
          },
          { role: "user", content: `最近对话：\n${history}\n\n当前问题：${query}` },
        ],
        context: { conversationId: session.conversationId },
      })
      const rewritten = completion.content
        .trim()
        .replace(/^["'「『]|["'」』]$/g, "")
        .slice(0, 120)
      return rewritten.length > 0 ? rewritten : null
    } catch (error) {
      traces.push("memory:rewrite:error")
      this.options.logger.warn("[butler] query rewrite failed", error)
      return null
    }
  }
}

/**
 * P20 P0：记忆写入工具（`remember`）。
 *
 * 覆盖「记住项目规范：…」这类非命令式输入：模型判断值得长期保留时调用，
 * 与 `记住：…` 规则共用 `stageMemory`——写候选 + 回执编号，`/确认记忆` 后生效。
 */
import type { LLMTool } from "@butler/adapters"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"

export const REMEMBER_TOOL_NAMES = ["remember"] as const
export const MEMORY_REVIEW_TOOL_NAMES = ["reject_memory", "confirm_memory"] as const

export type StageMemoryResult =
  | { readonly id: string; readonly supersedesId?: string | null }
  | { readonly duplicate: string }
  | { readonly error: string }
  | null
export type ReviewMemoryResult =
  | {
      readonly ok: true
      readonly id: string
      readonly content?: string
      readonly supersededId?: string | null
    }
  | { readonly ok: false; readonly reason: string }
  | null

export const REMEMBER_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "remember",
    description:
      "把用户明确要求长期记住的信息写入候选记忆（项目规范、约定、偏好、承诺）。只在用户表达「记住/以后都/按这个来」这类长期意图时调用；一次性任务细节不要写。写入后要告诉用户候选编号，并说明回复「/确认记忆」才会生效。当用户说「刚才那条不对/改成/说错了」纠错旧记忆时，必须传 corrects=true，并尽量从上下文或已知长期记忆的 [短编号] 传入 supersedesId。",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "要长期记住的内容，保留用户原意，控制在 500 字以内；纠错时写纠正后的完整事实。",
        },
        corrects: {
          type: "boolean",
          description: "用户是在纠正一条已有的记忆时设为 true。",
        },
        supersedesId: {
          type: "string",
          description:
            "可选：要取代的旧记忆短编号或完整 id（来自已知长期记忆 [id] 或上一轮确认回执）。",
        },
      },
      required: ["text"],
    },
  },
]

export const MEMORY_REVIEW_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "reject_memory",
    description:
      "丢弃/删除一条尚未确认的候选记忆。当用户针对上一轮提出的候选记忆说「不用了/算了/删掉/不要了」时调用；必须从上一条候选回执中传入 id（短编号或完整 id），不要猜测，也不要用它删除提醒、任务或其他对象。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "候选记忆的短编号或完整 id（来自上一轮回执）。" },
      },
      required: ["id"],
    },
  },
  {
    name: "confirm_memory",
    description:
      "确认一条待审候选记忆使其生效。当用户针对上一轮提出的候选记忆说「确认/可以/就这样」时调用；必须从上一条候选回执中传入 id（短编号或完整 id），不要猜测，也不要用它确认任务、审批或其他操作。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "候选记忆的短编号或完整 id（来自上一轮回执）。" },
      },
      required: ["id"],
    },
  },
]

export interface RememberToolContext {
  readonly userId: string
  readonly projectId?: string
  readonly stageMemory?: (input: {
    readonly userId: string
    readonly text: string
    readonly projectId?: string
    readonly corrects?: boolean
    readonly supersedesId?: string
  }) => Promise<StageMemoryResult>
}

export interface MemoryReviewToolContext {
  readonly userId: string
  readonly projectId?: string
  readonly reviewMemory?: (input: {
    readonly userId: string
    readonly id: string
    readonly projectId?: string
    readonly action: "confirm" | "reject"
  }) => Promise<ReviewMemoryResult>
}

export function makeRememberTool(ctx: RememberToolContext): ToolDefinition {
  return {
    name: makeToolName("remember"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      const stage = ctx.stageMemory
      if (stage === undefined) {
        return { ok: false, reason: "当前没有接入记忆候选队列，这条信息还没有保存。" }
      }
      const text = typeof args["text"] === "string" ? args["text"].trim() : ""
      if (text.length === 0) return { ok: false, reason: "请给出要记住的内容。" }
      if (text.length > 500) return { ok: false, reason: "要记住的内容过长，请控制在 500 字以内。" }
      try {
        const corrects = args["corrects"] === true
        const supersedesId =
          typeof args["supersedesId"] === "string" ? args["supersedesId"].trim() : ""
        const staged = await stage({
          userId: ctx.userId,
          text,
          ...(ctx.projectId === undefined ? {} : { projectId: ctx.projectId }),
          ...(corrects ? { corrects: true } : {}),
          ...(supersedesId.length > 0 ? { supersedesId } : {}),
        })
        if (staged === null) return { ok: false, reason: "这条记忆暂时没有保存成功，请稍后再试。" }
        if ("error" in staged) return { ok: false, reason: staged.error }
        if ("duplicate" in staged) {
          return {
            ok: true,
            output: `这条记忆与已有记忆相似：${staged.duplicate}。如确需保存，请先确认原记忆是否要更正。`,
          }
        }
        const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text
        const supersedeNote = staged.supersedesId
          ? `（确认后将取代旧记忆 ${staged.supersedesId.slice(0, 8)}）`
          : ""
        return {
          ok: true,
          output: `已记录候选记忆（${staged.id.slice(0, 8)}）：${preview}${supersedeNote}\n回复「/确认记忆」后生效。`,
          meta: { memoryId: staged.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeMemoryReviewTool(
  ctx: MemoryReviewToolContext,
  action: "confirm" | "reject",
): ToolDefinition {
  const name = action === "confirm" ? "confirm_memory" : "reject_memory"
  return {
    name: makeToolName(name),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      const review = ctx.reviewMemory
      if (review === undefined) {
        return { ok: false, reason: "当前没有接入记忆候选队列。" }
      }
      const id = typeof args["id"] === "string" ? args["id"].trim() : ""
      if (id.length === 0) {
        return { ok: false, reason: "请提供候选记忆的短编号或完整 id。" }
      }
      try {
        const result = await review({
          userId: ctx.userId,
          id,
          ...(ctx.projectId === undefined ? {} : { projectId: ctx.projectId }),
          action,
        })
        if (result === null) {
          return { ok: false, reason: "这条记忆暂时没有处理成功，请稍后再试。" }
        }
        if (!result.ok) return { ok: false, reason: result.reason }
        const shortId = result.id.slice(0, 8)
        if (action === "reject") {
          return {
            ok: true,
            output: `已丢弃候选记忆（${shortId}），它不会生效。`,
            meta: { memoryId: result.id },
          }
        }
        return {
          ok: true,
          output:
            `已确认记忆（${shortId}），现在开始生效。` +
            (result.supersededId ? `（已取代旧记忆 ${result.supersededId.slice(0, 8)}）` : ""),
          meta: { memoryId: result.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

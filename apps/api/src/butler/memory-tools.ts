/**
 * P20 P0：记忆写入工具（`remember`）。
 *
 * 覆盖「记住项目规范：…」这类非命令式输入：模型判断值得长期保留时调用，
 * 与 `记住：…` 规则共用 `stageMemory`——写候选 + 回执编号，`/确认记忆` 后生效。
 */
import type { LLMTool } from "@butler/adapters"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"

export const REMEMBER_TOOL_NAMES = ["remember"] as const

export type StageMemoryResult = { readonly id: string } | { readonly duplicate: string } | null

export const REMEMBER_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "remember",
    description:
      "把用户明确要求长期记住的信息写入候选记忆（项目规范、约定、偏好、承诺）。只在用户表达「记住/以后都/按这个来」这类长期意图时调用；一次性任务细节不要写。写入后要告诉用户候选编号，并说明回复「/确认记忆」才会生效。",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "要长期记住的内容，保留用户原意，控制在 500 字以内。",
        },
      },
      required: ["text"],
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
  }) => Promise<StageMemoryResult>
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
        const staged = await stage({
          userId: ctx.userId,
          text,
          ...(ctx.projectId === undefined ? {} : { projectId: ctx.projectId }),
        })
        if (staged === null) return { ok: false, reason: "这条记忆暂时没有保存成功，请稍后再试。" }
        if ("duplicate" in staged) {
          return {
            ok: true,
            output: `这条记忆与已有记忆相似：${staged.duplicate}。如确需保存，请先确认原记忆是否要更正。`,
          }
        }
        const preview = text.length > 120 ? `${text.slice(0, 120)}…` : text
        return {
          ok: true,
          output: `已记录候选记忆（${staged.id.slice(0, 8)}）：${preview}\n回复「/确认记忆」后生效。`,
          meta: { memoryId: staged.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

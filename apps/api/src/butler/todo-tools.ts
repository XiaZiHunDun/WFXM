/**
 * 个人待办工具（P20 P0）：纯本地状态，没有外部副作用。
 *
 * 五个工具：`todo_create` / `todo_list` / `todo_update` / `todo_complete` /
 * `todo_delete`。支持按 id 或关键词定位；多条命中时返回候选让模型反问，
 * 不替用户猜。清单（`listName`）就是「搬家」这类个人项目分组。
 */
import type { LLMTool } from "@butler/adapters"
import type { TodoPriority, TodoRecord, TodoStore } from "@butler/persistence"
import { makeToolName, type RunResult, type ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { formatReminderTime, parseShanghaiDateTime } from "./reminder-time.js"

export const TODO_TOOL_NAMES = [
  "todo_create",
  "todo_list",
  "todo_update",
  "todo_complete",
  "todo_delete",
] as const

export const TODO_LLM_TOOLS: readonly LLMTool[] = [
  {
    name: "todo_create",
    description:
      "把一件事或多件事加入个人待办。用户说「记一下」「加入待办」「列入清单」时使用；一次可以传多条标题。dueAt 仅在原文或用户明确给出时间时填写，格式 YYYY-MM-DD HH:mm（Asia/Shanghai）；原文只有日期或“周五前”等说法时按原文表述，不要自行编造具体时刻，不同截止时间的事项请分别创建，记录里日期待确认的跟进事项也逐项创建。这不是提醒：需要到点推送时再调用 create_reminder。",
    parameters: {
      type: "object",
      properties: {
        titles: {
          type: "array",
          items: { type: "string" },
          description: "待办标题，可一次传多条，每条不超过 200 字。",
        },
        listName: { type: "string", description: "清单/项目分组名，如「搬家」「工作」，可选。" },
        priority: { type: "string", enum: ["low", "normal", "high"], description: "优先级。" },
        dueAt: {
          type: "string",
          description: "可选截止时间，格式 YYYY-MM-DD HH:mm（Asia/Shanghai）。",
        },
        notes: { type: "string", description: "可选备注。" },
      },
      required: ["titles"],
    },
  },
  {
    name: "todo_list",
    description:
      "列出个人待办（默认只列未完成），按优先级与截止时间排序。用户问「我今天有哪些待办」「超过 30 天没做的是什么」时使用；staleDays 用于筛出长期未完成的条目。",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["open", "done", "all"],
          description: "open（默认）/ done / all。",
        },
        listName: { type: "string", description: "只看某个清单，可选。" },
        staleDays: { type: "number", description: "只看创建超过 N 天仍未完成的条目。" },
      },
    },
  },
  {
    name: "todo_update",
    description:
      "修改一条待办：标题、备注、清单、优先级或截止时间。id 与 query 二选一；query 命中多条时工具会返回候选，此时先反问用户要改哪条。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "待办 id（已知时优先）。" },
        query: { type: "string", description: "待办标题关键词。" },
        title: { type: "string", description: "新标题。" },
        notes: { type: "string", description: "新备注。" },
        listName: { type: "string", description: "移动到某个清单。" },
        priority: { type: "string", enum: ["low", "normal", "high"], description: "新优先级。" },
        dueAt: {
          type: "string",
          description: "新截止时间（YYYY-MM-DD HH:mm）；传空字符串表示清除截止时间。",
        },
      },
    },
  },
  {
    name: "todo_complete",
    description: "把一条待办标记完成。id 与 query 二选一；query 命中多条时返回候选，先反问用户。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "待办 id。" },
        query: { type: "string", description: "待办标题关键词。" },
      },
    },
  },
  {
    name: "todo_delete",
    description:
      "删除一条待办。属于本地写操作但不可恢复：用户明确说「删掉」时才调用；只是完成时用 todo_complete。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "待办 id。" },
        query: { type: "string", description: "待办标题关键词。" },
      },
    },
  },
]

export interface TodoToolContext {
  readonly wechatUserId?: string
  readonly conversationId: string
  readonly todoStore?: TodoStore
  /** 测试注入固定时钟。 */
  readonly nowMs?: () => number
}

const PRIORITY_ORDER: Readonly<Record<TodoPriority, number>> = { high: 0, normal: 1, low: 2 }
const PRIORITY_LABEL: Readonly<Record<TodoPriority, string>> = {
  high: "高",
  normal: "中",
  low: "低",
}
const MAX_TITLE_CHARS = 200
const MAX_TITLES_PER_CALL = 20
const DAY_MS = 24 * 60 * 60 * 1000

function subjectOf(ctx: TodoToolContext): string {
  return ctx.wechatUserId?.trim() || "owner"
}

function now(ctx: TodoToolContext): number {
  return ctx.nowMs?.() ?? Date.now()
}

function requireStore(ctx: TodoToolContext): TodoStore | null {
  return ctx.todoStore ?? null
}

function priorityOf(raw: unknown): TodoPriority | null | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  if (raw === "low" || raw === "normal" || raw === "high") return raw
  return null
}

function titleList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const titles: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const title = item.trim()
    if (title.length > 0) titles.push(title)
  }
  return titles
}

/** 单条待办的人类可读描述。 */
export function formatTodoLine(todo: TodoRecord): string {
  const parts = [todo.title]
  if (todo.priority !== "normal") parts.push(`优先级${PRIORITY_LABEL[todo.priority]}`)
  if (todo.dueAtMs !== null) parts.push(`截止 ${formatReminderTime(todo.dueAtMs)}`)
  if (todo.listName.length > 0) parts.push(`清单 ${todo.listName}`)
  if (todo.notes.length > 0) parts.push(`备注 ${todo.notes}`)
  if (todo.status === "done") parts.push("已完成")
  return parts.join("｜")
}

function byUrgency(left: TodoRecord, right: TodoRecord): number {
  const priority = PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority]
  if (priority !== 0) return priority
  const leftDue = left.dueAtMs ?? Number.POSITIVE_INFINITY
  const rightDue = right.dueAtMs ?? Number.POSITIVE_INFINITY
  if (leftDue !== rightDue) return leftDue - rightDue
  return left.createdAtMs - right.createdAtMs
}

function numbered(rows: readonly TodoRecord[]): string {
  return rows.map((todo, index) => `${index + 1}. ${formatTodoLine(todo)}`).join("\n")
}

type TargetResult =
  | { readonly kind: "found"; readonly todo: TodoRecord }
  | { readonly kind: "candidates"; readonly rows: readonly TodoRecord[] }
  | { readonly kind: "missing"; readonly reason: string }

/** 按 id 或关键词定位；多条命中不猜，回候选。 */
async function resolveTarget(
  store: TodoStore,
  subject: string,
  args: Readonly<Record<string, unknown>>,
  options: { readonly openOnly: boolean; readonly action: string },
): Promise<TargetResult> {
  const id = typeof args["id"] === "string" ? args["id"].trim() : ""
  if (id.length > 0) {
    const record = await store.get(id)
    if (!record || record.subject !== subject) {
      return { kind: "missing", reason: "未找到这条待办，可能已被删除。" }
    }
    if (options.openOnly && record.status !== "open") {
      return {
        kind: "missing",
        reason: `这条待办已经${record.status === "done" ? "完成" : "取消"}过了。`,
      }
    }
    return { kind: "found", todo: record }
  }

  const query = typeof args["query"] === "string" ? args["query"].trim() : ""
  if (query.length === 0) {
    return { kind: "missing", reason: `请给出要${options.action}的待办 id 或标题关键词。` }
  }
  const rows = await store.listBySubject({
    subject,
    ...(options.openOnly ? { status: "open" as const } : {}),
  })
  const needle = query.toLowerCase()
  const matches = rows.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) ||
      row.notes.toLowerCase().includes(needle) ||
      row.listName.toLowerCase().includes(needle),
  )
  if (matches.length === 0) return { kind: "missing", reason: "未找到匹配的待办。" }
  if (matches.length === 1) {
    const only = matches[0]
    if (!only) return { kind: "missing", reason: "未找到匹配的待办。" }
    return { kind: "found", todo: only }
  }
  return { kind: "candidates", rows: matches.slice(0, 10) }
}

function candidatesOutput(action: string, rows: readonly TodoRecord[]): string {
  const lines = rows.map((todo, index) => `${index + 1}. ${formatTodoLine(todo)}（id=${todo.id}）`)
  return `找到多条匹配的待办，请先确认要${action}哪一条：\n${lines.join("\n")}`
}

export function makeTodoCreateTool(ctx: TodoToolContext): ToolDefinition {
  return {
    name: makeToolName("todo_create"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "待办功能暂不可用，请联系管理员。" }
        const titles = titleList(args["titles"])
        if (titles.length === 0) return { ok: false, reason: "请给出至少一条待办标题。" }
        if (titles.length > MAX_TITLES_PER_CALL) {
          return { ok: false, reason: `一次最多添加 ${MAX_TITLES_PER_CALL} 条待办。` }
        }
        const tooLong = titles.find((title) => title.length > MAX_TITLE_CHARS)
        if (tooLong !== undefined) {
          return { ok: false, reason: `待办标题过长：${tooLong.slice(0, 20)}…` }
        }
        const priority = priorityOf(args["priority"])
        if (priority === null) {
          return { ok: false, reason: "优先级只支持 low、normal 或 high。" }
        }
        const listName = typeof args["listName"] === "string" ? args["listName"].trim() : ""
        const notes = typeof args["notes"] === "string" ? args["notes"].trim() : ""
        let dueAtMs: number | null = null
        const dueAtRaw = typeof args["dueAt"] === "string" ? args["dueAt"].trim() : ""
        if (dueAtRaw.length > 0) {
          const parsed = parseShanghaiDateTime(dueAtRaw)
          if (!parsed.ok) return { ok: false, reason: parsed.reason }
          dueAtMs = parsed.fireAtMs
        }

        const subject = subjectOf(ctx)
        const nowMs = now(ctx)
        const created: TodoRecord[] = []
        for (const title of titles) {
          const record: TodoRecord = {
            id: crypto.randomUUID(),
            subject,
            listName,
            title,
            notes,
            status: "open",
            priority: priority ?? "normal",
            dueAtMs,
            completedAtMs: null,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          }
          created.push(await store.create(record))
        }
        return {
          ok: true,
          output: `已加入待办（${created.length} 条）：\n${numbered(created)}`,
          meta: { todoIds: created.map((todo) => todo.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeTodoListTool(ctx: TodoToolContext): ToolDefinition {
  return {
    name: makeToolName("todo_list"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "待办功能暂不可用，请联系管理员。" }
        const subject = subjectOf(ctx)
        const statusRaw = typeof args["status"] === "string" ? args["status"] : "open"
        if (statusRaw !== "open" && statusRaw !== "done" && statusRaw !== "all") {
          return { ok: false, reason: "status 只支持 open、done 或 all。" }
        }
        const listName = typeof args["listName"] === "string" ? args["listName"].trim() : ""
        const staleDays = typeof args["staleDays"] === "number" ? args["staleDays"] : 0

        let rows: readonly TodoRecord[]
        if (staleDays > 0) {
          rows = await store.listStale({
            subject,
            createdBeforeMs: now(ctx) - staleDays * DAY_MS,
          })
        } else {
          rows = await store.listBySubject({
            subject,
            ...(statusRaw === "all" ? {} : { status: statusRaw }),
            ...(listName.length > 0 ? { listName } : {}),
          })
        }
        if (rows.length === 0) {
          return {
            ok: true,
            output:
              staleDays > 0 ? `没有创建超过 ${staleDays} 天仍未完成的待办。` : "当前没有待办。",
          }
        }
        const sorted = [...rows].sort(byUrgency)
        const header =
          staleDays > 0
            ? `创建超过 ${staleDays} 天仍未完成（${sorted.length} 条）：`
            : `待办（${sorted.length} 条）：`
        return {
          ok: true,
          output: `${header}\n${numbered(sorted)}`,
          meta: { todoIds: sorted.map((todo) => todo.id) },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeTodoUpdateTool(ctx: TodoToolContext): ToolDefinition {
  return {
    name: makeToolName("todo_update"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "待办功能暂不可用，请联系管理员。" }
        const priority = priorityOf(args["priority"])
        if (priority === null) {
          return { ok: false, reason: "优先级只支持 low、normal 或 high。" }
        }
        const dueAtRaw = typeof args["dueAt"] === "string" ? args["dueAt"].trim() : undefined
        let dueAtMs: number | null | undefined
        if (dueAtRaw !== undefined) {
          if (dueAtRaw.length === 0) {
            dueAtMs = null
          } else {
            const parsed = parseShanghaiDateTime(dueAtRaw)
            if (!parsed.ok) return { ok: false, reason: parsed.reason }
            dueAtMs = parsed.fireAtMs
          }
        }
        const title = typeof args["title"] === "string" ? args["title"].trim() : undefined
        if (title !== undefined && (title.length === 0 || title.length > MAX_TITLE_CHARS)) {
          return { ok: false, reason: `标题需要 1–${MAX_TITLE_CHARS} 字。` }
        }
        const patch = {
          ...(title === undefined ? {} : { title }),
          ...(typeof args["notes"] === "string" ? { notes: args["notes"].trim() } : {}),
          ...(typeof args["listName"] === "string" ? { listName: args["listName"].trim() } : {}),
          ...(priority === undefined ? {} : { priority }),
          ...(dueAtMs === undefined ? {} : { dueAtMs }),
        }
        if (Object.keys(patch).length === 0) {
          return { ok: false, reason: "请给出要修改的内容（标题、备注、清单、优先级或截止时间）。" }
        }

        const target = await resolveTarget(store, subjectOf(ctx), args, {
          openOnly: false,
          action: "修改",
        })
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return { ok: true, output: candidatesOutput("修改", target.rows) }
        }
        const updated = await store.update({
          id: target.todo.id,
          subject: target.todo.subject,
          patch,
        })
        if (!updated) return { ok: false, reason: "更新失败，请稍后重试。" }
        return {
          ok: true,
          output: `已更新待办：${formatTodoLine(updated)}`,
          meta: { todoId: updated.id },
        }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeTodoCompleteTool(ctx: TodoToolContext): ToolDefinition {
  return {
    name: makeToolName("todo_complete"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "待办功能暂不可用，请联系管理员。" }
        const target = await resolveTarget(store, subjectOf(ctx), args, {
          openOnly: true,
          action: "完成",
        })
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return { ok: true, output: candidatesOutput("完成", target.rows) }
        }
        const nowMs = now(ctx)
        const updated = await store.update({
          id: target.todo.id,
          subject: target.todo.subject,
          patch: { status: "done", completedAtMs: nowMs },
        })
        if (!updated) return { ok: false, reason: "标记完成失败，请稍后重试。" }
        return { ok: true, output: `已完成：${updated.title}`, meta: { todoId: updated.id } }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeTodoDeleteTool(ctx: TodoToolContext): ToolDefinition {
  return {
    name: makeToolName("todo_delete"),
    risk: "low",
    async run(args: Record<string, unknown>): Promise<RunResult> {
      try {
        const store = requireStore(ctx)
        if (!store) return { ok: false, reason: "待办功能暂不可用，请联系管理员。" }
        const target = await resolveTarget(store, subjectOf(ctx), args, {
          openOnly: false,
          action: "删除",
        })
        if (target.kind === "missing") return { ok: false, reason: target.reason }
        if (target.kind === "candidates") {
          return { ok: true, output: candidatesOutput("删除", target.rows) }
        }
        const removed = await store.remove({
          id: target.todo.id,
          subject: target.todo.subject,
        })
        if (!removed) return { ok: false, reason: "删除失败，请稍后重试。" }
        return { ok: true, output: `已删除待办：${target.todo.title}` }
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}

export function makeTodoTools(ctx: TodoToolContext): readonly ToolDefinition[] {
  return [
    makeTodoCreateTool(ctx),
    makeTodoListTool(ctx),
    makeTodoUpdateTool(ctx),
    makeTodoCompleteTool(ctx),
    makeTodoDeleteTool(ctx),
  ]
}

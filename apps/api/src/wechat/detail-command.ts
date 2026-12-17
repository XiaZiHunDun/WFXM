/**
 * Phase 9 P2 — `/详情 <id>`: 按任务 / run 记录回查完整回复。
 *
 * 通知类消息超预算后会压缩，并在末尾附 `/详情 <id>`。这个命令只读既有记录
 * （任务表、任务层会话、run 表、会话事件流），不新增存储正本，也不在呈现热路径里查询。
 */
import { defaultTaskConversationId } from "@butler/domain/knowledge/task-procedure.js"
import { DrizzlePiTaskSessionStore } from "@butler/persistence"
import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"
import type { Wiring } from "../bootstrap/wiring.js"
import type { ButlerLoopResult } from "./loop-result.js"

const USAGE = "用法：/详情 <任务ID 或 run ID>（完成通知末尾的 /详情 引用可直接复制）"

/** run 主键是 UUID；其他形态的 token 不查库，避免把任意文本当主键。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function done(reply: string, traces: readonly string[]): ButlerLoopResult {
  return {
    reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: [...traces],
  }
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

function payloadContent(payload: unknown): string {
  if (payload === null || typeof payload !== "object") return ""
  const content = (payload as { content?: unknown }).content
  return typeof content === "string" ? content.trim() : ""
}

/**
 * 会话里最后一条完整助手回复。事件流优先（子代理的 `AssistantMessageProduced`
 * 是全文），关系表消息兜底。
 */
async function loadLatestAssistantReply(
  wiring: Wiring,
  conversationId: string,
): Promise<string | null> {
  try {
    const events = await wiring.eventBridge.loadStream(conversationId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const row = events[index]
      if (row?.eventType !== "AssistantMessageProduced") continue
      const text = payloadContent(row.payload)
      if (text.length > 0) return text
    }
  } catch {
    // best-effort：事件流不可用时回退关系表
  }
  try {
    const messages = await wiring.runtimeStore.listMessages(conversationId)
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role !== "assistant") continue
      const text = message.content["text"]
      if (typeof text === "string" && text.trim().length > 0) return text.trim()
    }
  } catch {
    // best-effort
  }
  return null
}

function detailReply(header: string, full: string | null): string {
  if (full === null) return `${header}\n完整回复已不可用（记录可能已被清理）。`
  return `${header}\n\n${full}`
}

async function resolveTaskDetail(args: {
  readonly wiring: Wiring
  readonly subject: string
  readonly token: string
}): Promise<ButlerLoopResult | null> {
  const store = args.wiring.taskStore
  if (!store) return null
  const items = await store.listBySubject({ subject: args.subject, limit: 100 })
  const task = items.find((item) => item.id === args.token || shortId(item.id) === args.token)
  if (!task) return null
  const conversationId = task.conversationId ?? defaultTaskConversationId(task.id)
  const full = await loadLatestAssistantReply(args.wiring, conversationId)
  const header = `【详情 ${shortId(task.id)}】${task.title.slice(0, 60)}`
  return done(detailReply(header, full), ["wechat-detail: task"])
}

function redactWorkspacePath(text: string, cwd: string): string {
  if (cwd.length === 0) return text
  return text.split(cwd).join("项目目录")
}

/** 任务层（/new、start_task）记录在任务会话表，归属按 userId / conversationId 校验。 */
function ownsPiTask(
  record: PiTaskSessionRecord,
  subject: string,
  conversationId: string | undefined,
): boolean {
  const owner = record.snapshot.userId?.trim()
  if (owner !== undefined && owner.length > 0) return owner === subject
  return (
    conversationId !== undefined &&
    record.snapshot.conversationId !== undefined &&
    record.snapshot.conversationId === conversationId
  )
}

function piTaskDetail(record: PiTaskSessionRecord): ButlerLoopResult {
  const title = record.snapshot.summary?.trim().slice(0, 60) ?? ""
  const full = redactWorkspacePath(record.snapshot.lastReply?.trim() ?? "", record.cwd)
  return done(detailReply(`【详情 ${shortId(record.taskId)}】${title}`, full || null), [
    "wechat-detail: task",
  ])
}

async function resolvePiTaskDetail(args: {
  readonly wiring: Wiring
  readonly subject: string
  readonly conversationId?: string
  readonly token: string
}): Promise<ButlerLoopResult | null> {
  if (!args.token.startsWith("task-")) return null
  const store = new DrizzlePiTaskSessionStore(args.wiring.db)
  const exact = await store.load(args.token)
  if (exact !== null) {
    return ownsPiTask(exact, args.subject, args.conversationId) ? piTaskDetail(exact) : null
  }
  if (store.list === undefined) return null
  const items = await store.list()
  const matches = items.filter(
    (item) =>
      shortId(item.taskId) === args.token && ownsPiTask(item, args.subject, args.conversationId),
  )
  const task = matches.find((item) => item.snapshot.parentTaskId === undefined) ?? matches[0]
  return task === undefined ? null : piTaskDetail(task)
}

async function resolveRunDetail(args: {
  readonly wiring: Wiring
  readonly subject: string
  readonly token: string
}): Promise<ButlerLoopResult | null> {
  if (!UUID_PATTERN.test(args.token)) return null
  const run = await args.wiring.runtimeStore.getRun(args.token)
  // 只允许看自己的 run；不暴露他人会话内容。
  if (!run || run.subject.trim() !== args.subject) return null
  const parent =
    run.parentRunId === null ? null : await args.wiring.runtimeStore.getRun(run.parentRunId)
  const conversationId = parent?.conversationId ?? run.conversationId
  const full = await loadLatestAssistantReply(args.wiring, conversationId)
  const header = `【详情 ${shortId(run.id)}】${run.goal.slice(0, 60)}`
  return done(detailReply(header, full), ["wechat-detail: run"])
}

export async function tryWechatDetailCommand(args: {
  readonly wiring: Wiring
  readonly fromUserId: string
  readonly content: string
  readonly conversationId?: string
}): Promise<ButlerLoopResult | null> {
  const trimmed = args.content.trim()
  if (!trimmed.startsWith("/详情")) return null
  const token = trimmed.slice("/详情".length).trim()
  if (token.length === 0) return done(USAGE, ["wechat-detail: usage"])

  const subject = args.fromUserId.trim()
  try {
    const task = await resolveTaskDetail({ wiring: args.wiring, subject, token })
    if (task) return task
    const piTask = await resolvePiTaskDetail({
      wiring: args.wiring,
      subject,
      ...(args.conversationId === undefined ? {} : { conversationId: args.conversationId }),
      token,
    })
    if (piTask) return piTask
    const run = await resolveRunDetail({ wiring: args.wiring, subject, token })
    if (run) return run
  } catch {
    return done("查询详情时出错了，请稍后再试。", ["wechat-detail: error"])
  }
  return done(`没有找到 ${token} 对应的任务或运行记录。\n${USAGE}`, ["wechat-detail: not-found"])
}

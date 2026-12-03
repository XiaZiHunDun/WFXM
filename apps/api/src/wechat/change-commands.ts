/**
 * 真实开发里的两句高频口语：「刚才那个改动咋样了」「撤回刚才的改动」。
 *
 * 这两个意图依赖“最近一次实际代码改动”，交给模型容易跟被拒绝/已取消的
 * 任务混淆（验收 D8/D9）。这里用确定性的 git 只读查询和小范围 restore
 * 处理：总结只读；撤回必须先看到明确确认，且只恢复已跟踪文件，不删除
 * 未跟踪文件。
 */
import { execFileSync } from "node:child_process"
import type { ButlerLoopResult } from "./inbound-butler.js"
import { getWechatActiveProjectId, resolveWechatProjectLabel } from "./active-project.js"
import { parseProjectRoots } from "../butler/projects.js"

const SUMMARY_RE =
  /^(?:刚才|刚刚|上次|上个|这个)?(?:那个|这次|这些)?的?(?:改动|修改|变更)(?:咋样了?|怎么样|如何|情况|进展|在哪)?[？?]?$/u
const REVERT_RE =
  /^(?:算了[，,]?\s*)?(?:撤回|撤销|回滚)(?:刚才|刚刚|上次|上个|这些|全部)?的?(?:改动|修改|变更)$/u
const CONFIRM_REVERT = new Set(["确认撤回", "确认撤销", "确认回滚"])

type PendingRevert = {
  readonly root: string
  readonly files: readonly string[]
}

/** 进程内待确认撤回；重启丢失可接受（撤回本身随时可重新发起）。 */
const pendingReverts = new Map<string, PendingRevert>()

function reply(text: string, trace: string | readonly string[]): ButlerLoopResult {
  return {
    reply: text,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: typeof trace === "string" ? [trace] : [...trace],
  }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 10_000 }).trim()
}

type ChangeRow = { readonly code: string; readonly path: string }

function readChanges(root: string): ChangeRow[] {
  // 注意：porcelain 的首列空格有语义（" M" = 工作区改动），不能 trim 掉。
  const raw = execFileSync("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
  }).replace(/\r\n/g, "\n")
  if (raw.trim() === "") return []
  return raw
    .split("\n")
    .filter((line) => line.length >= 4)
    .map((line) => ({ code: line.slice(0, 2), path: line.slice(3) }))
}

function summarize(root: string, projectId: string, env: NodeJS.ProcessEnv): string {
  const changes = readChanges(root)
  if (changes.length === 0) return "当前没有未提交的改动。"
  const label = resolveWechatProjectLabel(projectId, env)
  const lines = changes.slice(0, 12).map((row) => `${row.code} ${row.path}`)
  if (changes.length > lines.length) lines.push(`… 还有 ${changes.length - lines.length} 个文件`)
  let stat = ""
  try {
    stat = git(root, ["diff", "--stat"])
  } catch {
    stat = ""
  }
  return [
    `当前未提交改动（${label}）：`,
    ...lines,
    ...(stat === "" ? [] : [stat.split("\n").slice(-1)[0] ?? ""]),
  ]
    .filter((line) => line.length > 0)
    .join("\n")
}

function revertPlan(root: string, projectId: string, env: NodeJS.ProcessEnv): string | null {
  const changes = readChanges(root)
  if (changes.length === 0) return null
  const label = resolveWechatProjectLabel(projectId, env)
  const tracked = changes.filter((row) => !row.code.includes("?"))
  if (tracked.length === 0) {
    return `当前只有未跟踪文件，未自动删除：\n${changes
      .slice(0, 8)
      .map((row) => row.path)
      .join("\n")}`
  }
  const lines = tracked.slice(0, 12).map((row) => `${row.code} ${row.path}`)
  return [
    `将撤回（${label}）以下未提交改动，未跟踪文件会保留：`,
    ...lines,
    `回复「确认撤回」执行；回复其他内容取消。`,
  ].join("\n")
}

export function tryWechatChangeCommand(args: {
  readonly fromUserId: string
  readonly content: string
  readonly conversationId?: string
  readonly env?: NodeJS.ProcessEnv
}): ButlerLoopResult | null {
  const env = args.env ?? process.env
  const text = args.content.trim()
  const key = `${args.fromUserId}:${args.conversationId ?? ""}`
  const projectId = getWechatActiveProjectId(args.fromUserId, env)
  const roots = parseProjectRoots(env)
  const configured = (env["BUTLER_V5_WORKSPACE_ROOT"] ?? "").trim()
  const root = roots[projectId] ?? (configured.length > 0 ? configured : process.cwd())

  const pending = pendingReverts.get(key)
  if (pending && CONFIRM_REVERT.has(text)) {
    pendingReverts.delete(key)
    try {
      git(pending.root, ["restore", "--staged", "--worktree", "--", ...pending.files])
      return reply(`已撤回 ${pending.files.length} 个文件的未提交改动。`, [
        "wechat-change: reverted",
      ])
    } catch (error) {
      return reply(
        `撤回失败：${error instanceof Error ? error.message : String(error)}`,
        ["wechat-change: revert failed"],
      )
    }
  }

  if (REVERT_RE.test(text)) {
    try {
      const plan = revertPlan(root, projectId, env)
      if (plan === null) return reply("当前没有可撤回的改动。", ["wechat-change: revert none"])
      const tracked = readChanges(root)
        .filter((row) => !row.code.includes("?"))
        .map((row) => row.path)
      if (tracked.length > 0) pendingReverts.set(key, { root, files: tracked })
      return reply(plan, ["wechat-change: revert plan"])
    } catch (error) {
      return reply(
        `读不到 git 改动：${error instanceof Error ? error.message : String(error)}`,
        ["wechat-change: revert read failed"],
      )
    }
  }

  if (SUMMARY_RE.test(text)) {
    try {
      return reply(summarize(root, projectId, env), ["wechat-change: summary"])
    } catch (error) {
      return reply(
        `读不到 git 改动：${error instanceof Error ? error.message : String(error)}`,
        ["wechat-change: summary failed"],
      )
    }
  }

  return null
}

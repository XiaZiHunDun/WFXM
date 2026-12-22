#!/usr/bin/env node
/**
 * 以模拟微信用户身份向隔离网关发消息并观察回复（live-dialog lab 配套脚本）。
 *
 * 用法：
 *   node scripts/acceptance/live-dialog/say.mjs "消息" [--timeout 600000]
 *   node scripts/acceptance/live-dialog/say.mjs "继续任务 task-xxx" --until "已结束|不能继续"
 *   node scripts/acceptance/live-dialog/say.mjs            # 不发言，等待/续接当前审批与任务结果
 *
 * 行为：
 * - 读取 info.json 的 mockBaseUrl / user，只通过 mock 控制台收发；
 * - 新回复若为审批请求，默认自动回「确认」（--approval reject 回「拒绝」，off 不自动回）；
 * - 触发后台任务后继续等待完成通知（【任务完成】/【任务失败】等），或 --until 正则命中；
 * - 命中后等待 --settle 毫秒再退出，用来捕获随后到达的补充消息。
 */
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { REPO_ROOT } from "../human-sim/lib/config.mjs"

const HELP = `WFXM 实时对话驱动

用法：node scripts/acceptance/live-dialog/say.mjs ["消息"] [选项]

选项：
  --info <file>         lab.mjs 生成的 info.json（默认 .scratch/live-dialog/info.json）
  --timeout <ms>        最长等待毫秒（默认 600000）
  --until <regex>       命中任一助手新消息或合并文本即结束
  --approval <mode>     confirm（默认）/ reject / off：遇到审批请求时自动回复
  --settle <ms>         命中结束条件后的静默窗口（默认 5000）
  -h, --help            显示帮助`

const argv = process.argv.slice(2)
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(HELP)
  process.exit(0)
}

const opts = {
  info: join(REPO_ROOT, ".scratch/live-dialog/info.json"),
  timeout: 600_000,
  until: null,
  approval: "confirm",
  settle: 5000,
  message: null,
}
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  const next = () => {
    index += 1
    if (argv[index] === undefined) throw new Error(`缺少参数值：${arg}`)
    return argv[index]
  }
  if (arg === "--info") opts.info = resolve(next())
  else if (arg === "--timeout") opts.timeout = Number(next())
  else if (arg === "--until") opts.until = new RegExp(next())
  else if (arg === "--approval") opts.approval = next()
  else if (arg === "--settle") opts.settle = Number(next())
  else if (arg.startsWith("--")) throw new Error(`未知参数：${arg}`)
  else if (opts.message === null) opts.message = arg
  else opts.message = `${opts.message} ${arg}`
}
if (!["confirm", "reject", "off"].includes(opts.approval)) {
  throw new Error(`--approval 仅支持 confirm/reject/off：${opts.approval}`)
}
if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error("--timeout 必须为正数")
if (!existsSync(opts.info)) {
  console.error(`找不到 ${opts.info}，请先启动 lab.mjs`)
  process.exit(1)
}
const info = JSON.parse(readFileSync(opts.info, "utf8"))
const MOCK = info.mockBaseUrl
const USER = info.user
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const approvalRe = /【待办待确认】|回复「确认」继续|任务需要确认：/
const notApprovalRe = /当前没有待确认|没有需要确认|无需确认|已拒绝|已停止/
const isApproval = (text) => approvalRe.test(text) && !notApprovalRe.test(text)
const taskStartedRe =
  /已创建任务|已把任务.*交给任务层|已交给任务层|已在后台运行|已在后台继续执行|已重新执行任务|已重新启动任务|正在执行，完成后我会汇报/
const doneRe =
  /【任务完成】|【任务失败】|任务已完成|任务失败|任务已失败|已拒绝|已停止|执行完毕|全部完成|已完成/
const settledRe = /【任务完成】|【任务失败】|待办完成|任务完成|任务失败|已拒绝|已停止/

async function timeline() {
  const response = await fetch(`${MOCK}/admin/timeline`)
  if (!response.ok) throw new Error(`timeline failed ${response.status}`)
  const body = await response.json()
  return Array.isArray(body.messages) ? body.messages : []
}

async function push(text) {
  const response = await fetch(`${MOCK}/admin/push`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from_user_id: USER, content: text }),
  })
  if (!response.ok) throw new Error(`push failed ${response.status}: ${await response.text()}`)
}

async function replyApproval() {
  const word = opts.approval === "reject" ? "拒绝" : "确认"
  console.log(`[auto-${opts.approval}] ${word}`)
  await push(word)
}

const initial = await timeline()
const assistant = (messages) =>
  messages.filter((message) => message.role === "assistant" && message.to === USER)
const seen = new Set(assistant(initial).map((message) => message.id))
const confirmed = new Set()

// 无新消息时续接上一次待审批/未完成的任务：若最后一条助手消息是审批且其后
// 没有用户消息，默认补一次确认/拒绝，避免驱动脚本卡在审批上。
if (opts.message === null && opts.approval !== "off") {
  const list = assistant(initial)
  const last = list[list.length - 1]
  if (last && isApproval(last.text ?? "")) {
    const lastIndex = initial.findIndex((message) => message.id === last.id)
    const after = initial
      .slice(lastIndex + 1)
      .filter((message) => message.role === "user" && message.to === USER)
    if (after.length === 0) {
      confirmed.add(last.id)
      console.log(`[resume-${opts.approval}] ${last.id}`)
      await replyApproval()
    }
  }
}

const startedAt = Date.now()
let lastChange = Date.now()
let taskStarted = false
let doneAt = 0

if (opts.message !== null) {
  console.log(`[user] ${opts.message}`)
  await push(opts.message)
  lastChange = Date.now()
}
console.log(`[say] start seen=${seen.size} timeout=${opts.timeout}ms approval=${opts.approval}`)

const fresh = []
while (Date.now() - startedAt < opts.timeout) {
  let messages
  try {
    messages = await timeline()
  } catch {
    await sleep(500)
    continue
  }
  for (const message of assistant(messages)) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    const text = message.text ?? ""
    fresh.push(text)
    lastChange = Date.now()
    console.log(`\n[assistant ${message.id}] ${text}`)
    if (taskStartedRe.test(text)) taskStarted = true
    if (opts.until?.test(text)) {
      doneAt = Date.now()
    } else if (taskStarted && doneRe.test(text)) {
      doneAt = Date.now()
    }
    if (isApproval(text) && opts.approval !== "off" && !confirmed.has(message.id)) {
      confirmed.add(message.id)
      doneAt = 0
      await replyApproval()
      lastChange = Date.now()
    }
  }
  const combined = fresh.join("\n")
  if (opts.until?.test(combined)) doneAt ||= Date.now()
  else if (taskStarted && settledRe.test(combined)) doneAt ||= Date.now()
  if (doneAt > 0 && Date.now() - Math.max(doneAt, lastChange) >= opts.settle) {
    console.log("\n[settled]")
    process.exit(0)
  }
  if (doneAt === 0 && fresh.length > 0 && !taskStarted && Date.now() - lastChange >= 2500) {
    process.exit(0)
  }
  await sleep(400)
}

console.log(`\n[timeout after ${opts.timeout}ms]`)
process.exit(1)

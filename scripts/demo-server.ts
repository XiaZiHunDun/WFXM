#!/usr/bin/env node
/* eslint-disable no-console -- CLI entrypoint: stdout is the product interface */
/**
 * `pnpm demo:web` — Butler v5 本地浏览器 Demo 控制台。
 *
 * 复用 acceptance harness（makeAcceptanceApp）+ 脚本化 fixture LLM + 内存
 * PGlite，在本进程内起生产 wiring，再用 `node:http` 暴露一个仅绑定
 * 127.0.0.1 的控制台：
 *
 *   GET  /                                内联 HTML 控制台
 *   GET  /health                          健康检查
 *   POST /demo/api/chat                   发消息（代理 /v1/wechat/inbound）
 *   GET  /demo/api/messages               会话消息（任意客户端发的都能看到）
 *   GET  /demo/api/approvals              待审批列表
 *   POST /demo/api/approvals/:id/approve  批准
 *   POST /demo/api/approvals/:id/deny     拒绝
 *   POST /demo/api/reset                  重建 app + 清空会话
 *
 * 安全边界：只绑 loopback、不调真实模型、不读真实 API key、write_file 落在
 * harness 的临时工作区。owner 路由依赖 socket remoteAddress；这里通过
 * `app.fetch(req, LOOPBACK_ENV)` 显式声明 loopback（与监听地址一致）。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { pickLLMForRole } from "@butler/adapters"
import { makeAcceptanceApp, type AcceptanceApp } from "../tests/acceptance/harness.js"
import { isSubagentEnabled } from "../apps/api/src/subagent-config.js"
import {
  createButlerMemoryFromEnv,
  type ButlerMemoryBootstrap,
} from "../apps/api/src/butler-memory-bootstrap.js"
import type { RoutesOptions } from "../apps/api/src/routes.js"
import type { Wiring } from "../apps/api/src/wiring.js"
import {
  runSubagentWorker,
  type SubagentWorkerEvent,
  type SubagentWorkerHandle,
} from "../apps/api/src/subagent-worker.js"

const HOST = "127.0.0.1"
const DEFAULT_PORT = 4520
const MAX_BODY_BYTES = 64 * 1024
const MAX_MESSAGE_CHARS = 8000
/** Real-LLM mode: writes go to a persistent project dir instead of a temp workspace. */
const REAL_LLM = process.env["BUTLER_V5_DEMO_REAL_LLM"] === "1"
/**
 * 真实模式默认开启 intake（与生产 WeChat 一致）；`BUTLER_V5_DEMO_INTAKE=0`
 * 关回旧的 runButlerLoop 回退路径。脚本化模式始终关闭 intake，保持既有剧本。
 */
const REAL_INTAKE = REAL_LLM && process.env["BUTLER_V5_DEMO_INTAKE"] !== "0"
// Phase 7 fix F8: the console accepts MAX_MESSAGE_CHARS, so the inbound spam
// guard must not reject long specs the console itself let through.
if (!process.env["BUTLER_V5_SPAM_MAX_CHARS"]) {
  process.env["BUTLER_V5_SPAM_MAX_CHARS"] = String(MAX_MESSAGE_CHARS)
}
const WORKSPACE = (
  process.env["BUTLER_V5_DEMO_WORKSPACE"] ?? join(process.cwd(), "projects", "ledger-lite")
).trim()
const MODE_LABEL = REAL_LLM
  ? `真实 LLM · 持久化工作区 · intake ${REAL_INTAKE ? "开" : "关"} · 仅本机`
  : "脚本化 LLM · 内存数据库 · 仅本机"
/** owner 路由从 env.incoming.socket.remoteAddress 判定 loopback。 */
const LOOPBACK_ENV = { incoming: { socket: { remoteAddress: HOST } } } as const

interface FixtureEntry {
  readonly content?: string
  readonly toolCalls?: readonly {
    readonly id: string
    readonly name: string
    readonly args: Record<string, unknown>
  }[]
  readonly stopReason: "end_turn" | "tool_use" | "stop" | "max_tokens"
}

const text = (content: string): FixtureEntry => ({
  content,
  toolCalls: [],
  stopReason: "end_turn",
})

const toolCall = (name: string, args: Record<string, unknown>, id: string): FixtureEntry => ({
  content: "",
  toolCalls: [{ id, name, args }],
  stopReason: "tool_use",
})

/**
 * 确定性剧本：
 *   第 1 轮 → 文本回复
 *   第 2 轮 → write_file（命中 alwaysConfirm → WaitForApproval）
 *   第 3 轮 → 文本回复
 */
const DEMO_FIXTURES = {
  plan: [
    text("你好，我是 Butler v5 demo。当前使用脚本化 LLM，不会调用真实模型。"),
    toolCall(
      "write_file",
      { path: "demo-note.txt", content: "hello from demo console" },
      "tc-demo-write",
    ),
    text("已经处理完毕（demo 第三轮）。"),
  ],
  exec: [text("✅ 已写入 demo-note.txt。"), text("demo exec 循环。")],
  intake: [text("chat")],
}

function inboundSecret(): string {
  return process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] ?? "test-inbound-secret-9c2f"
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

let app: AcceptanceApp
let conversationId: string | undefined
let messageSeq = 0
let queue: Promise<unknown> = Promise.resolve()
let subagentWorker: SubagentWorkerHandle | undefined

/**
 * Phase 7 fix F10: /demo/api/chat returns as soon as the parent turn
 * responds, while delegated work keeps running in the outbox. Track worker
 * activity so callers can poll real progress instead of watching files.
 */
interface WorkerStatus {
  running: boolean
  busy: number
  deliveredTotal: number
  startedTasks: number
  lastEvent: string
  lastEventAt: string | null
  lastError: string | null
}
const workerStatus: WorkerStatus = {
  running: false,
  busy: 0,
  deliveredTotal: 0,
  startedTasks: 0,
  lastEvent: "idle",
  lastEventAt: null,
  lastError: null,
}

function recordWorkerEvent(event: SubagentWorkerEvent): void {
  workerStatus.lastEvent = event.type
  workerStatus.lastEventAt = new Date().toISOString()
  if (event.type === "task-start") {
    workerStatus.busy += 1
    workerStatus.startedTasks += 1
  } else if (event.type === "task-done" || event.type === "task-error") {
    workerStatus.busy = Math.max(0, workerStatus.busy - 1)
    workerStatus.lastError = event.type === "task-error" ? event.error : null
  } else if (event.type === "idle" && workerStatus.busy === 0) {
    // idle ticks keep lastEventAt fresh so callers can detect a live worker.
  }
}

/** 串行执行：避免 reset 与在途 chat/approve 交错。 */
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(() => task())
  queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** 真实模式 + 子代理开启时，启动 outbox worker 消费委派任务（与生产一致）。 */
function startSubagentWorker(): void {
  if (!REAL_INTAKE || !isSubagentEnabled(process.env)) return
  workerStatus.running = true
  subagentWorker = runSubagentWorker(
    app.wiring.eventBridge,
    (env) => pickLLMForRole(env, "exec"),
    process.env,
    {
      runtimeStore: app.wiring.runtimeStore,
      intervalMs: 2000,
      onEvent: recordWorkerEvent,
    },
  )
}

function stopSubagentWorker(): void {
  subagentWorker?.stop()
  subagentWorker = undefined
  workerStatus.running = false
  workerStatus.busy = 0
}

let memoryBoot: ButlerMemoryBootstrap | null = null
let memoryLoaded = false

/**
 * Load the memory chain once; a rebuild should not open a second store.
 * Needs the live wiring because the durable fallback adapter reuses
 * `wiring.durableMemoryStore` (Phase 8 §9).
 */
async function loadMemoryBoot(wiring: Wiring): Promise<ButlerMemoryBootstrap | null> {
  if (memoryLoaded) return memoryBoot
  memoryLoaded = true
  memoryBoot = await createButlerMemoryFromEnv(process.env, {
    durableMemoryStore: wiring.durableMemoryStore,
    // The acceptance harness pins a temp BUTLER_V5_WORKSPACE_ROOT; memory must
    // resolve the real demo workspace instead of that throwaway project.
    project: { localPath: WORKSPACE },
  })
  if (memoryBoot !== null) {
    console.log(
      `[demo] agent-rag memory mode=${memoryBoot.mode} chain=${memoryBoot.chain} ` +
        `owner=${memoryBoot.ownerId} target=${memoryBoot.target}` +
        (memoryBoot.projectId === undefined ? "" : ` project=${memoryBoot.projectId}`),
    )
  }
  return memoryBoot
}

async function memoryFactory(wiring: Wiring): Promise<RoutesOptions["memory"] | undefined> {
  const boot = await loadMemoryBoot(wiring)
  return boot === null ? undefined : { butler: boot.ports.butler, task: boot.ports.task }
}

async function buildApp(): Promise<AcceptanceApp> {
  const memoryArg = { memoryFactory }
  if (!REAL_LLM) {
    const next = await makeAcceptanceApp(memoryArg)
    next.setFixtures(DEMO_FIXTURES)
    return next
  }
  if (REAL_INTAKE && !process.env["BUTLER_V5_SUBAGENT_ENABLED"]) {
    // intake 的 dev_task 会委派子代理；没有 worker 消费 outbox 会永远停在
    // 「已转到后台」。默认开启，与生产网关一致。
    process.env["BUTLER_V5_SUBAGENT_ENABLED"] = "1"
  }
  mkdirSync(WORKSPACE, { recursive: true })
  const next = await makeAcceptanceApp({ noFixture: true, intake: REAL_INTAKE, ...memoryArg })
  // Harness pins a temp workspace; real mode must write to the project dir.
  process.env["BUTLER_V5_WORKSPACE_ROOT"] = WORKSPACE
  process.env["BUTLER_V5_SANDBOX_WORKSPACE_ROOT"] = WORKSPACE
  return next
}

async function rebuild(): Promise<void> {
  stopSubagentWorker()
  await app.close()
  app = await buildApp()
  startSubagentWorker()
}

async function callApp(path: string, init?: RequestInit): Promise<Response> {
  const url = "http://" + HOST + ":" + port + path
  return app.fetch(new Request(url, init), LOOPBACK_ENV)
}

async function listPending(): Promise<readonly unknown[]> {
  const res = await callApp("/v1/owner/approvals")
  if (!res.ok) return []
  const raw = await res.text()
  try {
    const parsed = JSON.parse(raw) as { items?: unknown[] }
    return Array.isArray(parsed.items) ? parsed.items : []
  } catch {
    return []
  }
}

interface ChatResult {
  readonly reply: string
  readonly conversationId?: string
  readonly finalDecision?: string
  readonly toolCalls?: number
  readonly statusUrl: string
  readonly workerBusy: number
  readonly pending: readonly unknown[]
}

async function chat(content: string): Promise<ChatResult> {
  const body = {
    apiVersion: "v1",
    fromUserId: "u-owner",
    content,
    messageId: "m-demo-" + Date.now() + "-" + (messageSeq += 1),
    ...(conversationId !== undefined ? { conversationId } : {}),
    projectId: "wechat",
  }
  const res = await callApp("/v1/wechat/inbound", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-inbound-secret": inboundSecret(),
      // Phase 9 P3：demo 控制台会渲染 Markdown，显式请求 demo 呈现 profile。
      "x-presentation-profile": "demo",
    },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  if (!res.ok) throw new HttpError(res.status, "入站失败：" + raw.slice(0, 300))
  let parsed: {
    conversationId?: string
    reply?: string
    meta?: { finalDecision?: string; toolCalls?: number }
  } = {}
  try {
    parsed = JSON.parse(raw) as typeof parsed
  } catch {
    // 非 JSON 时退回原文，交给上层展示。
  }
  if (typeof parsed.conversationId === "string") conversationId = parsed.conversationId
  return {
    reply: parsed.reply ?? raw,
    statusUrl: "/demo/api/status",
    workerBusy: workerStatus.busy,
    ...(parsed.conversationId !== undefined ? { conversationId: parsed.conversationId } : {}),
    ...(parsed.meta?.finalDecision !== undefined
      ? { finalDecision: parsed.meta.finalDecision }
      : {}),
    ...(parsed.meta?.toolCalls !== undefined ? { toolCalls: parsed.meta.toolCalls } : {}),
    pending: await listPending(),
  }
}

/**
 * Phase 7 F24: the Demo Console only rendered replies for messages it posted
 * itself — an owner opening the page could not see a conversation driven from
 * another client (e.g. `POST /demo/api/chat` by a script). Project the event
 * stream into user/assistant messages so any client can render the same
 * transcript.
 */
interface TranscriptMessage {
  readonly role: "user" | "assistant"
  readonly content: string
  readonly at: string
}

const MAX_TRANSCRIPT_MESSAGES = 60
const MAX_TRANSCRIPT_CHARS = 6000

async function listMessages(): Promise<readonly TranscriptMessage[]> {
  if (conversationId === undefined) return []
  const rows = await app.wiring.eventBridge.loadStream(conversationId)
  const out: TranscriptMessage[] = []
  for (const row of rows) {
    if (row.eventType !== "TurnOpened" && row.eventType !== "AssistantMessageProduced") continue
    const payload = row.payload as { content?: unknown; role?: unknown } | null
    const content =
      payload !== null && typeof payload.content === "string" ? payload.content.trim() : ""
    if (content === "") continue
    if (row.eventType === "TurnOpened" && payload?.role === "assistant") continue
    out.push({
      role: row.eventType === "TurnOpened" ? "user" : "assistant",
      content:
        content.length > MAX_TRANSCRIPT_CHARS
          ? `${content.slice(0, MAX_TRANSCRIPT_CHARS)}…（已截断）`
          : content,
      at: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : String(row.occurredAt),
    })
  }
  return out.slice(-MAX_TRANSCRIPT_MESSAGES)
}

async function decide(stepId: string, action: "approve" | "deny"): Promise<unknown> {
  const res = await callApp("/v1/owner/approvals/" + encodeURIComponent(stepId) + "/" + action, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  const raw = await res.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    parsed = { ok: false, reason: raw }
  }
  if (!res.ok) throw new HttpError(res.status, "审批操作失败：" + raw.slice(0, 300))
  return parsed
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  })
  res.end(payload)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
  })
  res.end(html)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "请求体过大")
    chunks.push(buf)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON")
  }
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://" + HOST + ":" + port)
  const path = url.pathname

  if (req.method === "GET" && path === "/") {
    sendHtml(res, DASHBOARD_HTML.replace("__MODE_LABEL__", MODE_LABEL))
    return
  }
  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { ok: true, app: "butler-demo" })
    return
  }
  // Phase 7 fix F10: delegated work outlives the HTTP response; expose the
  // subagent worker state so clients can tell "queued" from "done".
  if (req.method === "GET" && path === "/demo/api/status") {
    sendJson(res, 200, {
      ok: true,
      conversationId: conversationId ?? null,
      worker: { ...workerStatus },
      pendingApprovals: (await listPending()).length,
      now: new Date().toISOString(),
    })
    return
  }
  if (req.method === "GET" && path === "/demo/api/messages") {
    sendJson(res, 200, {
      ok: true,
      conversationId: conversationId ?? null,
      worker: { ...workerStatus },
      messages: await listMessages(),
    })
    return
  }
  if (req.method === "GET" && path === "/demo/api/approvals") {
    sendJson(res, 200, { ok: true, items: await serialize(listPending) })
    return
  }
  if (req.method === "POST" && path === "/demo/api/chat") {
    const body = (await readJson(req)) as { content?: unknown }
    const content = typeof body.content === "string" ? body.content.trim() : ""
    if (!content) throw new HttpError(400, "消息不能为空")
    if (content.length > MAX_MESSAGE_CHARS) {
      throw new HttpError(400, "消息过长（上限 " + MAX_MESSAGE_CHARS + " 字）")
    }
    const result = await serialize(() => chat(content))
    sendJson(res, 200, { ok: true, ...result })
    return
  }
  if (req.method === "POST" && path === "/demo/api/reset") {
    const pending = await serialize(async () => {
      conversationId = undefined
      await rebuild()
      return [] as readonly unknown[]
    })
    sendJson(res, 200, { ok: true, pending })
    return
  }
  const decideMatch = /^\/demo\/api\/approvals\/([^/]+)\/(approve|deny)$/.exec(path)
  if (req.method === "POST" && decideMatch) {
    const stepId = decodeURIComponent(decideMatch[1] ?? "")
    const action = decideMatch[2] === "approve" ? "approve" : "deny"
    await readJson(req)
    const decision = await serialize(() => decide(stepId, action))
    const pending = await serialize(listPending)
    sendJson(res, 200, { ok: true, decision, pending })
    return
  }
  throw new HttpError(404, "未知路径：" + path)
}

const port = Number.parseInt(process.env["BUTLER_V5_DEMO_PORT"] ?? "", 10) || DEFAULT_PORT

async function main(): Promise<void> {
  app = await buildApp()
  startSubagentWorker()

  const server = createServer((req, res) => {
    void route(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500
      const reason = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, reason })
      } else {
        res.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(port, HOST, resolve))

  console.log("Butler v5 demo console → http://" + HOST + ":" + port)
  console.log(
    REAL_LLM
      ? "真实 LLM · 工作区：" +
          WORKSPACE +
          " · intake " +
          (REAL_INTAKE ? "开" : "关") +
          " · Ctrl+C 退出。"
      : "脚本化 LLM · 内存 PGlite · 不调用真实模型。Ctrl+C 退出。",
  )

  const shutdown = (signal: string): void => {
    console.log("\n收到 " + signal + "，正在关闭…")
    stopSubagentWorker()
    server.close(() => {
      void app.close().finally(() => process.exit(0))
    })
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Butler v5 Demo Console</title>
<style>
  :root { color-scheme: light; --bg:#f6f7f9; --panel:#fff; --ink:#1b1f24; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --bot:#eef2ff; --user:#2563eb; }
  * { box-sizing: border-box; }
  body { margin:0; font-family:-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background:var(--bg); color:var(--ink); }
  header { display:flex; align-items:center; gap:16px; padding:16px 24px; background:var(--panel); border-bottom:1px solid var(--line); }
  h1 { font-size:18px; margin:0; }
  .sub { margin:0; color:var(--muted); font-size:12px; }
  .actions { margin-left:auto; display:flex; align-items:center; gap:12px; }
  #status { font-size:13px; color:var(--muted); }
  #status.error { color:#b91c1c; }
  button { border:1px solid var(--line); background:var(--panel); color:var(--ink); border-radius:8px; padding:8px 14px; font-size:13px; cursor:pointer; }
  button:hover:not(:disabled) { border-color:#c7cbd1; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  main { display:grid; grid-template-columns: minmax(0,1fr) 320px; gap:16px; padding:16px 24px; height:calc(100vh - 73px); }
  .chat { display:flex; flex-direction:column; background:var(--panel); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
  .transcript { flex:1; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:10px; }
  .bubble { max-width:78%; padding:10px 12px; border-radius:12px; background:var(--bot); align-self:flex-start; }
  .bubble.user { background:var(--user); color:#fff; align-self:flex-end; }
  .who { display:block; font-size:11px; opacity:.7; margin-bottom:4px; }
  .bubble p { margin:0; white-space:pre-wrap; font-size:14px; line-height:1.5; }
  .bubble p.md { white-space:normal; }
  .bubble .md-p { margin:0 0 6px; }
  .bubble .md-p:last-child { margin-bottom:0; }
  .bubble .md-h { font-weight:600; margin:6px 0 4px; }
  .bubble ul { margin:4px 0 6px; padding-left:18px; }
  .bubble li { margin:2px 0; }
  .bubble strong { font-weight:600; }
  .bubble code { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; background:rgba(0,0,0,.06); padding:1px 4px; border-radius:4px; }
  .bubble pre { background:#0f172a; color:#e2e8f0; padding:8px 10px; border-radius:8px; overflow-x:auto; margin:6px 0; }
  .bubble pre code { background:none; color:inherit; padding:0; }
  .composer { display:flex; gap:8px; padding:12px; border-top:1px solid var(--line); }
  .composer input { flex:1; padding:10px 12px; border:1px solid var(--line); border-radius:8px; font-size:14px; outline:none; }
  .composer input:focus { border-color:var(--accent); }
  .approvals { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; overflow-y:auto; }
  .approvals h2 { margin:0 0 12px; font-size:15px; }
  #pending-count { color:var(--accent); }
  .approval { border:1px solid var(--line); border-radius:10px; padding:12px; margin-bottom:10px; }
  .approval .cap { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:var(--accent); }
  .approval .q { font-size:13px; margin:6px 0 10px; line-height:1.5; }
  .approval .btns { display:flex; gap:8px; }
  .empty { color:var(--muted); font-size:13px; }
  @media (max-width: 860px) { main { grid-template-columns:1fr; height:auto; } }
</style>
</head>
<body>
<header>
  <div>
    <h1>Butler v5 Demo Console</h1>
    <p class="sub">__MODE_LABEL__</p>
  </div>
  <div class="actions">
    <span id="status" data-testid="status">就绪</span>
    <button id="reset" data-testid="reset">重置会话</button>
  </div>
</header>
<main>
  <section class="chat">
    <div id="transcript" data-testid="transcript" class="transcript"></div>
    <form id="composer" class="composer">
      <input id="input" data-testid="input" type="text" autocomplete="off" maxlength="8000" placeholder="输入消息，例如：你好" aria-label="消息内容">
      <button id="send" data-testid="send" class="primary" type="submit">发送</button>
    </form>
  </section>
  <aside class="approvals">
    <h2>待审批 <span id="pending-count" data-testid="pending-count">0</span></h2>
    <div id="approvals" data-testid="approvals"></div>
  </aside>
</main>
<script>
(function () {
  var transcript = document.getElementById('transcript')
  var form = document.getElementById('composer')
  var input = document.getElementById('input')
  var send = document.getElementById('send')
  var statusEl = document.getElementById('status')
  var approvalsEl = document.getElementById('approvals')
  var countEl = document.getElementById('pending-count')
  var resetBtn = document.getElementById('reset')
  var busy = false

  function setStatus(text, isError) {
    statusEl.textContent = text
    statusEl.className = isError ? 'error' : ''
  }
  function setBusy(next) {
    busy = next
    send.disabled = next
    resetBtn.disabled = next
  }
  function escapeHtml(text) {
    return text.replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    })
  }
  // Phase 9 P3：demo profile 保留 Markdown，控制台做最小安全渲染。
  // 先整段转义再插入受控标签，避免把模型输出当 HTML 执行。
  var TICK = String.fromCharCode(96)
  var FENCE = new RegExp(
    TICK + TICK + TICK + '[^\\\\n]*\\\\n([\\\\s\\\\S]*?)' + TICK + TICK + TICK,
    'g'
  )
  var INLINE_CODE = new RegExp(TICK + '([^' + TICK + '\\\\n]+)' + TICK, 'g')
  function renderMarkdown(text) {
    var blocks = []
    var src = escapeHtml(text).replace(FENCE, function (_, code) {
      blocks.push('<pre><code>' + code.replace(/\\n$/, '') + '</code></pre>')
      return '\\u0000' + (blocks.length - 1) + '\\u0000'
    })
    src = src.replace(INLINE_CODE, '<code>$1</code>')
    src = src.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<strong>$1</strong>')
    var out = []
    var list = []
    function flushList() {
      if (!list.length) return
      out.push('<ul>' + list.join('') + '</ul>')
      list = []
    }
    src.split('\\n').forEach(function (line) {
      var placeholder = line.match(/^\\u0000(\\d+)\\u0000$/)
      if (placeholder) {
        flushList()
        out.push(blocks[Number(placeholder[1])])
        return
      }
      if (/^\\s*$/.test(line)) {
        flushList()
        return
      }
      var heading = line.match(/^#{1,6}\\s+(.+)$/)
      if (heading) {
        flushList()
        out.push('<div class="md-h">' + heading[1] + '</div>')
        return
      }
      var item = line.match(/^\\s*[-*+]\\s+(.+)$/)
      if (item) {
        list.push('<li>' + item[1] + '</li>')
        return
      }
      flushList()
      out.push('<p class="md-p">' + line + '</p>')
    })
    flushList()
    return out.join('')
  }
  function bubble(role, text) {
    var div = document.createElement('div')
    div.className = 'bubble ' + role
    div.setAttribute('data-testid', role === 'user' ? 'bubble-user' : 'bubble-bot')
    var who = document.createElement('span')
    who.className = 'who'
    who.textContent = role === 'user' ? '你' : 'Butler'
    var p = document.createElement('p')
    if (role === 'user') {
      p.textContent = text
    } else {
      p.className = 'md'
      p.innerHTML = renderMarkdown(text)
    }
    div.appendChild(who)
    div.appendChild(p)
    transcript.appendChild(div)
    transcript.scrollTop = transcript.scrollHeight
    return div
  }
  function stringify(value) {
    if (value === undefined || value === null) return ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  // F24: transcript is server-driven so messages posted by any client show up.
  var lastKey = ''
  function renderTranscript(messages) {
    transcript.textContent = ''
    if (!messages.length) {
      bubble('bot', '欢迎使用 Butler v5 Demo 控制台。输入消息开始体验。')
      return
    }
    messages.forEach(function (m) {
      bubble(m.role === 'user' ? 'user' : 'bot', m.content)
    })
  }
  function refresh() {
    return fetch('/demo/api/messages').then(function (res) { return res.json() }).then(function (data) {
      var messages = Array.isArray(data.messages) ? data.messages : []
      var last = messages[messages.length - 1]
      var key = String(messages.length) + '|' + (last ? last.at + '|' + last.content.length : '')
      if (key !== lastKey) {
        lastKey = key
        renderTranscript(messages)
      }
      var workers = data.worker && typeof data.worker.busy === 'number' ? data.worker.busy : 0
      if (workers > 0) setStatus('后台执行中…')
      else if (statusEl.textContent === '后台执行中…') setStatus('就绪')
    }).catch(function () {})
  }
  function renderPending(items) {
    approvalsEl.textContent = ''
    countEl.textContent = String(items.length)
    if (items.length === 0) {
      var empty = document.createElement('p')
      empty.className = 'empty'
      empty.setAttribute('data-testid', 'approval-empty')
      empty.textContent = '无待审批'
      approvalsEl.appendChild(empty)
      return
    }
    items.forEach(function (item) {
      var card = document.createElement('div')
      card.className = 'approval'
      card.setAttribute('data-testid', 'approval-item')
      var cap = document.createElement('div')
      cap.className = 'cap'
      cap.textContent = item.capability || item.kind || 'tool'
      var q = document.createElement('div')
      q.className = 'q'
      q.textContent = item.question || ('资源：' + (item.resource || '未知'))
      var btns = document.createElement('div')
      btns.className = 'btns'
      var approve = document.createElement('button')
      approve.className = 'primary'
      approve.setAttribute('data-action', 'approve')
      approve.setAttribute('data-step', item.id)
      approve.textContent = '批准'
      var deny = document.createElement('button')
      deny.setAttribute('data-action', 'deny')
      deny.setAttribute('data-step', item.id)
      deny.textContent = '拒绝'
      btns.appendChild(approve)
      btns.appendChild(deny)
      card.appendChild(cap)
      card.appendChild(q)
      card.appendChild(btns)
      approvalsEl.appendChild(card)
    })
  }
  function request(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (res) {
      return res.text().then(function (raw) {
        var data = {}
        try { data = JSON.parse(raw) } catch (e) { data = { ok: false, reason: raw } }
        if (!res.ok || data.ok === false) {
          throw new Error(data.reason || ('请求失败（' + res.status + '）'))
        }
        return data
      })
    })
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault()
    var content = input.value.trim()
    if (!content || busy) return
    bubble('user', content)
    lastKey = '__local__'
    input.value = ''
    setBusy(true)
    setStatus('处理中…')
    request('/demo/api/chat', { content: content }).then(function (data) {
      renderPending(Array.isArray(data.pending) ? data.pending : [])
      setStatus(data.finalDecision === 'WaitForApproval' ? '等待审批' : '就绪')
      return refresh()
    }).catch(function (err) {
      setStatus(err.message, true)
    }).then(function () {
      setBusy(false)
      input.focus()
    })
  })

  approvalsEl.addEventListener('click', function (event) {
    var btn = event.target.closest('button[data-action]')
    if (!btn || busy) return
    var stepId = btn.getAttribute('data-step')
    var action = btn.getAttribute('data-action')
    setBusy(true)
    request('/demo/api/approvals/' + encodeURIComponent(stepId) + '/' + action, {}).then(function (data) {
      var decision = data.decision || {}
      var label = action === 'approve' ? '已批准' : '已拒绝'
      var detail = stringify(decision.output) || stringify(decision.reason)
      renderPending(Array.isArray(data.pending) ? data.pending : [])
      setStatus(label + (detail ? '：' + detail.slice(0, 60) : ''))
      return refresh()
    }).catch(function (err) {
      setStatus(err.message, true)
    }).then(function () {
      setBusy(false)
    })
  })

  resetBtn.addEventListener('click', function () {
    if (busy) return
    setBusy(true)
    setStatus('重置中…')
    request('/demo/api/reset', {}).then(function (data) {
      transcript.textContent = ''
      lastKey = ''
      renderPending(Array.isArray(data.pending) ? data.pending : [])
      setStatus('会话已重置')
      return refresh()
    }).catch(function (err) {
      setStatus(err.message, true)
    }).then(function () {
      setBusy(false)
      input.focus()
    })
  })

  fetch('/demo/api/approvals').then(function (res) {
    return res.json()
  }).then(function (data) {
    renderPending(Array.isArray(data.items) ? data.items : [])
  }).catch(function () {})

  bubble('bot', '欢迎使用 Butler v5 Demo 控制台。输入消息开始体验。')
  refresh()
  setInterval(refresh, 2500)
  input.focus()
})()
</script>
</body>
</html>
`

main().catch((err: unknown) => {
  console.error("demo server 启动失败：", err)
  process.exit(1)
})

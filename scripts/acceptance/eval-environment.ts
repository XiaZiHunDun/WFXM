/**
 * P22-A/B 真实 LLM 评测共享环境。
 *
 * 评测要衡量「模型会不会选对工具」，而不是「评测环境有没有把工具/工作区/数据给全」：
 *   - 工作区：复制一份 fixture 工作区并补 README / package.json（含仓库信息），
 *     让 `read_file`/`list_dir`/`git_list_issues` 等用例有真实项目上下文；
 *   - MCP 只读能力：用临时 manifest + `BUTLER_V5_MCP_TOOL_NAMES` 走 MCP stub，
 *     挂载 `open_meteo` 与 `github` 两个 server，让 `weather_forecast` /
 *     `git_list_issues` 等 P20 能力别名出现在模型工具面里（不联网、不落 key）。
 *     stub 模式下调用会返回「暂不可用」，但工具轨迹仍会被记录与判分；
 *   - 邮件：用临时可执行 stub 替换 `python3 mail-query.py`，提供确定性 fixture
 *     收件箱（老板截止时间邮件、带发票附件的未读邮件等），避免评测读取宿主机
 *     真实邮箱，也避免多意图用例因找不到邮件而无法触发后续工具；
 *   - 日历/待办/提醒：预置会话类用例依赖的基线数据；每个评测样本单独创建并
 *     关闭环境，避免跨样本状态泄漏；
 *   - 长期记忆：每个样本的 harness PGlite + `embedded` durable（`memoryFactory`
 *     注入 `durableMemoryStore`），与生产 API 一致，让 `recall_durable_memory`
 *     进入模型工具面，避免记忆类用例因「环境没接工具」被误判为模型漏调。
 */
import { randomUUID } from "node:crypto"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { makeAcceptanceApp, type AcceptanceApp } from "../../tests/acceptance/harness.js"
import { createButlerMemoryFromEnv } from "../../apps/api/src/butler/memory-bootstrap.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const WORKSPACE_FIXTURE = join(REPO_ROOT, "scripts/acceptance/human-sim/fixtures/workspace")

const MCP_STUB_SERVERS: ReadonlyArray<{
  readonly id: string
  readonly tools: readonly string[]
}> = [
  { id: "open_meteo", tools: ["geocoding", "weather_forecast", "air_quality"] },
  {
    id: "github",
    tools: [
      "list_issues",
      "search_issues",
      "get_pull_request",
      "list_pull_requests",
      "get_pull_request_status",
    ],
  },
]

const README = `# Eval Project

仓库：https://github.com/eval-org/eval-project

- [ ] 整理发布说明
- [ ] 补齐回归测试
- [ ] 清理旧 TODO
`

/**
 * 评测固定时钟：2026-12-17（周四）10:00 Asia/Shanghai。
 *
 * 语料中「今天下午」「明天上午 9 点」「周五 18 点」等表达有时刻依赖；不固定
 * 时钟会让同一套样本在傍晚之后因「时间已过」而失败（模型反问你确认，属于正确
 * 行为但不是工具选择差距）。固定在周四上午让「今天下午」「明天」和「周五」都
 * 指向未来且语义自洽。
 */
const EVAL_FIXED_NOW_ISO = "2026-12-17T02:00:00.000Z"

interface EvalClockHandle {
  restore(): void
}

function installEvalClock(): EvalClockHandle {
  const RealDate = globalThis.Date
  const baseMs = Date.parse(EVAL_FIXED_NOW_ISO)
  let tick = 0
  const nextNow = (): number => baseMs + tick++
  const MockDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) {
        return Reflect.construct(target, [nextNow()], newTarget)
      }
      return Reflect.construct(target, args, newTarget)
    },
    get(target, prop, receiver) {
      if (prop === "now") return nextNow
      return Reflect.get(target, prop, receiver)
    },
  })
  globalThis.Date = MockDate as DateConstructor
  return {
    restore() {
      globalThis.Date = RealDate
    },
  }
}

const PACKAGE_JSON = {
  name: "eval-project",
  private: true,
  version: "0.1.0",
  repository: {
    type: "git",
    url: "https://github.com/eval-org/eval-project.git",
  },
}

export const MAIL_STUB_SOURCE = `#!/usr/bin/env node
const chunks = []
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => chunks.push(chunk))
process.stdin.on("end", () => {
  const cst = (ms) => new Date(ms + 8 * 3600 * 1000)
  const day = (ms) => {
    const d = cst(ms)
    return [
      d.getUTCFullYear(),
      String(d.getUTCMonth() + 1).padStart(2, "0"),
      String(d.getUTCDate()).padStart(2, "0"),
    ].join("-")
  }
  const now = Date.parse("2026-12-17T02:00:00.000Z")
  const today = day(now)
  const yesterday = day(now - 24 * 3600 * 1000)
  const emails = [
    {
      uid: 101,
      date: today + " 08:30",
      from: "老板 <boss@example.com>",
      to: "eval@example.test",
      subject: "Q4 报告截止时间确认",
      sizeBytes: 2048,
      seen: false,
      text: "本周周报和 Q4 报告的截止时间定在本周五 18:00，请提前准备并按时提交。",
      attachments: [],
    },
    {
      uid: 102,
      date: today + " 09:10",
      from: "财务部 <finance@example.com>",
      to: "eval@example.test",
      subject: "12月报销发票已开具",
      sizeBytes: 4096,
      seen: false,
      text: "附件是 12 月报销发票，请查收并归档。",
      attachments: [{ index: 1, name: "发票-202612.pdf", sizeBytes: 1024 }],
    },
    {
      uid: 103,
      date: yesterday + " 17:00",
      from: "航班管家 <flight@example.com>",
      to: "eval@example.test",
      subject: "航班行程确认：CA1234",
      sizeBytes: 1536,
      seen: true,
      text: "航班号 CA1234，12月25日 09:30 起飞，请提前值机。",
      attachments: [],
    },
    {
      uid: 104,
      date: yesterday + " 10:00",
      from: "团队 <team@example.com>",
      to: "eval@example.test",
      subject: "周会纪要",
      sizeBytes: 1280,
      seen: true,
      text: "本周例会纪要：同步各项目进度与下周计划。",
      attachments: [],
    },
  ]
  let parsed = {}
  try {
    parsed = JSON.parse(chunks.join(""))
  } catch {
    parsed = {}
  }
  const action = parsed.action
  const request = parsed.request ?? {}
  const text = (value) => String(value ?? "").trim().toLowerCase()
  const reply = (value) => {
    process.stdout.write(JSON.stringify(value))
  }
  if (action === "search") {
    let rows = emails.slice()
    if (request.unread === true) rows = rows.filter((mail) => !mail.seen)
    if (request.from) rows = rows.filter((mail) => text(mail.from).includes(text(request.from)))
    if (request.subject) rows = rows.filter((mail) => text(mail.subject).includes(text(request.subject)))
    if (request.query) {
      rows = rows.filter((mail) =>
        [mail.from, mail.subject, mail.to].some((field) => text(field).includes(text(request.query))),
      )
    }
    if (request.since) rows = rows.filter((mail) => mail.date.slice(0, 10) >= request.since)
    if (request.before) rows = rows.filter((mail) => mail.date.slice(0, 10) < request.before)
    const limit = Number.isInteger(request.limit) ? request.limit : 20
    reply({
      ok: true,
      total: rows.length,
      scanned: emails.length,
      localFilter: false,
      messages: rows.slice(0, limit).map((mail) => ({
        uid: mail.uid,
        date: mail.date,
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        sizeBytes: mail.sizeBytes,
        seen: mail.seen,
      })),
    })
    return
  }
  if (action === "send" || action === "draft") {
    reply({
      ok: true,
      to: request.to,
      cc: request.cc,
      subject: request.subject,
      folder: "Drafts",
      messageId: action === "send" ? "eval-sent-1" : "eval-draft-1",
    })
    return
  }
  const mail = emails.find((item) => item.uid === Number(request.uid))
  if (!mail) {
    reply({ ok: false, code: "protocol", message: "未找到 uid=" + request.uid + " 的邮件" })
    return
  }
  if (action === "read") {
    reply({
      ok: true,
      uid: mail.uid,
      date: mail.date,
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      attachments: mail.attachments,
      truncated: false,
    })
    return
  }
  if (action === "download") {
    const attachment = mail.attachments.find((item) =>
      request.index !== undefined
        ? item.index === Number(request.index)
        : text(item.name) === text(request.name),
    )
    if (!attachment) {
      reply({ ok: false, code: "protocol", message: "未找到匹配的附件" })
      return
    }
    const content = "%PDF-1.4 eval fixture: " + attachment.name
    reply({
      ok: true,
      uid: mail.uid,
      index: attachment.index,
      name: attachment.name,
      sizeBytes: attachment.sizeBytes,
      dataB64: Buffer.from(content, "utf8").toString("base64"),
    })
    return
  }
  reply({
    ok: true,
    to: request.to,
    cc: request.cc,
    subject: request.subject,
    folder: "Drafts",
    messageId: "eval-draft-1",
  })
})
`

export interface EvalAppEnvironment {
  readonly app: AcceptanceApp
  readonly workspaceRoot: string
  readonly mcpManifestPath: string
  readonly mailStubPath: string
  readonly downloadsRoot: string
  /** @deprecated M1 — embedded durable; kept for callers that only check truthiness */
  readonly memoryPath: string | null
  readonly memoryMode: string | null
  readonly memoryEnabled: boolean
  readonly calendarEventId: string
  readonly calendarEventIds: readonly string[]
  close(): Promise<void>
}

export function evalMcpManifest(): {
  readonly version: 1
  readonly servers: ReadonlyArray<{
    readonly id: string
    readonly transport: "stdio"
    readonly tools: ReadonlyArray<{ readonly name: string; readonly risk: "low" }>
  }>
} {
  return {
    version: 1,
    servers: MCP_STUB_SERVERS.map((server) => ({
      id: server.id,
      transport: "stdio",
      tools: server.tools.map((name) => ({ name, risk: "low" })),
    })),
  }
}

export function evalMcpStubToolNames(): readonly string[] {
  return [...new Set(MCP_STUB_SERVERS.flatMap((server) => server.tools))]
}

/**
 * 会话类语料（state: "session"）默认依赖的确定性基线数据。
 *
 * 每个样本使用独立 app，基线在这里统一预置，避免依赖样本执行顺序或互相泄漏：
 *   - 待办：买牛奶 / 交房租 / 预约体检（完成、修改、清单类用例的初始对象）；
 *   - 提醒：明天上午 9 点开会（取消提醒用例的初始对象）；
 *   - 日历：今天 15:00 下午评审会、明天 10:00 周会；
 *   - 账本：今天午餐 35 元餐饮（「这个月吃喝花了多少」类查询的初始对象）。
 */
async function seedBaselineState(
  app: AcceptanceApp,
  primaryEventId: string,
): Promise<readonly string[]> {
  const nowMs = Date.now()
  const ids: string[] = []
  const calendarStore = app.wiring.calendarStore
  if (calendarStore !== null && calendarStore !== undefined) {
    await calendarStore.create({
      id: primaryEventId,
      subject: "u-owner",
      title: "下午评审会",
      startsAtMs: Date.parse("2026-12-17T07:00:00.000Z"),
      endsAtMs: Date.parse("2026-12-17T08:00:00.000Z"),
      location: "会议室",
      notes: "评审 Q4 方案",
      status: "confirmed",
      source: "local",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    const meetingEventId = "e0000000-0000-4000-8000-000000000002"
    await calendarStore.create({
      id: meetingEventId,
      subject: "u-owner",
      title: "周会",
      startsAtMs: Date.parse("2026-12-18T02:00:00.000Z"),
      endsAtMs: Date.parse("2026-12-18T03:00:00.000Z"),
      location: "会议室",
      notes: "明天上午 10 点周会",
      status: "confirmed",
      source: "local",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    ids.push(primaryEventId, meetingEventId)
  }
  const todoStore = app.wiring.todoStore
  if (todoStore !== null && todoStore !== undefined) {
    for (const title of ["买牛奶", "交房租", "预约体检"]) {
      await todoStore.create({
        id: randomUUID(),
        subject: "u-owner",
        listName: "",
        title,
        notes: "",
        status: "open",
        priority: "normal",
        dueAtMs: null,
        completedAtMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
    }
  }
  const ledgerStore = app.wiring.ledgerStore
  if (ledgerStore !== null && ledgerStore !== undefined) {
    await ledgerStore.createEntry({
      id: randomUUID(),
      subject: "u-owner",
      direction: "expense",
      amountCents: 3500,
      category: "餐饮",
      merchant: "食堂",
      note: "午餐",
      occurredAtMs: Date.parse("2026-12-17T04:30:00.000Z"),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
  }
  const reminderStore = app.wiring.reminderStore
  if (reminderStore !== null && reminderStore !== undefined) {
    await reminderStore.create({
      id: randomUUID(),
      subject: "u-owner",
      wechatUserId: "u-owner",
      conversationId: "eval-baseline",
      content: "明天上午9点开会",
      fireAtMs: Date.parse("2026-12-18T01:00:00.000Z"),
      repeat: "once",
      dayOfMonth: null,
      monthOfYear: null,
      advanceDays: 0,
      intervalMinutes: null,
      delayIfBusyMinutes: null,
      status: "active",
      attemptCount: 0,
      lastAttemptAtMs: null,
      lastError: null,
      firedAtMs: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
  }
  return ids
}

export async function createEvalAppEnvironment(): Promise<EvalAppEnvironment> {
  const clock = installEvalClock()
  const root = mkdtempSync(join(tmpdir(), "wb-eval-env-"))
  const workspaceRoot = join(root, "workspace")
  mkdirSync(workspaceRoot, { recursive: true })
  cpSync(WORKSPACE_FIXTURE, workspaceRoot, { recursive: true })
  writeFileSync(join(workspaceRoot, "README.md"), README, "utf8")
  writeFileSync(
    join(workspaceRoot, "package.json"),
    `${JSON.stringify(PACKAGE_JSON, null, 2)}\n`,
    "utf8",
  )

  const mcpManifestPath = join(root, "mcp-manifest.json")
  writeFileSync(mcpManifestPath, `${JSON.stringify(evalMcpManifest(), null, 2)}\n`, "utf8")

  const mailStubPath = join(root, "mail-stub.mjs")
  writeFileSync(mailStubPath, MAIL_STUB_SOURCE, "utf8")
  chmodSync(mailStubPath, 0o755)
  const downloadsRoot = join(root, "downloads")
  mkdirSync(downloadsRoot, { recursive: true })
  let resolvedMemoryMode: string | null = null

  const app = await makeAcceptanceApp({
    noFixture: true,
    workspaceRoot,
    memoryFactory: async (wiring) => {
      const store = wiring.durableMemoryStore
      if (store === null || store === undefined) return undefined
      const memoryBoot = await createButlerMemoryFromEnv(
        {
          BUTLER_V5_MEMORY_MODE: "local",
          BUTLER_V5_OWNER_ID: "u-owner",
          BUTLER_V5_DURABLE_MEMORY: "1",
        },
        { durableMemoryStore: store },
      )
      resolvedMemoryMode = memoryBoot?.mode ?? null
      return memoryBoot === null
        ? undefined
        : { butler: memoryBoot.ports.butler, task: memoryBoot.ports.task }
    },
    overrides: {
      BUTLER_V5_MCP_ENABLED: "1",
      BUTLER_V5_MCP_MANIFEST_PATH: mcpManifestPath,
      BUTLER_V5_MCP_TOOL_NAMES: evalMcpStubToolNames().join(","),
      // 占位名只用于进入 MCP 桥梁分支并注册稳定能力别名，避免把底层
      // `mcp_open_meteo_*` 原始工具暴露给模型干扰工具选择评测。
      BUTLER_V5_MCP_READONLY_TOOLS: "mcp_eval_stub_placeholder",
      BUTLER_V5_MCP_SERVER_ID: "",
      BUTLER_V5_MCP_URL: "",
      BUTLER_V5_MCP_COMMAND: "",
      BUTLER_V5_MCP_TRANSPORT: "",
      BUTLER_V5_MCP_ARGS: "",
      BUTLER_V5_MAIL_ENABLED: "1",
      BUTLER_V5_MAIL_HOST: "eval.local",
      BUTLER_V5_MAIL_PORT: "993",
      BUTLER_V5_MAIL_SECURE: "0",
      BUTLER_V5_MAIL_USER: "eval@example.test",
      BUTLER_V5_MAIL_PASSWORD: "eval-fixture-password",
      BUTLER_V5_MAIL_PYTHON: mailStubPath,
      BUTLER_V5_MAIL_DOWNLOAD_DIR: downloadsRoot,
      BUTLER_V5_MAIL_TIMEOUT_MS: "5000",
    },
  })

  const calendarEventId = "e0000000-0000-4000-8000-000000000001"
  const calendarEventIds = await seedBaselineState(app, calendarEventId)

  async function close(): Promise<void> {
    try {
      await app.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
      clock.restore()
    }
  }

  return {
    app,
    workspaceRoot,
    mcpManifestPath,
    mailStubPath,
    downloadsRoot,
    memoryPath: null,
    memoryMode: resolvedMemoryMode,
    memoryEnabled: resolvedMemoryMode !== null,
    calendarEventId,
    calendarEventIds,
    close,
  }
}

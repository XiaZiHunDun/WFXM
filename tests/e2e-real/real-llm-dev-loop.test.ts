/**
 * 真实 LLM 开发闭环回归 — 委派任务 → 审批 → 执行。
 *
 * 与 `tests/e2e-demo`（脚本化 fixture）互补：本文件走 production wiring +
 * 真实模型，覆盖「管家决定委派任务层 → 任务层审批门控 → 沙箱执行 → 结果回流」。
 *
 * 默认跳过，避免 `pnpm test` 联网烧钱。显式开启：
 *
 *   pnpm test:e2e:real
 *
 * 需要 `.env` 里可用的模型 key（DEEPSEEK_API_KEY 等）。
 * 断言只锚定外部可观察结果：任务创建、审批暂停、写入内容、命令输出。
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { resolveTaskLayerPort } from "../../apps/api/src/task/layer.js"
import {
  makeAcceptanceApp,
  sendWechatMessage,
  type AcceptanceApp,
  type InboundResult,
} from "../acceptance/harness.js"

const ENABLED = process.env["BUTLER_V5_REAL_LLM_E2E"] === "1"

if (ENABLED) {
  try {
    process.loadEnvFile(join(process.cwd(), ".env"))
  } catch {
    // 没有 .env 时交给下方 key 检测跳过。
  }
}

const HAS_KEY = Boolean(
  process.env["DEEPSEEK_API_KEY"] ??
  process.env["MINIMAX_API_KEY"] ??
  process.env["MINIMAX_CN_API_KEY"] ??
  process.env["ANTHROPIC_API_KEY"],
)

const describeReal = ENABLED && HAS_KEY ? describe : describe.skip

type TaskPort = NonNullable<Awaited<ReturnType<typeof resolveTaskLayerPort>>>
type TaskRef = Awaited<ReturnType<TaskPort["status"]>>

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function getTaskPort(): Promise<TaskPort> {
  const port = await resolveTaskLayerPort()
  if (!port) throw new Error("任务层未注册（resolveTaskLayerPort 返回 null）")
  return port
}

async function waitForNewTask(
  port: TaskPort,
  before: ReadonlySet<string>,
  first: InboundResult,
  timeoutMs = 120_000,
): Promise<NonNullable<TaskRef>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const created = (await port.list()).find((ref) => !before.has(ref.taskId))
    if (created !== undefined) return created
    await sleep(1_000)
  }
  throw new Error(`等待任务创建超时；首轮回复：${first.reply ?? first.text}`)
}

async function waitForTaskState(
  port: TaskPort,
  taskId: string,
  accept: (status: NonNullable<TaskRef>["status"]) => boolean,
  timeoutMs = 120_000,
): Promise<NonNullable<TaskRef>> {
  const deadline = Date.now() + timeoutMs
  let last: TaskRef = null
  while (Date.now() < deadline) {
    last = await port.status(taskId)
    if (last !== null && accept(last.status)) return last
    await sleep(1_000)
  }
  throw new Error(
    `等待任务 ${taskId} 状态超时（最后状态：${last?.status ?? "unknown"}；错误：${last?.error ?? "无"}）`,
  )
}

function isTerminal(status: NonNullable<TaskRef>["status"]): boolean {
  return status === "idle" || status === "closed" || status === "failed"
}

describeReal("真实 LLM 开发闭环", () => {
  let app: AcceptanceApp

  beforeAll(async () => {
    // noFixture：不注入脚本化 LLM，走 pickLLMForRole 的真实模型分支。
    app = await makeAcceptanceApp({ noFixture: true })
  }, 240_000)

  afterAll(async () => {
    await app.close()
  })

  test("write：任务层委派写文件，审批后才落盘", { timeout: 240_000 }, async () => {
    const port = await getTaskPort()
    const before = new Set((await port.list()).map((ref) => ref.taskId))
    const target = join(app.workspaceRoot, "real-llm-check.txt")

    const first = await sendWechatMessage(app, {
      content:
        "请在工作区根目录创建文件，路径写 real-llm-check.txt，" +
        "内容只有一行：wfxm-real-llm-ok。不要创建其他文件，不要追问，写完后用一句话汇报。",
    })
    expect(first.status).toBeLessThan(300)

    const created = await waitForNewTask(port, before, first)
    // 写入属于副作用操作：任务层必须停在 paused 等待主人确认。
    const waiting = await waitForTaskState(
      port,
      created.taskId,
      (status) => status === "paused" || isTerminal(status),
    )
    expect(waiting.status, waiting.error ?? first.reply ?? first.text).toBe("paused")
    expect(existsSync(target)).toBe(false)

    const confirmed = await sendWechatMessage(app, {
      content: "确认",
      ...(first.conversationId !== undefined ? { conversationId: first.conversationId } : {}),
    })
    expect(confirmed.status).toBeLessThan(300)

    const done = await waitForTaskState(port, created.taskId, isTerminal)
    expect(done.status, done.error ?? confirmed.reply ?? confirmed.text).not.toBe("failed")
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, "utf8")).toContain("wfxm-real-llm-ok")
  })

  test("run_command：任务层执行命令，输出回流", { timeout: 240_000 }, async () => {
    const port = await getTaskPort()
    const before = new Set((await port.list()).map((ref) => ref.taskId))

    const first = await sendWechatMessage(app, {
      content:
        "请执行命令 node -e \"console.log('wfxm-run-ok')\"，" +
        "然后把命令输出原样贴给我。不要做别的事。",
    })
    expect(first.status).toBeLessThan(300)

    const created = await waitForNewTask(port, before, first)
    let state = await waitForTaskState(
      port,
      created.taskId,
      (status) => status === "paused" || isTerminal(status),
    )
    if (state.status === "paused") {
      // 若任务层在该路径也需要审批，同样走「确认」。
      const confirmed = await sendWechatMessage(app, {
        content: "确认",
        ...(first.conversationId !== undefined ? { conversationId: first.conversationId } : {}),
      })
      expect(confirmed.status).toBeLessThan(300)
      state = await waitForTaskState(port, created.taskId, isTerminal)
    }
    expect(state.status, state.error ?? first.reply ?? first.text).not.toBe("failed")
    expect(`${state.lastReply ?? ""}\n${first.reply ?? ""}`).toContain("wfxm-run-ok")
  })
})

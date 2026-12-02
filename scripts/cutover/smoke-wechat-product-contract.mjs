#!/usr/bin/env node
/**
 * T3: 产品契约 smoke（loopback，断言 trace/tool 链，不断言 LLM 措辞）。
 *
 * 覆盖当前 C 入口架构：开发模式下的写文件请求必须由 butler 主循环通过
 * `start_task` 交给任务层，主循环自身不得直接 `write_file`。
 * （Scheme B 的旧子代理链已在 Phase 9 移除。）
 *
 * Requires gateway with:
 *   BUTLER_V5_LLM_FIXTURE_DIR=config/llm-fixtures/wechat
 *   BUTLER_V5_PROJECT_ROOTS={"wechat":"<task workspace>"}
 */
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(scriptDir, "../..")
const defaultApi = "http://127.0.0.1:3000"
let api = defaultApi
const apiEq = process.argv.find((a) => a.startsWith("--api="))
if (apiEq) api = apiEq.slice("--api=".length)
const base = api.replace(/\/$/, "")
const fromUserId =
  (process.env.BUTLER_OWNER_WECHAT_ID ?? "").trim() || `product-contract-${Date.now()}`
const conversationId = `c-wechat-product-contract-${Date.now()}`
const fixtureDir =
  process.env.BUTLER_V5_LLM_FIXTURE_DIR ?? join(repoRoot, "config/llm-fixtures/wechat")
const inboundSecret = (process.env.BUTLER_V5_INBOUND_SHARED_SECRET ?? "").trim()

function fail(step, detail) {
  console.error(`product-contract FAIL [${step}]: ${detail}`)
  process.exit(1)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 任务层同一项目只允许一个在途任务；等上一轮 smoke 的任务结算后再创建。
 * healthz 的 runs.oldest_running_age_ms 为 null 表示没有 running run。
 */
async function waitForIdle(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/healthz`)
    if (!res.ok) fail("idle", `healthz ${res.status}`)
    const body = await res.json()
    if (body?.checks?.runs?.oldest_running_age_ms == null) return
    await sleep(500)
  }
  fail("idle", "project still has a running task after 30s")
}

async function inbound(content) {
  const headers = { "content-type": "application/json" }
  if (inboundSecret) headers["x-inbound-secret"] = inboundSecret
  const res = await fetch(`${base}/v1/wechat/inbound`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      apiVersion: "v1",
      fromUserId,
      content,
      messageId: `${conversationId}-${Date.now()}`,
      projectId: "wechat",
      conversationId,
    }),
  })
  const text = await res.text()
  if (!res.ok) fail("inbound", `${res.status} ${text}`)
  return JSON.parse(text)
}

async function main() {
  if (!process.env.BUTLER_V5_LLM_FIXTURE_DIR) {
    console.warn(
      "product-contract WARN: BUTLER_V5_LLM_FIXTURE_DIR unset — gateway should use live LLM (T4); CI expects fixture mode",
    )
  }

  if (!(await fetch(`${base}/healthz`)).ok) fail("healthz", "down")
  console.log("product-contract ok [healthz]")

  await inbound("开发模式")
  console.log("product-contract ok [dev-session]")

  const ping = await inbound("ping")
  if (Number(ping.meta?.toolCalls ?? 0) > 0) {
    fail("ping", `expected 0 toolCalls got ${ping.meta.toolCalls}`)
  }
  console.log("product-contract ok [ping]")

  await waitForIdle()
  const dev = await inbound("帮我写入 tmp-product-contract.txt 内容 contract-ok")
  const traces = (dev.meta?.traces ?? []).map((t) => String(t))
  if (traces.some((t) => t.startsWith("tool:write_file"))) {
    fail("task-delegate", `main loop must not write_file: ${JSON.stringify(traces)}`)
  }
  if (!traces.includes("tool:start_task:ok")) {
    fail(
      "task-delegate",
      `expected start_task trace: ${JSON.stringify(traces.slice(-8))} ` +
        "(check BUTLER_V5_PROJECT_ROOTS maps projectId=wechat; fixture 按调用序回放，" +
        "同一 gateway 重复运行请先重启)",
    )
  }
  console.log("product-contract ok [task-delegate]")

  console.log(`product-contract PASS (fixtureDir=${fixtureDir})`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

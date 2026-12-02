#!/usr/bin/env node
/**
 * Smoke: dev session + intake + optional fast verify (loopback, no iLink).
 *
 * For fast verify on gateway, set:
 *   BUTLER_V5_DEV_VERIFY_CMD='["pnpm","exec","vitest","run","apps/api/src/dev-quality-gate.test.ts"]'
 */
const defaultApi = "http://127.0.0.1:3000"
let api = defaultApi
const apiEq = process.argv.find((a) => a.startsWith("--api="))
if (apiEq) api = apiEq.slice("--api=".length)
const base = api.replace(/\/$/, "")
const fromUserId = `dev-smoke-${Date.now()}`
// D63/D72 FAIL-CLOSED auth: gateway may require x-inbound-secret.
const inboundSecret = (process.env["BUTLER_V5_INBOUND_SHARED_SECRET"] ?? "").trim()

function fail(step, detail) {
  console.error(`smoke FAIL [${step}]: ${detail}`)
  process.exit(1)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 同一项目只允许一个在途任务；等上一轮任务结算再触发新的门禁任务。 */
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

async function inbound(content, conversationId) {
  const headers = { "content-type": "application/json" }
  if (inboundSecret) headers["x-inbound-secret"] = inboundSecret
  const res = await fetch(`${base}/v1/wechat/inbound`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      apiVersion: "v1",
      fromUserId,
      content,
      messageId: `${fromUserId}-${Date.now()}`,
      projectId: "cmd-smoke",
      ...(conversationId ? { conversationId } : {}),
    }),
  })
  const text = await res.text()
  if (!res.ok) fail("inbound", `${res.status} ${text}`)
  return JSON.parse(text)
}

async function main() {
  if (!(await fetch(`${base}/healthz`)).ok) fail("healthz", "down")
  console.log("smoke ok [healthz]")

  const devMode = await inbound("开发模式")
  if (!String(devMode.reply).includes("开发模式")) fail("dev-session", devMode.reply)
  console.log("smoke ok [dev-session]")

  const status = await inbound("/状态")
  if (!String(status.reply).includes("当前项目")) fail("/状态", status.reply)
  console.log("smoke ok [/状态]")

  // ADR 2026-12-01：质量门禁归任务层，管家只创建门禁任务并异步汇总。
  await waitForIdle()
  const gate = await inbound("/验 surface-test")
  const gateReply = String(gate.reply)
  if (!gateReply.includes("门禁任务") && !gateReply.includes("已有任务")) fail("/验", gateReply)
  console.log(`smoke ok [/验]: ${gateReply.slice(0, 60)}`)

  console.log("smoke PASS (dev-tools baseline)")
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

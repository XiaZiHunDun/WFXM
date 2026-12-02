#!/usr/bin/env node
/**
 * Smoke: Task / Memory / Quality gate WeChat commands.
 */
const defaultApi = "http://127.0.0.1:3000"
let api = defaultApi
const apiEq = process.argv.find((a) => a.startsWith("--api="))
if (apiEq) api = apiEq.slice("--api=".length)
const base = api.replace(/\/$/, "")
const fromUserId = `cmd-smoke-${Date.now()}`
// D81 (audit #27 fix): when gateway has BUTLER_V5_INBOUND_SHARED_SECRET set
// (D63/D72 FAIL-CLOSED auth), propagate it as x-inbound-secret header so
// smoke can authenticate. Env unset = no header (backward-compat with
// pre-D63 prod gateway that skipped auth).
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
      messageId: `${fromUserId}-${Date.now()}`,
      // 独立项目：/验 会在任务层串行执行，避免与 product-contract 的 wechat 任务互相阻塞。
      projectId: "cmd-smoke",
    }),
  })
  const text = await res.text()
  if (!res.ok) fail("inbound", `${res.status} ${text}`)
  return JSON.parse(text)
}

async function main() {
  if (!(await fetch(`${base}/healthz`)).ok) fail("healthz", "down")
  console.log("smoke ok [healthz]")

  const remember = await inbound("/记住 smoke: Butler v5 微信命令验收标记")
  if (!String(remember.reply).includes("已记录候选记忆")) fail("/记住", remember.reply)
  console.log("smoke ok [/记住]")

  // Phase 6 起 `/记住` 只写入 candidate，必须显式确认后才出现在 `/记忆`。
  const confirm = await inbound("/确认记忆")
  if (!String(confirm.reply).includes("已确认记忆")) fail("/确认记忆", confirm.reply)
  console.log("smoke ok [/确认记忆]")

  const memories = await inbound("/记忆")
  if (!String(memories.reply).includes("验收标记")) fail("/记忆", memories.reply)
  console.log("smoke ok [/记忆]")

  const add = await inbound("/待办 新增 smoke 待办项 | 仅验收")
  if (!String(add.reply).includes("已添加待办")) fail("/待办 新增", add.reply)
  const taskToken = String(add.reply).match(/([0-9a-f]{8})/)?.[1]
  if (!taskToken) fail("/待办 新增/token", add.reply)
  console.log(`smoke ok [/待办 新增]: ${taskToken}`)

  const list = await inbound("/待办")
  if (!String(list.reply).includes(taskToken)) fail("/待办", list.reply)
  console.log("smoke ok [/待办]")

  const donePending = await inbound(`/完成 ${taskToken}`)
  if (!String(donePending.reply).includes("即将标记完成")) fail("/完成", donePending.reply)
  console.log("smoke ok [/完成]: pending confirmation")
  const done = await inbound(`/完成 ${taskToken} 确认`)
  if (!String(done.reply).includes("已标记完成")) fail("/完成 confirm", done.reply)
  console.log("smoke ok [/完成]: completed")

  // ADR 2026-12-01：质量门禁归任务层，管家只创建门禁任务并异步汇总。
  await waitForIdle()
  const gate = await inbound("/验 surface-test")
  const gateReply = String(gate.reply)
  // 已有在途门禁任务时，管家会提示稍后再试——同样证明请求已路由到任务层。
  if (!gateReply.includes("门禁任务") && !gateReply.includes("已有任务")) {
    fail("/验", gateReply)
  }
  console.log(`smoke ok [/验]: ${gateReply.slice(0, 60)}`)

  console.log("smoke PASS")
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

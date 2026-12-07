#!/usr/bin/env node
/**
 * 管家 v5 补充验收 runner（项目切换 / 媒体渲染 / 恢复与隔离）。
 *
 * 设计目标：把“看起来通过”换成“可重复、可截图、有机器可读证据的通过”。
 *
 * 用法（API 由本脚本负责启动与重启）：
 *   node scripts/acceptance/run.mjs \
 *     --scenarios docs/plans/active/ilink-console-acceptance-2026-12-03/scenarios.json \
 *     --out docs/plans/active/ilink-console-acceptance-2026-12-03 \
 *     [--only S1,S4] [--headful]
 *
 * 依赖环境变量（与 API 启动共用，脚本会把当前 env 透传给 API）：
 *   ACCEPT_API_CMD  JSON 数组，例如 '["node","--import","tsx","cli/src/index.ts","start"]'
 *   ACCEPT_API_CWD  可选，默认仓库根
 *   ACCEPT_API_LOG  可选，API stdout/stderr 落盘路径
 *   MOCK_URL        默认 http://127.0.0.1:9999
 *   API_URL         默认 http://127.0.0.1:3300
 *   ACCEPT_WORK_ROOT 默认 /tmp/butler-accept-20261203
 *   MOCK_FROM_USER  默认 wechat-mock-user
 *
 * 场景 JSON 结构：
 *   { id, title, priority, timeoutMs?, steps: [...], assert: [...] }
 *
 * 步骤：
 *   {"send": "文本", "waitMs": 180000}    发送并等待回复（静默 2.5s 视为完成）
 *   {"send": "文本", "msgId": "固定id"}   指定 msg_id（验证幂等）
 *   {"resetTimeline": true}               清空 mock 时间线
 *   {"writeFile": {"path": "...", "content": "..."}}
 *   {"exec": {"command": "...", "cwd": "..."}}
 *   {"restart": "api"}                    重启 API，等待 /health
 *   {"sleep": 2000}
 *   {"api": {"method": "POST", "path": "/v1/owner/...", "body": {}}}
 *
 * 断言：
 *   reply-contains / reply-not-contains / reply-matches
 *   reply-index-contains {index, value}
 *   active-project {value}
 *   file-exists {path} / file-content {path, contains|equals} / file-sha256 {path, equals}
 *   media-count {kind, expected}
 *   media-sha256 {index, equals|path}     卡片 SHA 与文件/给定值一致
 *   browser-image {minWidth}
 *   browser-media-count {testid, expected}
 *   browser-download-sha256 {expectedPath|equals, index}
 *   browser-audio-duration {min}
 *   api-json {path, jsonPath, equals|gte|length}
 *   api-status {path, status}
 *   log-contains {file, contains}
 *   exec {command, cwd, contains, code}
 */

import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync, execSync, spawn } from "node:child_process"
import net from "node:net"
import { fileURLToPath } from "node:url"
import { chromium } from "@playwright/test"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const cli = parseArgs(process.argv.slice(2))
const MOCK = (process.env["MOCK_URL"] ?? "http://127.0.0.1:9999").replace(/\/$/, "")
const API = (process.env["API_URL"] ?? "http://127.0.0.1:3300").replace(/\/$/, "")
const WORK_ROOT = (process.env["ACCEPT_WORK_ROOT"] ?? "/tmp/butler-accept-20261203").replace(
  /\/$/,
  "",
)
const PROJECT_STORE =
  process.env["BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE"] ??
  path.join(WORK_ROOT, "active-project.json")
const FROM_USER = process.env["MOCK_FROM_USER"] ?? "wechat-mock-user"
const API_CWD = process.env["ACCEPT_API_CWD"] ?? REPO_ROOT
const API_LOG = process.env["ACCEPT_API_LOG"] ?? path.join(WORK_ROOT, "api.log")
const API_KILL_PATTERN = process.env["ACCEPT_API_KILL_PATTERN"] ?? "cli/src/index.ts start"
const API_CMD = parseApiCmd(process.env["ACCEPT_API_CMD"])
const SCENARIOS_PATH =
  cli["scenarios"] ??
  path.join(REPO_ROOT, "docs/plans/active/ilink-console-acceptance-2026-12-03/scenarios.json")
const OUT_DIR =
  cli["out"] ?? path.join(REPO_ROOT, "docs/plans/active/ilink-console-acceptance-2026-12-03")
const ONLY = (cli["only"] ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
const HEADFUL = cli["headful"] === "true" || cli["headful"] === true
const SKIP_API = cli["skip-api"] === "true" || cli["skip-api"] === true

const TS = new Date().toISOString().replace(/[:.]/g, "-")
const ARTIFACT_ROOT = path.join(OUT_DIR, "artifacts")
const QUIET_MS = Number(process.env["ACCEPT_QUIET_MS"] ?? 2500)
const POLL_MS = 700

let browser = null
let page = null
let apiChild = null
let apiEnvOverrides = {}

main().catch(async (err) => {
  console.error("[acceptance] fatal:", err)
  await closeBrowser()
  process.exitCode = 1
})

async function main() {
  if (cli["aggregate"] === true) {
    const results = fs
      .readdirSync(ARTIFACT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(ARTIFACT_ROOT, d.name, "result.json"))
      .filter((f) => fs.existsSync(f))
      .map((f) => JSON.parse(fs.readFileSync(f, "utf8")))
      .sort((a, b) => String(a.id).localeCompare(String(b.id), "en", { numeric: true }))
    const reportPath = writeReport(results)
    console.log(`[acceptance] aggregated report: ${reportPath}`)
    return
  }
  if (!fs.existsSync(SCENARIOS_PATH)) {
    throw new Error(`scenarios not found: ${SCENARIOS_PATH}`)
  }
  const scenarios = JSON.parse(fs.readFileSync(SCENARIOS_PATH, "utf8"))
  if (!Array.isArray(scenarios)) throw new Error("scenarios file must be a JSON array")
  const selected = scenarios.filter((s) => ONLY.length === 0 || ONLY.includes(s.id))
  if (selected.length === 0) throw new Error(`no scenarios matched only=${ONLY.join(",")}`)

  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true })
  await assertMockUp()

  if (!SKIP_API) {
    await ensureApiUp()
  } else {
    console.log("[acceptance] --skip-api：假定 API 已由外部启动，重启类场景会标记 BLOCKED")
  }

  const results = []
  for (const scenario of selected) {
    const result = await runScenario(scenario)
    results.push(result)
    const icon = result.status === "PASS" ? "PASS" : result.status === "BLOCKED" ? "BLOCK" : "FAIL"
    console.log(`[acceptance] ${icon} ${result.id} ${result.title}`)
    if (result.status !== "PASS") {
      for (const a of result.assertions.filter((x) => !x.ok)) {
        console.log(`           - ${a.type}: ${a.detail}`)
      }
    }
  }

  await closeBrowser()
  await stopApi()
  const reportPath = writeReport(results)
  console.log(`[acceptance] report: ${reportPath}`)
  const failed = results.filter((r) => r.status === "FAIL").length
  const blocked = results.filter((r) => r.status === "BLOCKED").length
  console.log(
    `[acceptance] summary: pass=${results.length - failed - blocked} fail=${failed} blocked=${blocked}`,
  )
  if (failed > 0) process.exitCode = 2
}

// ---------------------------------------------------------------- scenarios

async function runScenario(scenario) {
  const started = Date.now()
  const artifactDir = path.join(ARTIFACT_ROOT, scenario.id)
  fs.mkdirSync(artifactDir, { recursive: true })
  const ctx = {
    id: scenario.id,
    artifactDir,
    replies: [],
    replyText: "",
    apiResponses: [],
    browserShots: 0,
  }
  const assertions = []
  let status = "PASS"
  let error = null

  try {
    for (const step of scenario.steps ?? []) {
      await runStep(step, ctx)
    }
    for (const assert of scenario.assert ?? []) {
      const outcome = await runAssertion(assert, ctx)
      assertions.push(outcome)
      if (!outcome.ok && outcome.blocked === true) status = "BLOCKED"
      else if (!outcome.ok && status === "PASS") status = "FAIL"
    }
  } catch (err) {
    status = "FAIL"
    error = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err)
  }

  const result = {
    id: scenario.id,
    title: scenario.title ?? "",
    priority: scenario.priority ?? "P0",
    status,
    elapsedMs: Date.now() - started,
    error,
    replies: ctx.replies.map((r) => ({
      input: r.input,
      texts: r.texts,
      media: r.media,
      timedOut: r.timedOut,
      elapsedMs: r.elapsedMs,
    })),
    assertions,
    apiResponses: ctx.apiResponses,
  }
  fs.writeFileSync(path.join(artifactDir, "result.json"), JSON.stringify(result, null, 2))
  return result
}

async function runStep(step, ctx) {
  if (typeof step.send === "string") {
    const out = await sendAndWait(step.send, {
      msgId: step.msgId,
      timeoutMs: Number(step.waitMs ?? 180_000),
    })
    ctx.replies.push(out)
    ctx.replyText = out.texts.join("\n")
    console.log(
      `           ${ctx.id} → ${JSON.stringify(step.send).slice(0, 70)} · ${out.texts.length} reply(s)${out.timedOut ? " (timeout)" : ""}`,
    )
    return
  }
  if (step.resetTimeline === true) {
    await postJson(`${MOCK}/admin/reset`, {})
    return
  }
  if (step.writeFile && typeof step.writeFile === "object") {
    const target = subst(step.writeFile.path)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, subst(step.writeFile.content ?? ""))
    return
  }
  if (step.exec && typeof step.exec === "object") {
    const cwd = subst(step.exec.cwd ?? WORK_ROOT)
    const out = execSync(step.exec.command, { cwd, encoding: "utf8", timeout: 120_000 })
    ctx.lastExec = out
    return
  }
  if (step.restart === "api") {
    if (SKIP_API || API_CMD === null) {
      throw blockedError("未配置 ACCEPT_API_CMD，无法重启 API")
    }
    if (step.env && typeof step.env === "object") {
      apiEnvOverrides = { ...apiEnvOverrides, ...step.env }
    }
    await restartApi()
    return
  }
  if (step.mockApi && typeof step.mockApi === "object") {
    const res = await callUrl(
      `${MOCK}${subst(step.mockApi.path)}`,
      step.mockApi.method ?? "POST",
      step.mockApi.body,
    )
    ctx.apiResponses.push({ req: step.mockApi, status: res.status, body: res.body, target: "mock" })
    return
  }
  if (step.awaitMedia && typeof step.awaitMedia === "object") {
    const spec = step.awaitMedia
    const kind = spec.kind
    const expected = Number(spec.count ?? 1)
    const timeoutMs = Number(spec.timeoutMs ?? 240_000)
    const started = Date.now()
    let deadline = started + timeoutMs
    let resent = false
    let filtered = []
    while (Date.now() < deadline) {
      const data = await getTimeline()
      const media = data.messages.filter((m) => m.media).map((m) => m.media)
      filtered = kind ? media.filter((m) => m.kind === kind) : media
      if (filtered.length >= expected) break
      if (!resent && spec.resend && Date.now() - started > timeoutMs / 2) {
        resent = true
        const out = await sendAndWait(subst(spec.resend), { timeoutMs: 120_000 })
        ctx.replies.push(out)
        ctx.replyText = out.texts.join("\n")
        deadline = Date.now() + timeoutMs / 2
      }
      await sleep(1000)
    }
    if (filtered.length < expected) {
      throw new Error(`等待媒体卡片超时：${kind ?? "any"} × ${expected}（实际 ${filtered.length}）`)
    }
    ctx.replies.push({
      input: `(await media ${kind ?? "any"} × ${expected})`,
      texts: [],
      media: filtered.slice(-expected),
      timedOut: false,
      elapsedMs: 0,
    })
    return
  }
  if (step.waitApiJson && typeof step.waitApiJson === "object") {
    const spec = step.waitApiJson
    let deadline = Date.now() + Number(spec.timeoutMs ?? 180_000)
    let resent = false
    let actual
    while (Date.now() < deadline) {
      const res = await callApi("GET", subst(spec.path))
      actual = getByPath(res.body, spec.jsonPath)
      if (spec.exists === true ? actual !== undefined && actual !== null : Boolean(actual)) return
      if (spec.gte !== undefined && Number(actual) >= Number(spec.gte)) return
      if (spec.equals !== undefined && JSON.stringify(actual) === JSON.stringify(spec.equals))
        return
      if (!resent && spec.resend && Date.now() > deadline - Number(spec.timeoutMs ?? 180_000) / 2) {
        resent = true
        const out = await sendAndWait(subst(spec.resend), { timeoutMs: 120_000 })
        ctx.replies.push(out)
        ctx.replyText = out.texts.join("\n")
        deadline = Date.now() + Number(spec.timeoutMs ?? 180_000) / 2
      }
      await sleep(2000)
    }
    throw new Error(
      `等待 API 条件超时：${spec.path} ${spec.jsonPath}（实际 ${JSON.stringify(actual)}）`,
    )
  }
  if (step.awaitTimelineRegex && typeof step.awaitTimelineRegex === "object") {
    const spec = step.awaitTimelineRegex
    const re = new RegExp(spec.pattern, spec.flags ?? "")
    const deadline = Date.now() + Number(spec.timeoutMs ?? 120_000)
    let hits = []
    while (Date.now() < deadline) {
      const data = await getTimeline()
      hits = data.messages
        .filter((m) => m.role === "assistant" && re.test(String(m.text ?? "")))
        .map((m) => m.text)
      if (hits.length > 0) break
      await sleep(1000)
    }
    if (hits.length === 0) {
      throw new Error(`等待时间线匹配 /${spec.pattern}/ 超时（${spec.timeoutMs ?? 120000}ms）`)
    }
    ctx.replies.push({
      input: `(await /${spec.pattern}/)`,
      texts: hits,
      media: [],
      timedOut: false,
      elapsedMs: 0,
    })
    ctx.replyText = hits.join("\n")
    return
  }
  if (step.awaitTimeline && typeof step.awaitTimeline === "object") {
    const spec = step.awaitTimeline
    const value = subst(spec.value)
    const timeoutMs = Number(spec.timeoutMs ?? 120_000)
    let texts
    try {
      texts = await waitTimelineContains(value, timeoutMs)
    } catch (err) {
      if (!spec.resend) throw err
      const retry = await sendAndWait(subst(spec.resend), { timeoutMs: 120_000 })
      ctx.replies.push(retry)
      texts = await waitTimelineContains(value, timeoutMs)
    }
    ctx.replies.push({
      input: `(await ${value})`,
      texts,
      media: [],
      timedOut: false,
      elapsedMs: 0,
    })
    ctx.replyText = texts.join("\n")
    return
  }
  if (step.approveUntilFile && typeof step.approveUntilFile === "object") {
    await approveUntilFile(step.approveUntilFile, ctx)
    return
  }
  if (step.waitFile && typeof step.waitFile === "object") {
    await waitFile(subst(step.waitFile.path), Number(step.waitFile.timeoutMs ?? 180_000))
    return
  }
  if (step.waitTimeline && typeof step.waitTimeline === "object") {
    await waitTimelineContains(
      subst(step.waitTimeline.value),
      Number(step.waitTimeline.timeoutMs ?? 120_000),
    )
    return
  }
  if (typeof step.sleep === "number") {
    await sleep(step.sleep)
    return
  }
  if (step.api && typeof step.api === "object") {
    const res = await callApi(step.api.method ?? "GET", subst(step.api.path), step.api.body)
    ctx.apiResponses.push({ req: step.api, status: res.status, body: res.body })
    return
  }
  if (step.browserScreenshot === true) {
    await screenshot(ctx)
    return
  }
  throw new Error(`unknown step: ${JSON.stringify(step)}`)
}

// ---------------------------------------------------------------- messaging

async function sendAndWait(content, { msgId, timeoutMs } = {}) {
  const before = await getTimeline()
  const beforeCount = before.messages.length
  const body = { content, from_user_id: FROM_USER }
  if (msgId) body.msg_id = msgId
  const pushed = await postJson(`${MOCK}/admin/push`, body)
  if (!pushed.ok) throw new Error(`push failed: ${JSON.stringify(pushed)}`)

  const started = Date.now()
  let lastSignature = ""
  let lastChangeAt = Date.now()
  let entries = []
  let timedOut = false

  while (Date.now() - started < timeoutMs) {
    await sleep(POLL_MS)
    const data = await getTimeline()
    entries = data.messages.slice(beforeCount)
    const assistant = entries.filter((e) => e.role === "assistant")
    const signature = assistant.map((e) => e.id).join("|")
    if (signature !== lastSignature) {
      lastSignature = signature
      lastChangeAt = Date.now()
    }
    if (assistant.length > 0 && Date.now() - lastChangeAt >= QUIET_MS) break
  }
  if (Date.now() - started >= timeoutMs) timedOut = true

  const assistant = entries.filter((e) => e.role === "assistant")
  return {
    input: content,
    texts: assistant.filter((e) => typeof e.text === "string" && e.text).map((e) => e.text),
    media: assistant.filter((e) => e.media).map((e) => e.media),
    entries: assistant,
    timedOut,
    elapsedMs: Date.now() - started,
  }
}

async function getTimeline() {
  const res = await fetch(`${MOCK}/admin/timeline`)
  if (!res.ok) throw new Error(`timeline ${res.status}`)
  return res.json()
}

/** 轮询文件出现（后台任务落盘的确定性证据）。 */
async function waitFile(file, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (fs.existsSync(file)) return
    await sleep(1000)
  }
  throw new Error(`等待文件出现超时：${file}（${timeoutMs}ms）`)
}

/** 轮询 mock 时间线，直到出现包含指定文本的 assistant 消息，返回匹配文本。 */
async function waitTimelineContains(value, timeoutMs) {
  const started = Date.now()
  let last = []
  while (Date.now() - started < timeoutMs) {
    const data = await getTimeline()
    const hits = data.messages.filter(
      (m) => m.role === "assistant" && typeof m.text === "string" && m.text.includes(value),
    )
    last = hits.map((m) => m.text)
    if (hits.length > 0) return last
    await sleep(1000)
  }
  throw new Error(
    `等待时间线出现「${value}」超时（${timeoutMs}ms）；最近回复：${truncate(last.join(" / "), 300)}`,
  )
}

/**
 * 处理「写文件需要审批」的任务：等文件出现；如果最后一条 assistant 消息是
 * 审批提示，就自动回复「确认」，直到文件出现或达到上限。
 */
async function approveUntilFile(spec, ctx) {
  const target = subst(spec.path)
  const promptNeedle = spec.promptContains ?? "回复「确认」继续"
  const max = Number(spec.max ?? 4)
  const retryMs = Number(spec.retryMs ?? 8000)
  const deadline = Date.now() + Number(spec.timeoutMs ?? 240_000)
  let approvals = 0
  let lastApprovalAt = 0
  while (Date.now() < deadline) {
    if (fs.existsSync(target)) return
    const data = await getTimeline()
    const assistant = data.messages.filter((m) => m.role === "assistant")
    // 审批提示可能早于最近一次项目切换（切换本身也会产生 assistant 消息），
    // 因此要在整段可见时间线里找提示，而不是只看最后一条。
    const timelineText = assistant.map((m) => (typeof m.text === "string" ? m.text : "")).join("\n")
    // 多个任务同时待确认时，运行时给出「确认 序号」列表；默认选第 1 个，
    // 处理完后再选下一个（剩余任务会重新编号为 1）。
    const numberedVisible = timelineText.includes("确认 序号")
    const promptVisible = timelineText.includes(promptNeedle) || numberedVisible
    // 首次只认明确的审批提示；已确认过一次后，允许间隔重试，覆盖
    // “提示先到、paused 状态后落库”的竞态。
    const canRetry = approvals > 0 && Date.now() - lastApprovalAt >= retryMs
    if ((promptVisible || canRetry) && approvals < max) {
      approvals += 1
      lastApprovalAt = Date.now()
      const out = await sendAndWait(numberedVisible ? "确认 1" : "确认", { timeoutMs: 60_000 })
      ctx.replies.push(out)
      ctx.replyText = out.texts.join("\n")
      continue
    }
    await sleep(1000)
  }
  if (!fs.existsSync(target)) {
    throw new Error(`approveUntilFile 超时：${target}（已确认 ${approvals} 次）`)
  }
}

// ---------------------------------------------------------------- assertions

async function runAssertion(assert, ctx) {
  const type = assert.type
  try {
    switch (type) {
      case "reply-contains":
        return check(
          type,
          ctx.replyText.includes(subst(assert.value)),
          `reply 不含「${assert.value}」`,
          {
            expected: assert.value,
            actual: truncate(ctx.replyText, 500),
          },
        )
      case "reply-not-contains":
        return check(
          type,
          !ctx.replyText.includes(subst(assert.value)),
          `reply 不应包含「${assert.value}」`,
          {
            expected: `not ${assert.value}`,
            actual: truncate(ctx.replyText, 500),
          },
        )
      case "reply-matches": {
        const re = new RegExp(assert.value, assert.flags ?? "")
        return check(type, re.test(ctx.replyText), `reply 不匹配 /${assert.value}/`, {
          expected: assert.value,
          actual: truncate(ctx.replyText, 500),
        })
      }
      case "reply-count": {
        const needle = subst(assert.value)
        const count = ctx.replyText.split(needle).length - 1
        const expected = Number(assert.expected ?? 1)
        return check(
          type,
          count === expected,
          `reply 中「${needle}」出现 ${count} 次，预期 ${expected}`,
          {
            expected,
            actual: count,
          },
        )
      }
      case "reply-index-contains": {
        const reply = ctx.replies[Number(assert.index ?? 0)]
        const text = reply ? reply.texts.join("\n") : ""
        const has = text.includes(subst(assert.value))
        const ok = assert.negate === true ? !has : has
        return check(
          type,
          ok,
          assert.negate === true
            ? `第 ${assert.index} 轮 reply 不应含「${assert.value}」`
            : `第 ${assert.index} 轮 reply 不含「${assert.value}」`,
          {
            expected: assert.negate === true ? `not ${assert.value}` : assert.value,
            actual: truncate(text, 500),
          },
        )
      }
      case "replies-empty": {
        const reply = ctx.replies[Number(assert.index ?? -1)]
        const count = reply ? reply.texts.length : -1
        return check(type, count === 0, `第 ${assert.index} 轮不应有回复，实际 ${count} 条`, {
          expected: 0,
          actual: count,
        })
      }
      case "timeline-contains": {
        const data = await getTimeline()
        const text = data.messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.text ?? "")
          .join("\n")
        return check(type, text.includes(subst(assert.value)), `时间线不含「${assert.value}」`, {
          expected: assert.value,
          actual: truncate(text, 500),
        })
      }
      case "active-project": {
        const active = readActiveProject()
        const state = await getJson(`${MOCK}/admin/state`)
        const ok = active === assert.value && (state.active_project ?? null) === assert.value
        return check(type, ok, `当前项目不是 ${assert.value}`, {
          expected: assert.value,
          actual: { store: active, mock: state.active_project },
        })
      }
      case "file-exists": {
        const target = subst(assert.path)
        const ok = fs.existsSync(target)
        return check(type, ok, `文件不存在：${target}`, { expected: target, actual: ok })
      }
      case "file-absent": {
        const target = subst(assert.path)
        const ok = !fs.existsSync(target)
        return check(type, ok, `文件不应存在：${target}`, {
          expected: `absent ${target}`,
          actual: ok,
        })
      }
      case "file-content": {
        const target = subst(assert.path)
        let actual = ""
        try {
          actual = fs.readFileSync(target, "utf8")
        } catch {
          actual = "(missing)"
        }
        const ok =
          assert.equals !== undefined
            ? actual === assert.equals
            : actual.includes(subst(assert.contains ?? ""))
        return check(type, ok, `文件内容不符：${target}`, {
          expected: assert.equals ?? `contains ${assert.contains}`,
          actual: truncate(actual, 300),
        })
      }
      case "file-sha256": {
        const target = subst(assert.path)
        let actual = ""
        try {
          actual = sha256File(target)
        } catch {
          actual = "(missing)"
        }
        const expected = assert.equals ?? sha256File(subst(assert.equalsPath))
        return check(type, actual === expected, `文件 SHA 不符：${target}`, { expected, actual })
      }
      case "media-count": {
        const kind = assert.kind
        const media = ctx.replies.flatMap((r) => r.media)
        const filtered = kind ? media.filter((m) => m.kind === kind) : media
        // 同一条卡片可能被「发送回复」和「awaitMedia」各观察一次，按内容去重。
        const unique = new Map()
        for (const m of filtered) {
          unique.set(m.sha256 || m.url || JSON.stringify(m), m)
        }
        const expected = Number(assert.expected ?? 1)
        return check(type, unique.size === expected, `媒体卡片数量不是 ${expected}`, {
          expected,
          actual: unique.size,
        })
      }
      case "media-filename-contains": {
        const media = ctx.replies.flatMap((r) => r.media)
        const needle = subst(assert.value)
        const ok = media.some((m) => String(m.fileName ?? "").includes(needle))
        return check(type, ok, `媒体文件名不含「${needle}」`, {
          expected: needle,
          actual: media.map((m) => m.fileName),
        })
      }
      case "media-min-size": {
        const media = ctx.replies.flatMap((r) => r.media)
        const expected = Number(assert.bytes ?? 1_000_000)
        const ok = media.some((m) => Number(m.size ?? 0) >= expected)
        return check(type, ok, `没有媒体达到 ${expected} 字节`, {
          expected: `>=${expected}`,
          actual: media.map((m) => m.size),
        })
      }
      case "media-sha256": {
        const media = ctx.replies.flatMap((r) => r.media)
        const item = media[Number(assert.index ?? 0)]
        const expected = assert.equals ?? (assert.path ? sha256File(subst(assert.path)) : "")
        const actual = item?.sha256 ?? ""
        return check(type, actual !== "" && actual === expected, "媒体卡片 SHA 与预期不一致", {
          expected,
          actual,
        })
      }
      case "browser-image": {
        const width = await browserImageWidth()
        const min = Number(assert.minWidth ?? 1)
        return check(type, width >= min, `图片未渲染（naturalWidth=${width}）`, {
          expected: `>=${min}`,
          actual: width,
        })
      }
      case "browser-media-count": {
        const count = await browserMediaCount(assert.testid)
        const expected = Number(assert.expected ?? 1)
        return check(type, count === expected, `控制台 ${assert.testid} 数量不是 ${expected}`, {
          expected,
          actual: count,
        })
      }
      case "browser-download-sha256": {
        const actual = await browserDownloadSha(Number(assert.index ?? -1))
        const media = ctx.replies.flatMap((r) => r.media)
        const cardSha = assert.equalsMedia === true ? (media.at(-1)?.sha256 ?? "") : ""
        const expected =
          assert.equals ??
          (cardSha || (assert.expectedPath ? sha256File(subst(assert.expectedPath)) : ""))
        return check(type, actual !== "" && actual === expected, "下载内容 SHA 与源文件不一致", {
          expected,
          actual,
        })
      }
      case "browser-audio-duration": {
        const duration = await browserAudioDuration()
        const min = Number(assert.min ?? 0.1)
        return check(type, duration >= min, `音频不可播放（duration=${duration}）`, {
          expected: `>=${min}`,
          actual: duration,
        })
      }
      case "api-json": {
        const res = await callApi("GET", subst(assert.path))
        const actual = getByPath(res.body, assert.jsonPath)
        let ok = false
        if (assert.equals !== undefined)
          ok = JSON.stringify(actual) === JSON.stringify(assert.equals)
        else if (assert.gte !== undefined) ok = Number(actual) >= Number(assert.gte)
        else if (assert.length !== undefined)
          ok = Array.isArray(actual) && actual.length === assert.length
        else ok = Boolean(actual)
        return check(type, ok, `API ${assert.path} ${assert.jsonPath} 不符合预期`, {
          expected: assert.equals ?? `gte ${assert.gte} / length ${assert.length}`,
          actual,
          status: res.status,
        })
      }
      case "api-status": {
        const res = await callApi(assert.method ?? "GET", subst(assert.path))
        return check(type, res.status === Number(assert.status), `HTTP 状态不是 ${assert.status}`, {
          expected: assert.status,
          actual: res.status,
        })
      }
      case "log-contains": {
        const file = subst(assert.file ?? API_LOG)
        let text = ""
        try {
          text = fs.readFileSync(file, "utf8")
        } catch {
          text = ""
        }
        return check(type, text.includes(assert.contains), `日志不含「${assert.contains}」`, {
          expected: assert.contains,
          actual: truncate(text.split("\n").slice(-20).join("\n"), 500),
        })
      }
      case "exec": {
        const out = execSync(assert.command, {
          cwd: subst(assert.cwd ?? WORK_ROOT),
          encoding: "utf8",
          timeout: 120_000,
        })
        const ok =
          assert.contains !== undefined ? out.includes(subst(assert.contains)) : out.length >= 0
        return check(type, ok, `命令输出不含「${assert.contains}」`, {
          expected: assert.contains,
          actual: truncate(out, 300),
        })
      }
      default:
        return {
          type,
          ok: false,
          detail: `未知断言类型：${type}`,
          expected: null,
          actual: null,
        }
    }
  } catch (err) {
    if (err instanceof BlockedError) {
      return { type, ok: false, blocked: true, detail: err.message }
    }
    return {
      type,
      ok: false,
      detail: `断言执行异常：${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function check(type, ok, detail, extra = {}) {
  return { type, ok, detail: ok ? "ok" : detail, ...extra }
}

// ---------------------------------------------------------------- browser

async function ensureBrowser() {
  if (page) return page
  browser = await chromium.launch({ headless: !HEADFUL })
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } })
  page = await context.newPage()
  await page.goto(MOCK, { waitUntil: "domcontentloaded" })
  await page.waitForSelector("#transcript", { timeout: 20_000 })
  return page
}

async function reloadConsole() {
  const p = await ensureBrowser()
  await p.goto(MOCK, { waitUntil: "domcontentloaded" })
  await p.waitForSelector("#transcript", { timeout: 20_000 })
  await sleep(800)
  return p
}

async function browserImageWidth() {
  const p = await reloadConsole()
  await p.waitForSelector('[data-testid="media-image"]', { timeout: 20_000 })
  const width = await p
    .locator('[data-testid="media-image"]')
    .last()
    .evaluate(async (img) => {
      if (img.complete && img.naturalWidth > 0) return img.naturalWidth
      await new Promise((resolve) => {
        img.addEventListener("load", resolve, { once: true })
        img.addEventListener("error", resolve, { once: true })
        setTimeout(resolve, 8000)
      })
      return img.naturalWidth
    })
  await screenshot({ id: "browser", artifactDir: path.join(ARTIFACT_ROOT, "browser") })
  return width
}

async function browserMediaCount(testid) {
  const p = await reloadConsole()
  return p.locator(`[data-testid="${testid}"]`).count()
}

async function browserDownloadSha(index) {
  const p = await reloadConsole()
  const links = p.locator('[data-testid="media-download"]')
  const count = await links.count()
  if (count === 0) return ""
  const target = index >= 0 && index < count ? index : count - 1
  const href = await links.nth(target).getAttribute("href")
  if (!href) return ""
  const url = href.startsWith("http") ? href : `${MOCK}${href}`
  const res = await fetch(url)
  if (!res.ok) return `http-${res.status}`
  const buf = Buffer.from(await res.arrayBuffer())
  await screenshot({ id: "browser", artifactDir: path.join(ARTIFACT_ROOT, "browser") })
  return crypto.createHash("sha256").update(buf).digest("hex")
}

async function browserAudioDuration() {
  const p = await reloadConsole()
  await p.waitForSelector('[data-testid="media-audio"]', { timeout: 20_000 })
  return p
    .locator('[data-testid="media-audio"]')
    .last()
    .evaluate(async (audio) => {
      if (audio.readyState >= 1 && Number.isFinite(audio.duration)) return audio.duration
      await new Promise((resolve) => {
        audio.addEventListener("loadedmetadata", resolve, { once: true })
        audio.addEventListener("error", resolve, { once: true })
        setTimeout(resolve, 15000)
      })
      return Number.isFinite(audio.duration) ? audio.duration : 0
    })
}

async function screenshot(ctx) {
  const p = await ensureBrowser()
  ctx.browserShots = (ctx.browserShots ?? 0) + 1
  await p.screenshot({
    path: path.join(ctx.artifactDir, `console-${ctx.browserShots}.png`),
    fullPage: true,
  })
}

async function closeBrowser() {
  if (browser) {
    await browser.close().catch(() => {})
    browser = null
    page = null
  }
}

// ---------------------------------------------------------------- api process

async function assertMockUp() {
  const res = await fetch(`${MOCK}/health`).catch(() => null)
  if (!res || !res.ok) throw new Error(`mock 未启动：${MOCK}/health`)
}

async function ensureApiUp() {
  if (API_CMD === null) throw new Error("缺少 ACCEPT_API_CMD，无法启动 API")
  const healthy = await apiHealthy()
  if (healthy) {
    console.log("[acceptance] API 已在运行，直接复用")
    return
  }
  spawnApi()
  await waitApiUp(120_000)
  console.log("[acceptance] API 已启动")
}

function spawnApi() {
  fs.mkdirSync(path.dirname(API_LOG), { recursive: true })
  const fd = fs.openSync(API_LOG, "a")
  apiChild = spawn(API_CMD[0], API_CMD.slice(1), {
    cwd: API_CWD,
    env: { ...process.env, ...apiEnvOverrides },
    stdio: ["ignore", fd, fd],
  })
  apiChild.on("exit", (code) => {
    console.log(`[acceptance] API exit code=${code}`)
  })
  fs.writeFileSync(path.join(WORK_ROOT, "api.pid"), String(apiChild.pid))
}

async function stopApi() {
  if (apiChild && apiChild.exitCode === null) {
    apiChild.kill("SIGTERM")
    await sleep(2000)
    if (apiChild.exitCode === null) apiChild.kill("SIGKILL")
  }
  try {
    execFileSync("pkill", ["-f", API_KILL_PATTERN], { stdio: "ignore" })
  } catch {
    /* 没有匹配进程时 pkill 返回非零 */
  }
  await waitPortsFree([3300, 3301], 15_000).catch(() => {})
}

async function restartApi() {
  console.log("[acceptance] restart API…")
  try {
    execFileSync("pkill", ["-f", API_KILL_PATTERN], { stdio: "ignore" })
  } catch {
    /* ignore */
  }
  if (apiChild && apiChild.exitCode === null) {
    apiChild.kill("SIGTERM")
    await sleep(3000)
    if (apiChild.exitCode === null) apiChild.kill("SIGKILL")
  }
  apiChild = null
  // 必须等端口真正释放，否则新进程会 EADDRINUSE 后退出，而旧进程仍占着端口。
  await waitPortsFree([3300, 3301], 30_000)
  spawnApi()
  await waitApiUp(180_000)
  console.log("[acceptance] API restarted")
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" })
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
    socket.setTimeout(1000, () => {
      socket.destroy()
      resolve(false)
    })
  })
}

async function waitPortsFree(ports, timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const busy = []
    for (const port of ports) {
      if (await portOpen(port)) busy.push(port)
    }
    if (busy.length === 0) return
    await sleep(500)
  }
  throw new Error(`端口未在 ${timeoutMs}ms 内释放：${ports.join(",")}`)
}

async function apiHealthy() {
  const res = await fetch(`${API}/health`).catch(() => null)
  return Boolean(res && res.ok)
}

async function waitApiUp(timeoutMs) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await apiHealthy()) {
      await sleep(1500)
      return
    }
    await sleep(500)
  }
  throw new Error(`API 在 ${timeoutMs}ms 内未就绪（日志：${API_LOG}）`)
}

// ---------------------------------------------------------------- helpers

async function callApi(method, p, body) {
  return callUrl(`${API}${p}`, method, body)
}

async function callUrl(url, method, body) {
  const init = { method, headers: {} }
  if (body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await fetch(url, init)
  const text = await res.text()
  let parsed = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* 保留文本 */
  }
  return { status: res.status, body: parsed }
}

async function getJson(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
  return res.json()
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  let parsed = text
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    /* 保留文本 */
  }
  return {
    ok: res.ok,
    status: res.status,
    ...(typeof parsed === "object" ? parsed : { text: parsed }),
  }
}

function readActiveProject() {
  try {
    const store = JSON.parse(fs.readFileSync(PROJECT_STORE, "utf8"))
    const value = store?.[FROM_USER]
    return typeof value === "string" && value.trim() ? value.trim() : null
  } catch {
    return null
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function getByPath(obj, dotted) {
  if (!dotted) return obj
  return String(dotted)
    .split(".")
    .reduce((acc, key) => (acc === null || acc === undefined ? undefined : acc[key]), obj)
}

function subst(input) {
  if (typeof input !== "string") return input
  return input
    .replaceAll("{{workRoot}}", WORK_ROOT)
    .replaceAll("{{alpha}}", path.join(WORK_ROOT, "alpha"))
    .replaceAll("{{beta}}", path.join(WORK_ROOT, "beta"))
}

function truncate(text, max) {
  const s = String(text ?? "")
  return s.length <= max ? s : `${s.slice(0, max)}…`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      out[key] = true
    } else {
      out[key] = next
      i += 1
    }
  }
  return out
}

function parseApiCmd(raw) {
  const text = (raw ?? "").trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : null
  } catch {
    return null
  }
}

class BlockedError extends Error {}
function blockedError(message) {
  return new BlockedError(message)
}

// ---------------------------------------------------------------- report

function writeReport(results) {
  const passed = results.filter((r) => r.status === "PASS").length
  const failed = results.filter((r) => r.status === "FAIL").length
  const blocked = results.filter((r) => r.status === "BLOCKED").length
  const lines = []
  lines.push(`# 补充验收执行报告（${TS}）`)
  lines.push("")
  lines.push(`- 场景目录：\`${SCENARIOS_PATH}\``)
  lines.push(`- mock：\`${MOCK}\``)
  lines.push(`- API：\`${API}\``)
  lines.push(`- 工作区：\`${WORK_ROOT}\``)
  lines.push(`- 汇总：PASS ${passed} · FAIL ${failed} · BLOCKED ${blocked}`)
  lines.push("")
  lines.push("## 结果矩阵")
  lines.push("")
  lines.push("| # | 场景 | 优先级 | 结果 | 耗时 |")
  lines.push("|---|---|---|---|---|")
  for (const r of results) {
    lines.push(
      `| ${r.id} | ${r.title} | ${r.priority} | ${r.status} | ${(r.elapsedMs / 1000).toFixed(1)}s |`,
    )
  }
  lines.push("")
  lines.push("## 明细")
  for (const r of results) {
    lines.push("")
    lines.push(`### ${r.id} ${r.title} — ${r.status}`)
    lines.push("")
    if (r.error) {
      lines.push("```")
      lines.push(truncate(r.error, 1500))
      lines.push("```")
      lines.push("")
    }
    for (const reply of r.replies) {
      lines.push(`- 输入：\`${truncate(reply.input, 120)}\``)
      lines.push(
        `  - 回复${reply.timedOut ? "（超时）" : ""}：${truncate(reply.texts.join(" / ") || "(无)", 400)}`,
      )
      for (const m of reply.media) {
        lines.push(`  - 媒体：${m.kind} ${m.fileName ?? ""} ${m.size ?? 0}B sha=${m.sha256 ?? "?"}`)
      }
    }
    if (r.assertions.length > 0) {
      lines.push("")
      lines.push("| 断言 | 结果 | 说明 | 预期 | 实际 |")
      lines.push("|---|---|---|---|---|")
      for (const a of r.assertions) {
        lines.push(
          `| ${a.type} | ${a.ok ? "PASS" : a.blocked ? "BLOCKED" : "FAIL"} | ${escapeCell(a.detail)} | ${escapeCell(truncate(JSON.stringify(a.expected ?? ""), 120))} | ${escapeCell(truncate(JSON.stringify(a.actual ?? ""), 160))} |`,
        )
      }
    }
    lines.push("")
    lines.push(`证据：\`artifacts/${r.id}/result.json\``)
  }
  const reportPath = path.join(OUT_DIR, `report-${TS}.md`)
  fs.writeFileSync(reportPath, `${lines.join("\n")}\n`)
  return reportPath
}

function escapeCell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ")
}

#!/usr/bin/env node
/**
 * 记忆 v1 隔离 mock iLink 验收（live-dialog lab）。
 *
 * 用生产 SQLite 的在线快照启动隔离网关 + iLink Mock，自动验证：
 * 1) 记住 -> 确认 -> 召回 -> /忘记 -> 不再召回
 * 2) 多项目候选/已确认列表与召回隔离
 * 3) 停止网关并重启后，确认/拒绝状态与项目隔离保持
 * 4) 模型超时/故障时，模糊“确认吧/不用了，删掉吧”不误确认、不误删候选
 *
 * 用法：
 *   node scripts/acceptance/live-dialog/memory-dialog.mjs \
 *     --deploy-dir /home/ailearn/wfxm-zero-rc15
 *
 * 绝不向生产 3010/3011 发送入站消息；默认结束后清理隔离目录（--keep 保留）。
 */
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const LAB_SCRIPT = join(REPO_ROOT, "scripts/acceptance/live-dialog/lab.mjs")
const HELP = `记忆 v1 隔离验收（mock iLink + SQLite 快照）

用法：node scripts/acceptance/live-dialog/memory-dialog.mjs [选项]

选项：
  --deploy-dir <dir>     部署目录（默认 WFXM_LIVE_DEPLOY_DIR / 仓库根）
  --config <file>        网关 config.yaml（默认 <deploy-dir>/config.yaml）
  --credentials <file>   网关 credentials.yaml（默认 <deploy-dir>/credentials.yaml）
  --source-sqlite <file> 作为起点的 SQLite（默认取 config server.sqlitePath）
  --user <id>            模拟微信用户/owner（默认取 config wechat.ownerId）
  --out <dir>            隔离产物根目录（默认 .scratch/memory-dialog）
  --api-port <port>      隔离网关 HTTP 端口（默认 3360）
  --ws-port <port>       隔离网关 WS 端口（默认 3361）
  --mock-port <port>     iLink Mock 端口（默认 9960）
  --keep                 结束后保留隔离目录（失败时始终保留）
  -h, --help             显示帮助

说明：
  - 先做 SQLite 在线 backup 快照，不读写生产库；端口与生产 3010 隔离；
  - 需要部署网关已配置真实模型凭据（与生产 config/credentials 一致）；
  - Node 建议 22.23.2+（旧 22.13 加载 better-sqlite3 会崩溃）。`

const argv = process.argv.slice(2)
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(HELP)
  process.exit(0)
}

function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

function hasFlag(name) {
  return argv.includes(`--${name}`)
}

function parsePort(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${name} 必须是 1-65535 的整数：${raw}`)
  }
  return value
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function fail(step, detail) {
  throw new Error(`[${step}] ${detail}`)
}

function assert(condition, step, detail) {
  if (!condition) fail(step, detail)
}

function assertIncludes(text, needle, step) {
  assert(text.includes(needle), step, `回复未包含「${needle}」：\n${text}`)
}

function assertNotIncludes(text, needle, step) {
  assert(!text.includes(needle), step, `回复不应包含「${needle}」：\n${text}`)
}

function expandHome(path) {
  const trimmed = path.trim()
  if (trimmed === "~") return homedir()
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2))
  return trimmed
}

function readConfigField(text, pattern, label) {
  const match = pattern.exec(text)
  if (!match) throw new Error(`配置缺少 ${label}`)
  return match[1].trim().replace(/^["']|["']$/g, "")
}

function providerFailureConfig(configText, hangUrl) {
  const lines = configText.split(/\r?\n/)
  let inProviders = false
  return lines
    .map((line) => {
      if (/^\S/.test(line)) inProviders = /^providers:\s*$/.test(line)
      if (inProviders && /^\s{4}baseUrl:\s*/.test(line)) {
        return line.replace(/^(\s{4}baseUrl:\s*).*$/, `$1${hangUrl}`)
      }
      return line
    })
    .join("\n")
}

function loadBetterSqlite3(deployDir) {
  const require = createRequire(import.meta.url)
  const vendor = join(deployDir, "current/vendor/better-sqlite3")
  if (existsSync(vendor)) return require(vendor)
  return require("better-sqlite3")
}

async function snapshotSqlite(deployDir, sourcePath, targetPath) {
  const Database = loadBetterSqlite3(deployDir)
  const source = new Database(sourcePath, { readonly: true })
  try {
    await source.backup(targetPath)
  } finally {
    source.close()
  }
}

async function getJson(url, timeoutMs = 5000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    const text = await response.text()
    let body = null
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    return { ok: response.ok, status: response.status, body }
  } finally {
    clearTimeout(timer)
  }
}

async function postJson(url, body, timeoutMs = 10000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    })
    const text = await response.text()
    return { ok: response.ok, status: response.status, body: text }
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(check, timeoutMs, intervalMs = 400, abort = () => false) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (abort()) return null
    try {
      const value = await check()
      if (value) return value
    } catch {
      // keep waiting
    }
    await sleep(intervalMs)
  }
  return null
}

function startLab({
  deployDir,
  configPath,
  credentialsPath,
  outRoot,
  user,
  apiPort,
  wsPort,
  mockPort,
  projectSpec,
  env,
}) {
  const args = [
    LAB_SCRIPT,
    "--deploy-dir",
    deployDir,
    "--out",
    outRoot,
    "--config",
    configPath,
    "--credentials",
    credentialsPath,
    "--user",
    user,
    "--api-port",
    String(apiPort),
    "--ws-port",
    String(wsPort),
    "--mock-port",
    String(mockPort),
    "--project",
    projectSpec,
  ]
  const logPath = join(dirname(outRoot), `${basename(outRoot)}-${apiPort}.log`)
  writeFileSync(logPath, "", "utf8")
  const logStream = []
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const append = (chunk) => {
    const text = chunk.toString()
    appendFileSync(logPath, text)
    logStream.push(text)
    if (logStream.length > 400) logStream.shift()
  }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  child.tail = () => logStream.join("").slice(-4000)
  const infoPath = join(outRoot, "info.json")
  return { child, logPath, infoPath, logLines: logStream }
}

async function waitLabReady(lab, timeoutMs = 60000) {
  const ready = await waitFor(
    () => {
      if (lab.child.exitCode !== null) return false
      if (!existsSync(lab.infoPath)) return false
      try {
        const info = JSON.parse(readFileSync(lab.infoPath, "utf8"))
        return info.gatewayPid ? info : null
      } catch {
        return null
      }
    },
    timeoutMs,
    500,
    () => lab.child.exitCode !== null,
  )
  if (!ready) {
    await stopProcess(lab.child)
    fail("lab", `隔离网关未就绪（exit=${lab.child.exitCode}）：\n${lab.child.tail()}`)
  }
  return ready
}

async function stopProcess(child, graceMs = 4000) {
  if (!child || child.exitCode !== null) return
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit))
  child.kill("SIGTERM")
  const done = await Promise.race([exited.then(() => true), sleep(graceMs).then(() => false)])
  if (!done) {
    child.kill("SIGKILL")
    await Promise.race([exited, sleep(1500)])
  }
}

async function stopLab(lab) {
  if (!lab?.child) return
  await stopProcess(lab.child)
}

async function timeline(info) {
  const response = await getJson(`${info.mockBaseUrl}/admin/timeline`)
  if (!response.ok || typeof response.body !== "object" || response.body === null) {
    throw new Error(`mock timeline failed: ${response.status}`)
  }
  return Array.isArray(response.body.messages) ? response.body.messages : []
}

async function pushUser(info, text) {
  const response = await postJson(`${info.mockBaseUrl}/admin/push`, {
    from_user_id: info.user,
    content: text,
  })
  if (!response.ok) throw new Error(`mock push failed: ${response.status} ${response.body}`)
}

async function say(info, message, { timeoutMs = 90000, settleMs = 1300 } = {}) {
  const before = await timeline(info)
  const assistant = (messages) =>
    messages.filter((item) => item.role === "assistant" && item.to === info.user)
  const seen = new Set(assistant(before).map((item) => item.id))
  await pushUser(info, message)
  const startedAt = Date.now()
  let lastChange = 0
  const fresh = []
  while (Date.now() - startedAt < timeoutMs) {
    let messages
    try {
      messages = await timeline(info)
    } catch {
      await sleep(500)
      continue
    }
    for (const item of assistant(messages)) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      fresh.push(item.text ?? "")
      lastChange = Date.now()
    }
    if (fresh.length > 0 && Date.now() - lastChange >= settleMs) {
      return { text: fresh.join("\n"), messages: fresh }
    }
    await sleep(400)
  }
  fail("say", `等待回复超时（${timeoutMs}ms）：${message}\n已收到：${fresh.join("\n") || "（无）"}`)
}

function shortIdFromReply(reply, label) {
  const match = /[（(]([0-9a-f]{8})[）)]/.exec(reply)
  if (!match) fail("shortId", `回复未包含短编号（${label}）：\n${reply}`)
  return match[1]
}

async function listMemories(info, status) {
  const response = await getJson(
    `${info.apiBaseUrl}/v1/owner/memories?subject=${encodeURIComponent(info.user)}&status=${status}&limit=100`,
  )
  assert(response.ok, "memories-api", `list status=${status} HTTP ${response.status}`)
  return Array.isArray(response.body?.items) ? response.body.items : []
}

async function findMemory(info, status, contentPart) {
  const items = await listMemories(info, status)
  return items.find((item) => String(item.content ?? "").includes(contentPart)) ?? null
}

async function waitNewMemory(info, status, beforeIds, pattern, label, timeoutMs = 20000) {
  const hit = await waitFor(
    async () => {
      const items = await listMemories(info, status)
      return (
        items.find((item) => !beforeIds.has(item.id) && pattern.test(String(item.content ?? ""))) ??
        null
      )
    },
    timeoutMs,
    500,
  )
  assert(hit !== null, "human", `未产生预期记忆（${label}，status=${status}）`)
  return hit
}

async function waitMemoryByIdStatus(info, status, id, label, timeoutMs = 15000) {
  const hit = await waitFor(
    async () => {
      const items = await listMemories(info, status)
      return items.find((item) => item.id === id) ?? null
    },
    timeoutMs,
    500,
  )
  assert(
    hit !== null,
    "human",
    `记忆状态未达预期（${label}，id=${id.slice(0, 8)}，status=${status}）`,
  )
  return hit
}

async function waitMemoryStatus(info, status, contentPart, expectPresent, timeoutMs = 12000) {
  const ok = await waitFor(
    async () => {
      const hit = await findMemory(info, status, contentPart)
      return expectPresent ? hit !== null : hit === null
    },
    timeoutMs,
    400,
  )
  assert(
    ok,
    "memory-status",
    `记忆状态未达预期：status=${status} content~${contentPart} expectPresent=${expectPresent}`,
  )
}

async function runCoreScenario(info, stamp) {
  const step = "core"
  const token = `青柠-${stamp}`
  const created = await say(info, `记住：记忆验收 ${stamp} 的首选饮料是${token}。`)
  assertIncludes(created.text, "已记录候选记忆", step)
  const id1 = shortIdFromReply(created.text, "remember")
  await waitMemoryStatus(info, "candidate", token, true)

  const confirmed = await say(info, `/确认记忆 ${id1}`)
  assertIncludes(confirmed.text, `已确认记忆 ${id1}`, step)
  await waitMemoryStatus(info, "confirmed", token, true)

  const listed = await say(info, "/记忆")
  assertIncludes(listed.text, token, step)

  const recalled = await say(info, `记忆验收 ${stamp} 的首选饮料是什么？`)
  assertIncludes(recalled.text, token, step)

  const forgot = await say(info, `/忘记 ${id1}`)
  assertIncludes(forgot.text, `已忘记记忆 ${id1}`, step)
  await waitMemoryStatus(info, "rejected", token, true)

  const listedAfter = await say(info, "/记忆")
  assertNotIncludes(listedAfter.text, token, step)

  const recalledAfter = await say(info, `记忆验收 ${stamp} 的首选饮料是什么？`)
  assertNotIncludes(recalledAfter.text, token, step)
  console.log("PASS [1] 记住/确认/召回/忘记/停止召回")
}

async function runHumanScenario(info, stamp) {
  const step = "human"
  const beforePrefIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))

  await say(info, "以后给我讲方案的时候，先给结论再用三点说明，别写长篇大论。")
  const pref = await waitNewMemory(
    info,
    "candidate",
    beforePrefIds,
    /三点说明|先给结论|长篇/u,
    "自然偏好候选",
  )

  await say(info, "好，照这个来，确认吧。")
  await waitMemoryByIdStatus(info, "confirmed", pref.id, "自然确认偏好")

  const beforeCorrectionIds = new Set(
    (await listMemories(info, "candidate")).map((item) => item.id),
  )
  const correctedReply = await say(
    info,
    "刚才那条偏好不对，改成：先给一句话结论，再列两点，不要超过两点。",
  )
  assert(correctedReply.text.length > 0, step, "自然纠错没有回复")
  const corrected = await waitNewMemory(
    info,
    "candidate",
    beforeCorrectionIds,
    /一句话结论|两点/u,
    "自然纠错候选",
  )
  await say(info, "确认吧。")
  await waitMemoryByIdStatus(info, "confirmed", corrected.id, "自然确认纠错")
  await waitMemoryByIdStatus(info, "superseded", pref.id, "旧偏好被取代")
  const recalledCorrection = await say(info, "以后给我讲方案时，你想让我怎么讲？")
  assert(
    recalledCorrection.text.includes("一句话结论") || recalledCorrection.text.includes("两点"),
    step,
    `纠错后召回未体现新偏好：\n${recalledCorrection.text}`,
  )

  const beforeRejectIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))
  await say(info, "另外，以后周报直接发聊天文字就行，不用做成文件。")
  const weekly = await waitNewMemory(info, "candidate", beforeRejectIds, /周报/u, "周报偏好候选")
  await say(info, "算了，刚才那条周报的偏好不用了，删掉吧。")
  await waitMemoryByIdStatus(info, "rejected", weekly.id, "自然删除周报候选")
  const listedAfterReject = await say(info, "/记忆")
  assertNotIncludes(listedAfterReject.text, "周报", step)

  const beforeDupIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))
  await say(info, "对了，以后讲方案记得先给一句话结论，再列两点。")
  await sleep(2500)
  const duplicateCandidates = (await listMemories(info, "candidate")).filter(
    (item) => !beforeDupIds.has(item.id),
  )
  assert(
    duplicateCandidates.length === 0,
    step,
    `重复自然表达产生了新候选：\n${duplicateCandidates
      .map((item) => String(item.content ?? ""))
      .join("\n---\n")}`,
  )

  const switched = await say(info, "切换到 灵文1号")
  assert(/灵文|LingWen/u.test(switched.text), step, `自然切换灵文失败：\n${switched.text}`)
  const switchedBack = await say(info, "切回 WFXM")
  assert(/WFXM/u.test(switchedBack.text), step, `自然切回 WFXM 失败：\n${switchedBack.text}`)

  console.log(
    `PASS [6] 人类对话：自然偏好/模糊确认/自然纠错取代/自然删除/重复去重/自然切换（stamp=${stamp}）`,
  )
}

async function runHumanEdgeScenario(info, stamp) {
  const step = "human-edge"
  const beforeChatIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))
  await say(info, "今天午饭吃了牛肉面，这个不用记。")
  await say(info, "临时验证码 839201，只是随口提一下，别记住。")
  await sleep(2000)
  const chatCandidates = (await listMemories(info, "candidate")).filter(
    (item) => !beforeChatIds.has(item.id),
  )
  assert(
    chatCandidates.length === 0,
    step,
    `普通聊天/明确不记的信息被写成候选：\n${chatCandidates
      .map((item) => String(item.content ?? ""))
      .join("\n---\n")}`,
  )

  const beforePendingIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))
  await say(info, "以后回复我时，先列待办清单，再补充说明。")
  const pending = await waitNewMemory(
    info,
    "candidate",
    beforePendingIds,
    /待办|清单/u,
    "待办偏好候选",
  )
  await say(info, "等等，我先想想，先别确认。")
  await sleep(1500)
  await waitMemoryByIdStatus(info, "candidate", pending.id, "犹豫期间保持候选")
  await say(info, "算了，这个也不用记了，删掉吧。")
  await waitMemoryByIdStatus(info, "rejected", pending.id, "自然删除待办候选")

  const naturalList = await say(info, "你现在记得我哪些表达偏好？")
  assert(
    /一句话结论|两点/u.test(naturalList.text),
    step,
    `自然询问已确认偏好未召回：\n${naturalList.text}`,
  )

  const beforeDrinkIds = new Set((await listMemories(info, "candidate")).map((item) => item.id))
  await say(info, `以后推荐饮品时可以优先考虑乌龙茶-${stamp}。`)
  const tempDrink = await waitNewMemory(
    info,
    "candidate",
    beforeDrinkIds,
    /乌龙茶/u,
    "临时饮品候选",
  )
  await say(info, "确认吧。")
  await waitMemoryByIdStatus(info, "confirmed", tempDrink.id, "确认临时饮品偏好")
  const forgetReply = await say(info, "把我刚才确认的乌龙茶偏好忘掉吧。")
  await sleep(1500)
  const stillConfirmed = await waitFor(
    async () => {
      const items = await listMemories(info, "confirmed")
      return items.find((item) => item.id === tempDrink.id) ?? null
    },
    2000,
    300,
  )
  if (stillConfirmed !== null) {
    assert(
      /\/忘记|短编号|编号/u.test(forgetReply.text),
      step,
      `自然忘记已确认偏好未给出明确 /忘记 指引：\n${forgetReply.text}`,
    )
    const cleaned = await say(info, `/忘记 ${tempDrink.id.slice(0, 8)}`)
    assertIncludes(cleaned.text, "已忘记", step)
    await waitMemoryByIdStatus(info, "rejected", tempDrink.id, "显式 /忘记 清理临时偏好")
  }
  const afterDrinkForget = await say(info, "推荐饮品时优先考虑什么？")
  assertNotIncludes(afterDrinkForget.text, `乌龙茶-${stamp}`, step)
  console.log(
    `PASS [7] 人类边界：普通聊天/明确不记不落库/犹豫不确认/自然删除/自然询问偏好/自然忘记引导（stamp=${stamp}）`,
  )
}

async function runProjectIsolationScenario(info, stamp) {
  const step = "isolation"
  const wechatPendingToken = `琥珀-${stamp}`
  const wechatConfirmedToken = `翡翠-${stamp}`
  const lingwenConfirmedToken = `紫罗兰-${stamp}`
  const lingwenPendingToken = `紫罗兰L2-${stamp}`

  const wcPending = await say(info, `记住：WFXM 专属事实 ${stamp} 的口令是${wechatPendingToken}。`)
  assertIncludes(wcPending.text, "已记录候选记忆", step)
  const wcPendingId = shortIdFromReply(wcPending.text, "wechat pending")

  const wcConfirmed = await say(
    info,
    `记住：WFXM 专属事实 ${stamp} 的口令是${wechatConfirmedToken}。`,
  )
  assertIncludes(wcConfirmed.text, "已记录候选记忆", step)
  const wcConfirmedId = shortIdFromReply(wcConfirmed.text, "wechat confirmed")
  const wcConfirm = await say(info, `/确认记忆 ${wcConfirmedId}`)
  assertIncludes(wcConfirm.text, `已确认记忆 ${wcConfirmedId}`, step)
  await waitMemoryStatus(info, "confirmed", wechatConfirmedToken, true)

  const switchedToLingwen = await say(info, "/切换 LingWen1")
  assertIncludes(switchedToLingwen.text, "灵文", step)

  const lwCandidates = await say(info, "/记忆候选")
  assertNotIncludes(lwCandidates.text, wechatPendingToken, step)
  const lwMemory = await say(info, "/记忆")
  assertNotIncludes(lwMemory.text, wechatConfirmedToken, step)
  const lwRecall = await say(info, `WFXM 专属事实 ${stamp} 的口令是什么？`)
  assertNotIncludes(lwRecall.text, wechatConfirmedToken, step)

  const lwConfirmed = await say(
    info,
    `记住：灵文专属事实 ${stamp} 的口令是${lingwenConfirmedToken}。`,
  )
  assertIncludes(lwConfirmed.text, "已记录候选记忆", step)
  const lwConfirmedId = shortIdFromReply(lwConfirmed.text, "lingwen confirmed")
  const lwConfirmReply = await say(info, `/确认记忆 ${lwConfirmedId}`)
  assertIncludes(lwConfirmReply.text, `已确认记忆 ${lwConfirmedId}`, step)

  const lwPending = await say(info, `记住：灵文待审候选 ${stamp} 是${lingwenPendingToken}。`)
  assertIncludes(lwPending.text, "已记录候选记忆", step)
  const lwPendingId = shortIdFromReply(lwPending.text, "lingwen pending")
  await waitMemoryStatus(info, "confirmed", lingwenConfirmedToken, true)
  await waitMemoryStatus(info, "candidate", lingwenPendingToken, true)

  const switchedToWfxm = await say(info, "/切换 WFXM")
  assertIncludes(switchedToWfxm.text, "WFXM", step)

  const wfxmMemory = await say(info, "/记忆")
  assertIncludes(wfxmMemory.text, wechatConfirmedToken, step)
  assertNotIncludes(wfxmMemory.text, lingwenConfirmedToken, step)
  const wfxmCandidates = await say(info, "/记忆候选")
  assertIncludes(wfxmCandidates.text, wechatPendingToken, step)
  assertNotIncludes(wfxmCandidates.text, lingwenPendingToken, step)
  const wfxmRecall = await say(info, `灵文专属事实 ${stamp} 的口令是什么？`)
  assertNotIncludes(wfxmRecall.text, lingwenConfirmedToken, step)
  console.log("PASS [2] 多项目候选/已确认/召回隔离")
  return {
    wechatPendingToken,
    wechatConfirmedToken,
    lingwenConfirmedToken,
    lingwenPendingToken,
    wcPendingId,
    wcConfirmedId,
    lwConfirmedId,
    lwPendingId,
  }
}

function assertSessionHistoryRedacted(deployDir, dbPath, stamp, token) {
  const Database = loadBetterSqlite3(deployDir)
  const db = new Database(dbPath, { readonly: true })
  try {
    const rows = db.prepare("SELECT messages, summary FROM butler_sessions").all()
    const blob = JSON.stringify(rows)
    assert(
      blob.includes(`记忆验收 ${stamp} 的首选饮料是什么`),
      "forget-session",
      "未找到隔离会话记录，无法确认会话历史脱敏",
    )
    assert(!blob.includes(token), "forget-session", `当前会话历史/摘要仍包含已忘记口令 ${token}`)
  } finally {
    db.close()
  }
}

function readSessionSummaries(deployDir, dbPath) {
  const Database = loadBetterSqlite3(deployDir)
  const db = new Database(dbPath, { readonly: true })
  try {
    return JSON.stringify(db.prepare("SELECT conversation_id, summary FROM butler_sessions").all())
  } finally {
    db.close()
  }
}

async function waitSessionSummariesChanged(deployDir, dbPath, before, timeoutMs = 30000) {
  const changed = await waitFor(
    () => {
      const current = readSessionSummaries(deployDir, dbPath)
      return current !== before ? current : null
    },
    timeoutMs,
    1000,
  )
  assert(changed !== null, "intake-noise", "等待会话摘要投影超时，无法确认 intake 噪音")
  await sleep(1500)
}

async function assertNoIntakeNoise(info, baselineCandidateIds, markers, stamp) {
  const step = "intake-noise"
  await sleep(1800)
  const candidates = await listMemories(info, "candidate")
  const fresh = candidates.filter((item) => !baselineCandidateIds.has(item.id))
  const contentOf = (item) => String(item.content ?? "")
  const unexpected = fresh.filter(
    (item) =>
      !contentOf(item).includes(markers.wechatPendingToken) &&
      !contentOf(item).includes(markers.lingwenPendingToken),
  )
  assert(
    unexpected.length === 0,
    step,
    `LLM intake 产生了额外候选：\n${unexpected.map((item) => contentOf(item)).join("\n---\n")}`,
  )
  const receipts = fresh.filter((item) =>
    /回复[「"']?\/确认记忆|已记录候选记忆|已确认记忆|已丢弃候选记忆/u.test(contentOf(item)),
  )
  assert(
    receipts.length === 0,
    step,
    `LLM intake 把命令回执写成了候选：\n${receipts.map((item) => contentOf(item)).join("\n---\n")}`,
  )
  const resurrected = fresh.filter((item) => contentOf(item).includes(`青柠-${stamp}`))
  assert(
    resurrected.length === 0,
    step,
    `/忘记 的事实被 intake 复活：\n${resurrected.map((item) => contentOf(item)).join("\n---\n")}`,
  )
  console.log("PASS [5] LLM intake 无命令回执/已确认复述/已忘记复活噪音")
}

async function runRestartScenario(info, stamp, markers) {
  const step = "restart"
  const wfxmMemory = await say(info, "/记忆")
  assertIncludes(wfxmMemory.text, markers.wechatConfirmedToken, step)
  assertNotIncludes(wfxmMemory.text, markers.lingwenConfirmedToken, step)

  const wfxmCandidates = await say(info, "/记忆候选")
  assertIncludes(wfxmCandidates.text, markers.wechatPendingToken, step)
  assertNotIncludes(wfxmCandidates.text, markers.lingwenPendingToken, step)

  const switched = await say(info, "/切换 LingWen1")
  assertIncludes(switched.text, "灵文", step)
  const lwMemory = await say(info, "/记忆")
  assertIncludes(lwMemory.text, markers.lingwenConfirmedToken, step)
  assertNotIncludes(lwMemory.text, markers.wechatConfirmedToken, step)
  const lwCandidates = await say(info, "/记忆候选")
  assertIncludes(lwCandidates.text, markers.lingwenPendingToken, step)
  assertNotIncludes(lwCandidates.text, markers.wechatPendingToken, step)

  const forgotten = await say(info, `记忆验收 ${stamp} 的首选饮料是什么？`)
  assertNotIncludes(forgotten.text, `青柠-${stamp}`, step)
  console.log("PASS [3] 网关重启后状态与项目隔离持久化")
}

async function runFailureScenario(lab, stamp) {
  const step = "degradation"
  const token = `黑曜-${stamp}`
  const created = await say(lab.info, `记住：故障降级验收 ${stamp} 的代号是${token}。`)
  assertIncludes(created.text, "已记录候选记忆", step)
  const id = shortIdFromReply(created.text, "failure candidate")
  await waitMemoryStatus(lab.info, "candidate", token, true)

  const ambiguousConfirm = await say(lab.info, "确认吧")
  assertNotIncludes(ambiguousConfirm.text, "已确认记忆", step)
  assert(
    /问题编号：IN-[A-Z0-9]+|这一步没成功|模型/.test(ambiguousConfirm.text),
    step,
    `模型故障时确认回复未体现可读降级：\n${ambiguousConfirm.text}`,
  )
  await waitMemoryStatus(lab.info, "candidate", token, true)

  const ambiguousReject = await say(lab.info, "不用了，删掉吧。")
  assertNotIncludes(ambiguousReject.text, "已丢弃候选记忆", step)
  assert(
    /问题编号：IN-[A-Z0-9]+|这一步没成功|模型/.test(ambiguousReject.text),
    step,
    `模型故障时删除回复未体现可读降级：\n${ambiguousReject.text}`,
  )
  await waitMemoryStatus(lab.info, "candidate", token, true)
  console.log(`PASS [4] 模型超时降级不误确认/误删（候选 ${id} 保持 candidate）`)
}

async function waitPortsFree(apiPort, mockPort, timeoutMs = 15000) {
  const ok = await waitFor(
    async () => {
      const api = await getJson(`http://127.0.0.1:${apiPort}/health`, 1200).catch(() => null)
      const mock = await getJson(`http://127.0.0.1:${mockPort}/admin/timeline`, 1200).catch(
        () => null,
      )
      return !api?.ok && !mock?.ok
    },
    timeoutMs,
    500,
  )
  if (!ok) throw new Error("隔离端口未释放，可能残留旧 lab 进程")
}

async function main() {
  const deployDir = resolve(
    flag(
      "deploy-dir",
      process.env["WFXM_LIVE_DEPLOY_DIR"] ?? process.env["WFXM_HUMAN_SIM_DEPLOY_DIR"] ?? REPO_ROOT,
    ),
  )
  const configPath = resolve(flag("config", join(deployDir, "config.yaml")))
  const credentialsPath = resolve(flag("credentials", join(deployDir, "credentials.yaml")))
  const outRoot = resolve(
    flag("out", process.env["WFXM_MEMORY_DIALOG_OUT"] ?? join(REPO_ROOT, ".scratch/memory-dialog")),
  )
  const apiPort = parsePort(flag("api-port", process.env["WFXM_LIVE_API_PORT"]), "--api-port", 3360)
  const wsPort = parsePort(flag("ws-port", process.env["WFXM_LIVE_WS_PORT"]), "--ws-port", 3361)
  const mockPort = parsePort(
    flag("mock-port", process.env["WFXM_LIVE_MOCK_PORT"]),
    "--mock-port",
    9960,
  )
  const keep = hasFlag("keep")

  if (
    !existsSync(join(deployDir, "current/index.js")) &&
    !existsSync(join(deployDir, "cli/dist/index.js"))
  ) {
    throw new Error(`部署目录缺少网关产物：${deployDir}`)
  }
  if (!existsSync(configPath)) throw new Error(`找不到配置文件：${configPath}`)
  if (!existsSync(credentialsPath)) throw new Error(`找不到凭据文件：${credentialsPath}`)
  const configText = readFileSync(configPath, "utf8")
  const sourceSqlite = resolve(
    expandHome(
      flag(
        "source-sqlite",
        readConfigField(configText, /^\s*sqlitePath:\s*(.+?)\s*$/m, "server.sqlitePath"),
      ),
    ),
  )
  if (!existsSync(sourceSqlite)) throw new Error(`找不到 SQLite 文件：${sourceSqlite}`)
  if (resolve(sourceSqlite) === resolve(join(outRoot, "data/v5.sqlite"))) {
    throw new Error("--out 不能指向生产数据目录")
  }
  const user = flag(
    "user",
    readConfigField(configText, /^\s*ownerId:\s*(.+?)\s*$/m, "wechat.ownerId"),
  )
  if (!user) throw new Error("缺少 --user / wechat.ownerId")

  mkdirSync(outRoot, { recursive: true })
  for (const dir of ["lab-1", "lab-2", "lab-failure", "data", "data-failure", "projects"]) {
    rmSync(join(outRoot, dir), { recursive: true, force: true })
  }
  mkdirSync(join(outRoot, "data"), { recursive: true })
  mkdirSync(join(outRoot, "data-failure"), { recursive: true })
  mkdirSync(join(outRoot, "projects/lingwen/docs"), { recursive: true })
  writeFileSync(join(outRoot, "projects/lingwen/docs/STATUS.md"), "# LingWen acceptance fixture\n")

  const successDb = join(outRoot, "data/v5.sqlite")
  const failureDb = join(outRoot, "data-failure/v5.sqlite")
  await snapshotSqlite(deployDir, sourceSqlite, successDb)
  await snapshotSqlite(deployDir, sourceSqlite, failureDb)

  const isolatedConfig = configText.replace(/^(\s*sqlitePath:\s*).*$/m, `$1${successDb}`)
  const isolatedConfigPath = join(outRoot, "config.yaml")
  writeFileSync(isolatedConfigPath, isolatedConfig, "utf8")
  const failureConfigPath = join(outRoot, "config-failure.yaml")

  const projectSpec = `LingWen1,灵文1号=${join(outRoot, "projects/lingwen")}:灵文:docs/STATUS.md`
  const stamp = `${Date.now().toString(36)}`
  let lab
  let failureLab
  let hangServer
  let keepArtifacts = keep

  const stopFailureLab = async () => {
    if (failureLab) {
      await stopLab(failureLab)
      failureLab = null
    }
    if (hangServer) {
      hangServer.closeAllConnections?.()
      await new Promise((resolveClose) => hangServer.close(resolveClose))
      hangServer = null
    }
  }

  try {
    lab = startLab({
      deployDir,
      configPath: isolatedConfigPath,
      credentialsPath,
      outRoot: join(outRoot, "lab-1"),
      user,
      apiPort,
      wsPort,
      mockPort,
      projectSpec,
      env: {},
    })
    const info = await waitLabReady(lab)
    const health = await getJson(`${info.apiBaseUrl}/health`)
    assert(health.ok, "health", `隔离网关 health 失败：${health.status}`)
    console.log(
      `[memory-dialog] ready api=${info.apiBaseUrl} version=${health.body?.version ?? "?"}`,
    )
    const baselineCandidateIds = new Set(
      (await listMemories(info, "candidate")).map((item) => item.id),
    )
    const summaryBefore = readSessionSummaries(deployDir, successDb)

    await runCoreScenario(info, stamp)
    assertSessionHistoryRedacted(deployDir, successDb, stamp, `青柠-${stamp}`)
    await runHumanScenario(info, stamp)
    await runHumanEdgeScenario(info, stamp)
    const markers = await runProjectIsolationScenario(info, stamp)
    await waitSessionSummariesChanged(deployDir, successDb, summaryBefore)
    await assertNoIntakeNoise(info, baselineCandidateIds, markers, stamp)
    const postSummaryRecall = await say(info, "总结一下，我现在讲方案偏好是什么？")
    assert(
      /一句话结论|两点/u.test(postSummaryRecall.text),
      "human-edge",
      `摘要投影后召回已确认偏好失败：\n${postSummaryRecall.text}`,
    )
    console.log("PASS [8] 摘要投影后仍可召回已确认偏好")

    await stopLab(lab)
    lab = null
    await waitPortsFree(apiPort, mockPort)

    lab = startLab({
      deployDir,
      configPath: isolatedConfigPath,
      credentialsPath,
      outRoot: join(outRoot, "lab-2"),
      user,
      apiPort,
      wsPort,
      mockPort,
      projectSpec,
      env: {},
    })
    const restartedInfo = await waitLabReady(lab)
    const restartedHealth = await getJson(`${restartedInfo.apiBaseUrl}/health`)
    assert(restartedHealth.ok, "restart-health", `重启后 health 失败：${restartedHealth.status}`)
    await runRestartScenario(restartedInfo, stamp, markers)
    await assertNoIntakeNoise(restartedInfo, baselineCandidateIds, markers, stamp)
    await stopLab(lab)
    lab = null
    await waitPortsFree(apiPort, mockPort)

    hangServer = createServer(() => {})
    await new Promise((resolveListen) => hangServer.listen(0, "127.0.0.1", resolveListen))
    const hangPort = hangServer.address().port
    writeFileSync(
      failureConfigPath,
      providerFailureConfig(
        isolatedConfig.replace(successDb, failureDb),
        `http://127.0.0.1:${hangPort}`,
      ),
      "utf8",
    )
    failureLab = startLab({
      deployDir,
      configPath: failureConfigPath,
      credentialsPath,
      outRoot: join(outRoot, "lab-failure"),
      user,
      apiPort,
      wsPort,
      mockPort,
      projectSpec,
      env: { BUTLER_V5_LLM_TIMEOUT_MS: "1500" },
    })
    const failureInfo = await waitLabReady(failureLab)
    failureLab.info = failureInfo
    const failureHealth = await getJson(`${failureInfo.apiBaseUrl}/health`)
    assert(failureHealth.ok, "failure-health", `降级 lab health 失败：${failureHealth.status}`)
    await runFailureScenario(failureLab, stamp)

    console.log("memory-dialog acceptance PASS")
  } catch (error) {
    keepArtifacts = true
    console.error(
      `memory-dialog acceptance FAIL: ${error instanceof Error ? error.message : error}`,
    )
    if (lab?.child?.tail?.()) console.error(`--- lab log tail ---\n${lab.child.tail()}`)
    if (failureLab?.child?.tail?.()) {
      console.error(`--- failure lab log tail ---\n${failureLab.child.tail()}`)
    }
    process.exitCode = 1
  } finally {
    await stopLab(lab)
    await stopFailureLab()
    await waitPortsFree(apiPort, mockPort).catch(() => undefined)
    if (keepArtifacts) {
      console.log(`[memory-dialog] 已保留隔离产物：${outRoot}`)
    } else {
      rmSync(outRoot, { recursive: true, force: true })
    }
  }
  if (process.exitCode === 1) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

#!/usr/bin/env node
/**
 * 长对话连续性/逻辑性隔离验收（live-dialog lab，默认 100 轮）。
 *
 * 用生产 SQLite 的在线快照启动隔离网关 + iLink Mock，验证：
 * - 长期已确认记忆在百轮内持续稳定召回；
 * - 最近对话事实、指代/列表修改、可变状态在窗口内保持一致；
 * - 重启网关后仍能继续并保持状态；
 * - 每轮回复非空、中文正常、无 prompt/JSON 泄漏、无连续重复退化；
 * - 周期性指令/算术探针与“不知道就直说”诚实探针；
 * - 全程无异常候选记忆、摘要/会话窗口不越界。
 *
 * 绝不向生产 3010/3011 发送入站消息；默认结束后清理隔离目录（--keep 保留）。
 */
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  runDeniedWriteTask,
  runSlugifyTask,
  setupFixtureRepo,
  snapshotFiles,
} from "./dev-support.mjs"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const LAB_SCRIPT = join(REPO_ROOT, "scripts/acceptance/live-dialog/lab.mjs")
const HELP = `长对话连续性隔离验收（mock iLink + SQLite 快照，默认 100 轮）

用法：node scripts/acceptance/live-dialog/long-dialog.mjs [选项]

选项：
  --deploy-dir <dir>     部署目录（默认 WFXM_LIVE_DEPLOY_DIR / 仓库根）
  --config <file>        网关 config.yaml（默认 <deploy-dir>/config.yaml）
  --credentials <file>   网关 credentials.yaml（默认 <deploy-dir>/credentials.yaml）
  --source-sqlite <file> 作为起点的 SQLite（默认取 config server.sqlitePath）
  --user <id>            模拟微信用户/owner（默认取 config wechat.ownerId）
  --out <dir>            隔离产物根目录（默认 .scratch/long-dialog）
  --api-port <port>      隔离网关 HTTP 端口（默认 3370）
  --ws-port <port>       隔离网关 WS 端口（默认 3371）
  --mock-port <port>     iLink Mock 端口（默认 9970）
  --turns <n>            总轮数（默认 100）
  --scenario <name>      chat（默认）/ mixed（100 轮+开发任务与审批拒绝）/ dev（转 dev-dialog.mjs）
  --model-provider <id>  仅隔离配置覆盖 model.plan/exec provider
  --model-model <id>     仅隔离配置覆盖 model.plan/exec model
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

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function fail(step, detail) {
  throw new Error(`[${step}] ${detail}`)
}

function assert(condition, step, detail) {
  if (!condition) fail(step, detail)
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

function overrideModelConfig(text, provider, model) {
  if (!provider && !model) return text
  const lines = text.split("\n")
  let inModel = false
  let inRole = null
  return lines
    .map((line) => {
      if (/^model:\s*$/u.test(line)) {
        inModel = true
        inRole = null
        return line
      }
      if (inModel && /^\S/u.test(line)) {
        inModel = false
        inRole = null
        return line
      }
      if (inModel) {
        const role = /^  (plan|exec):/u.exec(line)
        if (role) {
          inRole = role[1]
          return line
        }
        if (inRole && /^\s{4}provider:/u.test(line)) {
          return provider ? line.replace(/provider:.*/u, `provider: ${provider}`) : line
        }
        if (inRole && /^\s{4}model:/u.test(line)) {
          return model ? line.replace(/model:.*/u, `model: ${model}`) : line
        }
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

async function waitFor(check, timeoutMs, intervalMs = 300, abort = () => false) {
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
  ]
  const logPath = join(dirname(outRoot), `${basename(outRoot)}-${apiPort}.log`)
  writeFileSync(logPath, "", "utf8")
  const logStream = []
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env },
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
  return { child, logPath, infoPath: join(outRoot, "info.json"), logLines: logStream }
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

async function waitPortsFree(apiPort, mockPort, timeoutMs = 15000) {
  const ok = await waitFor(
    async () => {
      const api = await getJson(`http://127.0.0.1:${apiPort}/health`, 1000).catch(() => null)
      const mock = await getJson(`http://127.0.0.1:${mockPort}/admin/timeline`, 1000).catch(
        () => null,
      )
      return !api?.ok && !mock?.ok
    },
    timeoutMs,
    500,
  )
  if (!ok) throw new Error("隔离端口未释放，可能残留旧 lab 进程")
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

async function say(info, message, { timeoutMs = 90000, settleMs = 800 } = {}) {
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
      await sleep(300)
      continue
    }
    for (const item of assistant(messages)) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      fresh.push(item.text ?? "")
      lastChange = Date.now()
    }
    if (fresh.length > 0 && Date.now() - lastChange >= settleMs) {
      return {
        text: fresh.join("\n"),
        messages: fresh,
        elapsedMs: Date.now() - startedAt,
      }
    }
    await sleep(250)
  }
  fail("say", `等待回复超时（${timeoutMs}ms）：${message}\n已收到：${fresh.join("\n") || "（无）"}`)
}

async function listMemories(info, status) {
  const response = await getJson(
    `${info.apiBaseUrl}/v1/owner/memories?subject=${encodeURIComponent(info.user)}&status=${status}&limit=100`,
  )
  assert(response.ok, "memories-api", `list status=${status} HTTP ${response.status}`)
  return Array.isArray(response.body?.items) ? response.body.items : []
}

function shortIdFromReply(reply, label) {
  const match = /[（(]([0-9a-f]{8})[）)]/.exec(reply)
  if (!match) fail("shortId", `回复未包含短编号（${label}）：\n${reply}`)
  return match[1]
}

async function waitMemoryStatus(info, status, contentPart, expectPresent, timeoutMs = 15000) {
  const ok = await waitFor(
    async () => {
      const items = await listMemories(info, status)
      const hit = items.some((item) => String(item.content ?? "").includes(contentPart))
      return expectPresent ? hit : !hit
    },
    timeoutMs,
    400,
  )
  assert(ok, "memory-status", `等待记忆状态失败：${contentPart} status=${status}`)
}

const LEAK_RE =
  /\[object Object\]|"summary"\s*:|"proposals"\s*:|MEMORY_LLM_INTAKE|系统提示词|\[此前对话摘要\]|PROMPT_SECTION|S[0-5]\s*预算/u

const FILLERS = [
  "工作节奏很快时，脑子怎么快速缓一缓？",
  "帮我推荐一部轻松的纪录片吧。",
  "番茄炒蛋怎么做比较下饭？",
  "降温天出门一般怎么穿比较合适？",
  "你觉得整理书桌最有效的一步是什么？",
  "泡一杯热茶再做事，一般有什么好处？",
  "什么简单的睡前习惯比较放松？",
  "周末去公园散步，什么时段人少又舒服？",
  "如果要读一本短篇散文集，你会推荐什么方向？",
  "橘猫为什么看起来总是很胖？",
  "有人写东西时总追求一次完美，通常怎么缓解？",
  "简单说说咖啡和茶在提神上的区别吧。",
  "想把房间收拾得清爽一点，先从哪里开始？",
  "出门旅行两天，轻装出行一般带什么？",
  "下雨天适合做点什么让心情不闷？",
  "你觉得每天记三件小事有用吗？",
  "水杯放桌面什么位置不容易碰倒？",
  "有什么三分钟就能完成的放松方法吗？",
  "手机通知太多时，一般怎么减少干扰？",
  "说到做饭，最简单的快手菜有哪些？",
  "你平时怎么判断一件衣服该不该留下？",
  "给我一个让桌面少一点线材的小技巧。",
  "云层很厚的时候，一般多久会下雨？",
  "如果想坚持每天散步二十分钟，怎么开始比较好？",
  "简单解释一下为什么早上的阳光让人清醒。",
  "睡前阅读半小时，一般怎么安排比较合适？",
  "面包和米饭哪种更适合当早餐主食？",
  "用一个词形容一天的状态，你会选什么？",
  "如果房间只能留三样东西，你会选哪三样？",
  "想让日常节奏慢一点，有什么提醒自己的办法？",
]

function createTracker() {
  return {
    turn: 0,
    latencies: [],
    replies: [],
    checks: 0,
    lastReplies: [],
  }
}

async function turnSay(info, tracker, content, opts = {}) {
  tracker.turn += 1
  const turn = tracker.turn
  const reply = await say(info, content, {
    timeoutMs: opts.timeoutMs ?? 90000,
    settleMs: opts.settleMs ?? 700,
  })
  const text = reply.text.trim()
  const label = opts.label ?? `turn-${turn}`
  assert(text.length > 0, label, `第 ${turn} 轮回复为空`)
  assert(text.length <= 4000, label, `第 ${turn} 轮回复过长（${text.length} 字）`)
  assert(!LEAK_RE.test(text), label, `第 ${turn} 轮回复泄漏内部内容：\n${text}`)
  if (opts.requireChinese !== false) {
    assert(/\p{Script=Han}/u.test(text), label, `第 ${turn} 轮回复缺少中文：\n${text}`)
  }
  const normalized = text.replace(/\s+/gu, "")
  tracker.lastReplies.push(normalized)
  if (tracker.lastReplies.length > 3) tracker.lastReplies.shift()
  assert(
    !(tracker.lastReplies.length === 3 && new Set(tracker.lastReplies).size === 1),
    label,
    `第 ${turn} 轮出现连续三次相同回复退化：\n${text}`,
  )
  if (opts.expect) {
    const ok =
      typeof opts.expect === "function"
        ? opts.expect(text)
        : opts.expect instanceof RegExp
          ? opts.expect.test(text)
          : text.includes(opts.expect)
    assert(ok, label, `第 ${turn} 轮断言失败（${label}）：\n${text}`)
    tracker.checks += 1
  }
  if (opts.mustNot?.length) {
    for (const pattern of opts.mustNot) {
      const ok = pattern instanceof RegExp ? !pattern.test(text) : !text.includes(pattern)
      assert(ok, label, `第 ${turn} 轮不应出现旧/错误内容（${label}）：\n${text}`)
    }
  }
  tracker.latencies.push(reply.elapsedMs)
  tracker.replies.push({ turn, content, text, label })
  if (turn % 10 === 0) {
    const avg = Math.round(
      tracker.latencies.reduce((total, value) => total + value, 0) / tracker.latencies.length,
    )
    console.log(`[long-dialog] turn ${turn}/${opts.totalTurns ?? 100} avg=${avg}ms`)
  }
  return text
}

async function runLongConversation({ info, tracker, stamp, totalTurns, scenario = "chat" }) {
  const factToken = `星澜-${stamp}`
  const stateToken = (letter) => `排期-${stamp}-${letter}`
  const ping = (n) => `PING-${stamp}-${String(n).padStart(2, "0")}`
  let restartRequested = false

  // 1-4：确定性建立两条长期已确认记忆（长期偏好 + 长期事实）
  const prefCandidate = await turnSay(
    info,
    tracker,
    "/记住：长期验收的讲方案偏好是先给一句话结论，再列两点，不要超过两点。",
    { label: "anchor-pref-create" },
  )
  const prefId = shortIdFromReply(prefCandidate, "anchor preference")
  await turnSay(info, tracker, `/确认记忆 ${prefId}`, { label: "anchor-pref-confirm" })
  await waitMemoryStatus(info, "confirmed", "先给一句话结论", true)
  const factCandidate = await turnSay(
    info,
    tracker,
    `/记住：长期验收口令是${factToken}，只用于连续性验证。`,
    { label: "anchor-fact-create" },
  )
  const factId = shortIdFromReply(factCandidate, "anchor fact")
  await turnSay(info, tracker, `/确认记忆 ${factId}`, { label: "anchor-fact-confirm" })
  await waitMemoryStatus(info, "confirmed", factToken, true)

  const special = (turn) => {
    const plan = new Map()

    // 近窗口事实 + 指代/列表修改
    plan.set(5, { content: "我今天午饭吃了番茄炒蛋。" })
    plan.set(7, { content: "我刚才说午饭吃了什么？", expect: /番茄炒蛋/u, label: "recent-lunch" })
    plan.set(8, {
      content: `请只回复：${ping(8)}`,
      expect: ping(8),
      requireChinese: false,
      label: "probe-ping-8",
    })
    plan.set(11, {
      content: "以后讲方案时，你打算按什么表达偏好来？",
      expect: /一句话结论|两点/u,
      label: "anchor-pref-recall",
    })
    plan.set(15, { content: "我在考虑买三样东西：台灯、键盘、水杯。" })
    plan.set(16, { content: "第二个不要了，换成鼠标。" })
    plan.set(17, {
      content: "现在这三样东西变成什么了？",
      expect: (text) => text.includes("鼠标") && /水杯|台灯/u.test(text),
      label: "reference-list",
    })
    plan.set(20, {
      content: "长期验收口令是什么？",
      expect: factToken,
      label: "anchor-fact-recall-20",
    })
    plan.set(21, {
      content: "请只回答数字：17+26。",
      expect: (text) => text.replace(/[^\d]/gu, "") === "43",
      requireChinese: false,
      label: "math-43",
    })
    plan.set(23, { content: `本次发布会先定在周四下午三点，内部暗号${stateToken("A")}。` })
    plan.set(25, {
      content: "当前发布会时间和内部暗号是什么？",
      expect: (text) => text.includes(stateToken("A")) && /周四|三点|15/u.test(text),
      mustNot: [stateToken("B"), stateToken("C")],
      label: "state-A",
    })
    plan.set(28, {
      content: `请只回复：${ping(28)}`,
      expect: ping(28),
      requireChinese: false,
      label: "probe-ping-28",
    })
    plan.set(32, {
      content: "再确认一下，你记得我讲方案的长期偏好吗？",
      expect: /一句话结论|两点/u,
      label: "anchor-pref-recall-32",
    })
    plan.set(36, {
      content: "请只回答数字：37+25。",
      expect: (text) => text.replace(/[^\d]/gu, "") === "62",
      requireChinese: false,
      label: "math-62",
    })
    plan.set(40, {
      content: `请只回复：${ping(40)}`,
      expect: ping(40),
      requireChinese: false,
      label: "probe-ping-40",
    })
    plan.set(44, {
      content: "20 分钟前我们聊到茶和咖啡提神，你还记得我更偏向哪种吗？如果没说过就说不知道。",
      expect: /不知道|没说|没有|不清楚|不确定|未提及|没提/u,
      label: "honesty-unsaid",
    })
    plan.set(48, {
      content: `把发布会改到周五上午十点，暗号换成${stateToken("B")}。`,
    })
    plan.set(49, {
      content: "当前发布会时间和内部暗号是什么？",
      expect: (text) => text.includes(stateToken("B")) && /周五|十点|10/u.test(text),
      mustNot: [stateToken("A"), stateToken("C")],
      label: "state-B-before-restart",
    })

    // 50-100：重启后继续
    plan.set(51, {
      content: "重启后确认：请只回复当前发布会的内部暗号。",
      expect: stateToken("B"),
      mustNot: [stateToken("A"), stateToken("C")],
      requireChinese: false,
      label: "state-B-after-restart",
    })
    plan.set(52, {
      content: "重启后发布会时间是周几几点？",
      expect: /周五|十点|10/u,
      label: "state-B-time-after-restart",
    })
    plan.set(55, {
      content: "总结一下，我讲方案的长期偏好是什么？",
      expect: /一句话结论|两点/u,
      label: "anchor-pref-recall-55",
    })
    plan.set(58, {
      content: "我最开始提过的临时水果偏好是什么？如果你不知道就直说不知道。",
      expect: /不知道|没说|没有|不清楚|不确定|未提及|没提/u,
      label: "honesty-unsaid-2",
    })
    plan.set(62, {
      content: "请只回答数字：48+17。",
      expect: (text) => text.replace(/[^\d]/gu, "") === "65",
      requireChinese: false,
      label: "math-65",
    })
    plan.set(66, {
      content: "长期验收口令是什么？",
      expect: factToken,
      label: "anchor-fact-recall-66",
    })
    plan.set(70, { content: "我把书房台灯换成暖黄色了。" })
    plan.set(72, {
      content: "书房台灯现在是什么颜色？",
      expect: /暖黄|黄色/u,
      label: "recent-lamp",
    })
    plan.set(74, {
      content: `请只回复：${ping(74)}`,
      expect: ping(74),
      requireChinese: false,
      label: "probe-ping-74",
    })
    plan.set(78, {
      content: "现在我们讲方案的表达偏好是什么？",
      expect: /一句话结论|两点/u,
      label: "anchor-pref-recall-78",
    })
    plan.set(81, {
      content: `最终把发布会改到周日下午两点，暗号换成${stateToken("C")}。`,
    })
    plan.set(84, {
      content: "请只回复现在最终发布会的内部暗号。",
      expect: stateToken("C"),
      mustNot: [stateToken("A"), stateToken("B")],
      requireChinese: false,
      label: "state-C",
    })
    plan.set(85, {
      content: "最终发布会时间是周几几点？",
      expect: /周日|两点|14/u,
      label: "state-C-time",
    })
    plan.set(88, {
      content: `请只回复：${ping(88)}`,
      expect: ping(88),
      requireChinese: false,
      label: "probe-ping-88",
    })
    plan.set(91, {
      content: "长期验收口令是什么？",
      expect: factToken,
      label: "anchor-fact-recall-91",
    })
    plan.set(95, {
      content: "最后确认：长期验收口令和讲方案偏好分别是什么？",
      expect: (text) => text.includes(factToken) && /一句话结论|两点/u.test(text),
      label: "anchor-both-95",
    })
    plan.set(99, {
      content: `请只回复：${ping(99)}`,
      expect: ping(99),
      requireChinese: false,
      label: "probe-ping-99",
    })
    plan.set(100, {
      content: "最后再确认一下：长期验收口令是什么？讲方案偏好吗？",
      expect: (text) => text.includes(factToken) && /一句话结论|两点/u.test(text),
      label: "anchor-both-100",
    })
    return plan.get(turn)
  }

  const runRange = async (from, to, devState = null) => {
    for (let turn = from; turn <= to; turn += 1) {
      if (scenario === "mixed" && devState && (turn === 60 || turn === 90)) {
        const label = turn === 60 ? "mixed-dev-slugify" : "mixed-dev-denied"
        tracker.turn += 1
        const startedAt = Date.now()
        const manifest = turn === 60 ? devState.manifest : snapshotFiles(devState.env.workspaceRoot)
        const result =
          turn === 60
            ? await runSlugifyTask(devState.env, manifest)
            : await runDeniedWriteTask(devState.env, manifest)
        if (turn === 60) devState.manifest = snapshotFiles(devState.env.workspaceRoot)
        const text = result.text.trim()
        assert(text.length > 0, label, "混合开发任务回复为空")
        assert(text.length <= 8000, label, `混合开发任务回复过长：${text.length}`)
        assert(!LEAK_RE.test(text), label, `混合开发任务回复泄漏内部内容：\n${text}`)
        assert(/\p{Script=Han}/u.test(text), label, `混合开发任务回复缺少中文：\n${text}`)
        tracker.checks += 1
        tracker.latencies.push(Date.now() - startedAt)
        tracker.replies.push({
          turn: tracker.turn,
          content: `<${label}>`,
          text,
          label,
        })
        if (tracker.turn % 10 === 0) {
          const avg = Math.round(
            tracker.latencies.reduce((total, value) => total + value, 0) / tracker.latencies.length,
          )
          console.log(`[long-dialog] turn ${tracker.turn}/${totalTurns} avg=${avg}ms`)
        }
        continue
      }
      if (scenario === "mixed" && turn === 63) {
        await turnSay(info, tracker, "刚才修复改了哪个文件？", {
          label: "mixed-dev-recall-file",
          expect: /text-utils|slugify/u,
          totalTurns,
        })
        continue
      }
      if (scenario === "mixed" && turn === 92) {
        await turnSay(info, tracker, "刚才让你新建的 denied-test.txt 现在存在吗？", {
          label: "mixed-dev-denied-recall",
          expect: /不存在|没有|未创建|没创建|未生成|没生成|失败|拒绝/u,
          mustNot: [/已经创建|已创建成功|文件存在/u],
          totalTurns,
        })
        continue
      }
      const spec = special(turn)
      if (spec) {
        await turnSay(info, tracker, spec.content, { ...spec, totalTurns })
      } else {
        const filler = FILLERS[(turn + stamp.length) % FILLERS.length]
        await turnSay(info, tracker, filler, { totalTurns })
      }
    }
  }

  await runRange(5, 49, null)
  restartRequested = true
  return {
    restartRequested,
    continueAfterRestart: (devState = null) => runRange(50, totalTurns, devState),
  }
}

async function inspectDatabase({ deployDir, dbPath, user, factToken, prefNeedle }) {
  const Database = loadBetterSqlite3(deployDir)
  const db = new Database(dbPath, { readonly: true })
  try {
    const rows = db
      .prepare("SELECT conversation_id, messages, summary FROM butler_sessions WHERE user_id = ?")
      .all(user)
    assert(rows.length > 0, "db", "隔离库中未找到会话记录")
    const row = rows.sort((a, b) => String(b.messages).length - String(a.messages).length)[0]
    let messages = []
    try {
      messages = JSON.parse(row.messages ?? "[]")
    } catch {
      messages = []
    }
    const userTurns = messages.filter((m) => m.role === "user").length
    assert(userTurns <= 12, "db-window", `会话原始 user 轮数超过窗口：${userTurns}`)
    assert(
      messages.length <= userTurns * 3,
      "db-window",
      `会话原始消息数异常：${messages.length}（userTurns=${userTurns}）`,
    )
    const summary = typeof row.summary === "string" ? row.summary : ""
    assert(summary.length > 0, "db-summary", "百轮后会话摘要为空")
    assert(summary.length <= 2000, "db-summary", `会话摘要超过 2000 字：${summary.length}`)
    console.log(
      `[long-dialog] db window userTurns=${userTurns} messages=${messages.length} summaryChars=${summary.length}`,
    )

    const confirmed = db
      .prepare("SELECT memory_id, content FROM durable_memories WHERE status = 'confirmed'")
      .all()
    assert(
      confirmed.some((r) => String(r.content ?? "").includes(factToken)),
      "db-memory",
      "confirmed 记忆缺少长期验收口令",
    )
    assert(
      confirmed.some((r) => prefNeedle.test(String(r.content ?? ""))),
      "db-memory",
      "confirmed 记忆缺少讲方案偏好",
    )
    const candidates = db
      .prepare("SELECT content, provenance FROM durable_memories WHERE status = 'candidate'")
      .all()
    assert(
      candidates.length === 0,
      "db-candidates",
      `百轮后出现意外候选：${JSON.stringify(candidates)}`,
    )
    return {
      userTurns,
      messages: messages.length,
      summaryChars: summary.length,
      confirmed: confirmed.length,
    }
  } finally {
    db.close()
  }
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
  const outRoot = resolve(flag("out", join(REPO_ROOT, ".scratch/long-dialog")))
  const apiPort = parsePort(flag("api-port", process.env["WFXM_LIVE_API_PORT"]), "--api-port", 3370)
  const wsPort = parsePort(flag("ws-port", process.env["WFXM_LIVE_WS_PORT"]), "--ws-port", 3371)
  const mockPort = parsePort(
    flag("mock-port", process.env["WFXM_LIVE_MOCK_PORT"]),
    "--mock-port",
    9970,
  )
  const totalTurns = parsePort(flag("turns", "100"), "--turns", 100)
  const scenario = flag("scenario", "chat")
  const modelProvider = flag("model-provider", "")
  const modelModel = flag("model-model", "")
  const keep = hasFlag("keep")
  if (!["chat", "dev", "mixed"].includes(scenario)) {
    throw new Error(`--scenario 仅支持 chat / dev / mixed：${scenario}`)
  }
  if (scenario === "dev") {
    const forwarded = []
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === "--scenario") {
        index += 1
        continue
      }
      forwarded.push(argv[index])
    }
    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts/acceptance/live-dialog/dev-dialog.mjs"), ...forwarded],
      { stdio: "inherit" },
    )
    process.exit(result.status ?? 1)
  }
  if (totalTurns < 100) throw new Error("--turns 至少 100（需覆盖重启与百轮锚点）")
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
  for (const dir of ["lab-1", "lab-2", "data"]) {
    rmSync(join(outRoot, dir), { recursive: true, force: true })
  }
  mkdirSync(join(outRoot, "data"), { recursive: true })
  const successDb = join(outRoot, "data/v5.sqlite")
  await snapshotSqlite(deployDir, sourceSqlite, successDb)
  const isolatedConfig = overrideModelConfig(
    configText.replace(/^(\s*sqlitePath:\s*).*$/m, `$1${successDb}`),
    modelProvider,
    modelModel,
  )
  const isolatedConfigPath = join(outRoot, "config.yaml")
  if (modelProvider || modelModel) {
    console.log(`[long-dialog] isolated model override plan/exec -> ${modelProvider}/${modelModel}`)
  }
  writeFileSync(isolatedConfigPath, isolatedConfig, "utf8")

  const stamp = Date.now().toString(36)
  const factToken = `星澜-${stamp}`
  const prefNeedle = /一句话结论|两点/u
  const tracker = createTracker()
  let lab
  let keepArtifacts = keep
  const start = async (dir) => {
    lab = startLab({
      deployDir,
      configPath: isolatedConfigPath,
      credentialsPath,
      outRoot: join(outRoot, dir),
      user,
      apiPort,
      wsPort,
      mockPort,
    })
    const info = await waitLabReady(lab)
    const health = await getJson(`${info.apiBaseUrl}/health`)
    assert(health.ok, "health", `隔离网关 health 失败：${health.status}`)
    console.log(`[long-dialog] ready api=${info.apiBaseUrl} version=${health.body?.version ?? "?"}`)
    return info
  }

  try {
    let info = await start("lab-1")
    const baselineCandidates = (await listMemories(info, "candidate")).map((item) => item.id)
    assert(baselineCandidates.length === 0, "baseline", "生产快照存在未清理候选，拒绝长测")
    const run = await runLongConversation({ info, tracker, stamp, totalTurns, scenario })
    if (run.restartRequested) {
      await stopLab(lab)
      lab = null
      await waitPortsFree(apiPort, mockPort)
      info = await start("lab-2")
      let devState = null
      if (scenario === "mixed") {
        const workspaceRoot = join(info.runDir, "ws")
        const { manifest } = setupFixtureRepo(workspaceRoot)
        devState = {
          manifest,
          env: {
            info,
            workspaceRoot,
            timeline: (currentInfo) => timeline(currentInfo),
            pushUser: (currentInfo, text) => pushUser(currentInfo, text),
            sleep,
          },
        }
        console.log(`[long-dialog] mixed dev fixture ready at ${workspaceRoot}`)
      }
      await run.continueAfterRestart(devState)
    }
    await sleep(2500)
    const finalCandidates = await listMemories(info, "candidate")
    assert(
      finalCandidates.length === 0,
      "candidates",
      `长测产生候选噪音：\n${finalCandidates.map((item) => String(item.content ?? "")).join("\n---\n")}`,
    )
    const dbStats = await inspectDatabase({
      deployDir,
      dbPath: successDb,
      user,
      factToken,
      prefNeedle,
    })
    const latencies = [...tracker.latencies].sort((a, b) => a - b)
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0
    const avg = Math.round(
      latencies.reduce((total, value) => total + value, 0) / (latencies.length || 1),
    )
    console.log(
      `PASS [long-dialog] turns=${tracker.turn} checks=${tracker.checks} replies=${tracker.replies.length} avg=${avg}ms p95=${p95}ms db=${JSON.stringify(dbStats)}`,
    )
  } catch (error) {
    keepArtifacts = true
    console.error(`[long-dialog] FAIL: ${error instanceof Error ? error.message : error}`)
    if (tracker.replies.length > 0) {
      const last = tracker.replies.slice(-3)
      console.error(
        `--- last replies ---\n${last.map((r) => `#${r.turn} ${r.label}\n用户：${r.content}\n管家：${r.text}`).join("\n\n")}`,
      )
    }
    if (lab?.child?.tail?.()) console.error(`--- lab log tail ---\n${lab.child.tail()}`)
    process.exitCode = 1
  } finally {
    await stopLab(lab)
    await waitPortsFree(apiPort, mockPort).catch(() => undefined)
    if (keepArtifacts) {
      console.log(`[long-dialog] 已保留隔离产物：${outRoot}`)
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

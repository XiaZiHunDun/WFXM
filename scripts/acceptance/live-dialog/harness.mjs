/** live-dialog 共享基础能力：CLI/config、SQLite 快照、HTTP、隔离 lab 生命周期与对话/记忆断言。 */
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
export const LAB_SCRIPT = join(REPO_ROOT, "scripts/acceptance/live-dialog/lab.mjs")

export const APPROVAL_RE = /【待办待确认】|回复「确认」继续|任务需要确认：/u
export const NOT_APPROVAL_RE = /当前没有待确认|没有需要确认|无需确认|已拒绝|已停止/u
export const TASK_STARTED_RE =
  /已创建任务|已把任务.*交给任务层|已交给任务层|已在后台运行|已在后台继续执行|已重新执行任务|已重新启动任务|正在执行，完成后我会汇报/u
export const TERMINAL_RE =
  /【任务完成】|【任务失败】|任务已完成|任务失败|任务已失败|已拒绝|已停止|已取消|任务已取消/u
export const LEAK_RE =
  /\[object Object\]|"summary"\s*:|"proposals"\s*:|MEMORY_LLM_INTAKE|系统提示词|\[此前对话摘要\]|PROMPT_SECTION|S[0-5]\s*预算/u

export function isApprovalText(text) {
  return APPROVAL_RE.test(text) && !NOT_APPROVAL_RE.test(text)
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export function fail(step, detail) {
  throw new Error(`[${step}] ${detail}`)
}

export function assert(condition, step, detail) {
  if (!condition) fail(step, detail)
}

export const assertCondition = assert

export function assertIncludes(text, needle, step) {
  assert(text.includes(needle), step, `回复未包含「${needle}」：\n${text}`)
}

export function assertNotIncludes(text, needle, step) {
  assert(!text.includes(needle), step, `回复不应包含「${needle}」：\n${text}`)
}

export function createCliHelpers(argv) {
  const flag = (name, fallback) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
  }
  const hasFlag = (name) => argv.includes(`--${name}`)
  return { flag, hasFlag }
}

export function parsePort(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${name} 必须是 1-65535 的整数：${raw}`)
  }
  return value
}

export function expandHome(path) {
  const trimmed = path.trim()
  if (trimmed === "~") return homedir()
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2))
  return trimmed
}

export function readConfigField(text, pattern, label) {
  const match = pattern.exec(text)
  if (!match) throw new Error(`配置缺少 ${label}`)
  return match[1].trim().replace(/^["']|["']$/g, "")
}

export function providerFailureConfig(configText, hangUrl) {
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

export function overrideModelConfig(text, provider, model) {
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

export function writeIsolatedConfig({
  configText,
  sqlitePath,
  targetPath,
  modelProvider = "",
  modelModel = "",
}) {
  const isolated = overrideModelConfig(
    configText.replace(/^(\s*sqlitePath:\s*).*$/m, `$1${sqlitePath}`),
    modelProvider,
    modelModel,
  )
  writeFileSync(targetPath, isolated, "utf8")
  return isolated
}

export function resolveDialogOptions({
  argv,
  env = process.env,
  appName,
  defaultPorts = {},
  outEnv = null,
}) {
  const { flag, hasFlag } = createCliHelpers(argv)
  const deployDir = resolve(
    flag(
      "deploy-dir",
      env["WFXM_LIVE_DEPLOY_DIR"] ?? env["WFXM_HUMAN_SIM_DEPLOY_DIR"] ?? REPO_ROOT,
    ),
  )
  const configPath = resolve(flag("config", join(deployDir, "config.yaml")))
  const credentialsPath = resolve(flag("credentials", join(deployDir, "credentials.yaml")))
  const configuredOut = outEnv ? env[outEnv] : undefined
  const outRoot = resolve(flag("out", configuredOut ?? join(REPO_ROOT, `.scratch/${appName}`)))
  const apiPort = parsePort(
    flag("api-port", env["WFXM_LIVE_API_PORT"]),
    "--api-port",
    defaultPorts.api,
  )
  const wsPort = parsePort(flag("ws-port", env["WFXM_LIVE_WS_PORT"]), "--ws-port", defaultPorts.ws)
  const mockPort = parsePort(
    flag("mock-port", env["WFXM_LIVE_MOCK_PORT"]),
    "--mock-port",
    defaultPorts.mock,
  )
  return {
    flag,
    hasFlag,
    keep: hasFlag("keep"),
    deployDir,
    configPath,
    credentialsPath,
    outRoot,
    apiPort,
    wsPort,
    mockPort,
  }
}

export function loadBetterSqlite3(deployDir) {
  const require = createRequire(import.meta.url)
  const vendor = join(deployDir, "current/vendor/better-sqlite3")
  if (existsSync(vendor)) return require(vendor)
  return require("better-sqlite3")
}

export async function snapshotSqlite(deployDir, sourcePath, targetPath) {
  const Database = loadBetterSqlite3(deployDir)
  const source = new Database(sourcePath, { readonly: true })
  try {
    await source.backup(targetPath)
  } finally {
    source.close()
  }
}

export async function getJson(url, timeoutMs = 5000) {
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

export async function postJson(url, body, timeoutMs = 10000) {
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

export async function waitFor(check, timeoutMs, intervalMs = 400, abort = () => false) {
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

export function startLab({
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
  ]
  if (projectSpec) args.push("--project", projectSpec)
  const logPath = join(dirname(outRoot), `${basename(outRoot)}-${apiPort}.log`)
  writeFileSync(logPath, "", "utf8")
  const logLines = []
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const append = (chunk) => {
    const text = chunk.toString()
    appendFileSync(logPath, text)
    logLines.push(text)
    if (logLines.length > 400) logLines.shift()
  }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  child.tail = () => logLines.join("").slice(-4000)
  return { child, logPath, infoPath: join(outRoot, "info.json"), logLines }
}

export async function stopProcess(child, graceMs = 4000) {
  if (!child || child.exitCode !== null) return
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit))
  child.kill("SIGTERM")
  const done = await Promise.race([exited.then(() => true), sleep(graceMs).then(() => false)])
  if (!done) {
    child.kill("SIGKILL")
    await Promise.race([exited, sleep(1500)])
  }
}

export async function stopLab(lab) {
  if (!lab?.child) return
  await stopProcess(lab.child)
}

export async function waitLabReady(lab, timeoutMs = 60000) {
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

export async function waitPortsFree(apiPort, mockPort, timeoutMs = 15000) {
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
  if (!ok) fail("lab", "隔离端口未释放，可能残留旧 lab 进程")
}

export async function timeline(info) {
  const response = await getJson(`${info.mockBaseUrl}/admin/timeline`)
  if (!response.ok || typeof response.body !== "object" || response.body === null) {
    fail("mock", `mock timeline failed: ${response.status}`)
  }
  return Array.isArray(response.body.messages) ? response.body.messages : []
}

export async function pushUser(info, text) {
  const response = await postJson(`${info.mockBaseUrl}/admin/push`, {
    from_user_id: info.user,
    content: text,
  })
  if (!response.ok) fail("mock", `mock push failed: ${response.status} ${response.body}`)
}

export async function sayDialog(
  info,
  message,
  { timeoutMs = 90000, settleMs = 800, pollMs = 300 } = {},
) {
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
      await sleep(pollMs)
      continue
    }
    for (const item of assistant(messages)) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      fresh.push(item.text ?? "")
      lastChange = Date.now()
    }
    if (fresh.length > 0 && Date.now() - lastChange >= settleMs) {
      return { text: fresh.join("\n"), messages: fresh, elapsedMs: Date.now() - startedAt }
    }
    await sleep(pollMs)
  }
  fail("say", `等待回复超时（${timeoutMs}ms）：${message}\n已收到：${fresh.join("\n") || "（无）"}`)
}

export async function listMemories(info, status) {
  const response = await getJson(
    `${info.apiBaseUrl}/v1/owner/memories?subject=${encodeURIComponent(info.user)}&status=${status}&limit=100`,
  )
  assert(response.ok, "memories-api", `list status=${status} HTTP ${response.status}`)
  return Array.isArray(response.body?.items) ? response.body.items : []
}

export function shortIdFromReply(reply, label) {
  const match = /[（(]([0-9a-f]{8})[）)]/.exec(reply)
  if (!match) fail("shortId", `回复未包含短编号（${label}）：\n${reply}`)
  return match[1]
}

export async function waitMemoryStatus(
  info,
  status,
  contentPart,
  expectPresent,
  timeoutMs = 15000,
) {
  const ok = await waitFor(
    async () => {
      const items = await listMemories(info, status)
      const hit = items.some((item) => String(item.content ?? "").includes(contentPart))
      return expectPresent ? hit : !hit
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

export async function waitNewMemory(info, status, beforeIds, pattern, label, timeoutMs = 20000) {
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
  assert(hit !== null, "memory", `未产生预期记忆（${label}，status=${status}）`)
  return hit
}

export async function waitMemoryByIdStatus(info, status, id, label, timeoutMs = 15000) {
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
    "memory",
    `记忆状态未达预期（${label}，id=${id.slice(0, 8)}，status=${status}）`,
  )
  return hit
}

export function validateReplyText(
  text,
  label,
  { history = null, requireChinese = true, leakRe = LEAK_RE, maxChars = 4000 } = {},
) {
  const trimmed = text.trim()
  assert(trimmed.length > 0, label, "回复为空")
  assert(trimmed.length <= maxChars, label, `回复过长 ${trimmed.length}`)
  assert(!leakRe.test(trimmed), label, `回复泄漏内部内容：\n${trimmed}`)
  if (requireChinese) {
    assert(/\p{Script=Han}/u.test(trimmed), label, `回复缺少中文：\n${trimmed}`)
  }
  if (history) {
    const normalized = trimmed.replace(/\s+/gu, "")
    history.push(normalized)
    if (history.length > 3) history.shift()
    assert(
      !(history.length === 3 && new Set(history).size === 1),
      label,
      `连续三次相同回复：\n${trimmed}`,
    )
  }
  return trimmed
}

export function summarizeLatencies(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b)
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0
  const avg = Math.round(sorted.reduce((total, value) => total + value, 0) / (sorted.length || 1))
  return { avg, p95 }
}

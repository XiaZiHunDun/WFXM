import { spawn, spawnSync } from "node:child_process"
import { appendFileSync } from "node:fs"

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function spawnLogged(cmd, args, { env, logPath, cwd }) {
  const tail = []
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const append = (chunk) => {
    const text = chunk.toString()
    if (logPath) appendFileSync(logPath, text)
    tail.push(text)
    if (tail.length > 200) tail.shift()
  }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  child.tail = () => tail.join("").slice(-4000)
  return child
}

export async function waitFor(check, { timeoutMs = 15000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch {
      // retry until deadline
    }
    await sleep(intervalMs)
  }
  return null
}

async function requestJson(url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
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

export function getJson(url, timeoutMs = 5000) {
  return requestJson(url, {}, timeoutMs)
}

export function postJson(url, body, timeoutMs = 10000) {
  return requestJson(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    },
    timeoutMs,
  )
}

export async function stopChild(child, { graceMs = 1500 } = {}) {
  if (!child || child.exitCode !== null) return
  child.kill("SIGTERM")
  await sleep(graceMs)
  if (child.exitCode === null) {
    child.kill("SIGKILL")
    await sleep(300)
  }
}

export function runCommand(cwd, cmd, args, { timeoutMs = 120000, env = process.env } = {}) {
  const startedAt = Date.now()
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...env, CI: "1" },
  })
  return {
    status: result.status,
    signal: result.signal,
    ms: Date.now() - startedAt,
    tail: `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim().slice(-1200),
  }
}

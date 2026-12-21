#!/usr/bin/env node
/**
 * Smoke: MCP hardened production (manifest trim + WeChat allowlist + Grant path).
 *
 *   node scripts/cutover/smoke-mcp-hardened.mjs [--api=http://127.0.0.1:3000] [--skip-grant]
 *
 * Requires gateway with BUTLER_V5_MCP_ENABLED=1 and real LLM for grant step.
 * The grant target is taken from BUTLER_V5_MCP_CAPABILITY (or the first tool
 * reported by /v1/owner/mcp/status), so no specific MCP vendor is assumed.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(scriptDir, "../..")

const defaultApi = "http://127.0.0.1:3000"
let api = defaultApi
const skipGrant = process.argv.includes("--skip-grant")
const apiEq = process.argv.find((a) => a.startsWith("--api="))
if (apiEq) {
  api = apiEq.slice("--api=".length)
} else {
  const idx = process.argv.indexOf("--api")
  if (idx >= 0 && process.argv[idx + 1]) api = process.argv[idx + 1]
}

const base = api.replace(/\/$/, "")
const fromUserId = `mcp-smoke-${Date.now()}`
const conversationId = `c-wechat-${fromUserId}`

const GITHUB_WRITE_PREFIX = /^(create_|update_|delete_|push_|merge_|fork_|add_|remove_)/

function fail(step, detail) {
  console.error(`smoke FAIL [${step}]: ${detail}`)
  process.exit(1)
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function manifestCapabilities(manifest) {
  const caps = []
  for (const server of manifest.servers ?? []) {
    for (const tool of server.tools ?? []) {
      caps.push(`mcp_${server.id}_${tool.name}`)
    }
  }
  return caps
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

function parseCapability(capability, knownServerIds) {
  if (!capability.startsWith("mcp_")) return null
  const rest = capability.slice("mcp_".length)
  const sortedIds = [...knownServerIds].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const serverId of sortedIds) {
    if (rest.startsWith(`${serverId}_`)) {
      const toolName = rest.slice(serverId.length + 1)
      if (toolName.length > 0) return { serverId, toolName }
    }
  }
  const splitAt = rest.indexOf("_")
  if (splitAt <= 0 || splitAt === rest.length - 1) return null
  return { serverId: rest.slice(0, splitAt), toolName: rest.slice(splitAt + 1) }
}

async function postInbound(content, messageId) {
  const res = await fetch(`${base}/v1/wechat/inbound`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      apiVersion: "v1",
      fromUserId,
      content,
      messageId,
      projectId: "wechat",
      conversationId,
    }),
  })
  const text = await res.text()
  if (!res.ok) fail("wechat/inbound", `${res.status} ${text}`)
  return JSON.parse(text)
}

async function findPendingStep(capability) {
  const res = await fetch(`${base}/v1/owner/approvals`)
  const text = await res.text()
  if (!res.ok) fail("owner/approvals", `${res.status} ${text}`)
  const body = JSON.parse(text)
  const items = body.items ?? []
  return items.find((row) => row?.input?.capability === capability) ?? null
}

async function main() {
  const health = await fetch(`${base}/healthz`)
  if (!health.ok) fail("healthz", `${health.status}`)
  console.log("smoke ok [healthz]")

  const mcpRes = await fetch(`${base}/v1/owner/mcp/status`)
  const mcpText = await mcpRes.text()
  if (!mcpRes.ok) fail("owner/mcp/status", `${mcpRes.status} ${mcpText}`)
  const mcp = JSON.parse(mcpText)
  if (!mcp.enabled) fail("mcp/status", "MCP not enabled — set BUTLER_V5_MCP_ENABLED=1")

  const tools = mcp.tools ?? []
  if (skipGrant) {
    console.log(`smoke ok [mcp/status]: mode=${mcp.mode}, tools=${tools.length} (--skip-grant)`)
    console.log("smoke SKIP [grant]: --skip-grant")
    console.log("smoke PASS")
    return
  }

  if (mcp.mode !== "multi") fail("mcp/status", `expected mode=multi, got ${mcp.mode}`)
  if (tools.length === 0) fail("mcp/status", "expected at least one MCP tool")
  console.log(`smoke ok [mcp/status]: ${tools.length} tools, mode=${mcp.mode}`)

  const servers = mcp.servers ?? []
  const githubServer = servers.find((s) => s.serverId === "github")
  if (githubServer !== undefined) {
    const githubTools = githubServer.tools ?? []
    for (const cap of githubTools) {
      const short = String(cap).replace(/^mcp_github_/, "")
      if (GITHUB_WRITE_PREFIX.test(short)) {
        fail("mcp/github", `write tool exposed: ${String(cap)}`)
      }
    }
    console.log(`smoke ok [mcp/github]: ${githubTools.length} read-only tools`)
  }

  const manifestPath = resolve(
    repoRoot,
    process.env["BUTLER_V5_MCP_MANIFEST_PATH"] || "config/mcp-manifest.json",
  )
  const allowlistPath = resolve(
    repoRoot,
    process.env["BUTLER_V5_WECHAT_TOOL_ALLOWLIST_PATH"] || "config/wechat-tool-allowlist.json",
  )
  const manifest = readJsonIfExists(manifestPath)
  const allowlist = readJsonIfExists(allowlistPath)
  if (manifest !== null && allowlist !== null) {
    const manifestCaps = new Set(manifestCapabilities(manifest))
    const wechatMcp = allowlist.projects?.wechat?.mcpTools ?? []
    if (allowlist.default?.mcpTools?.length !== 0) {
      fail("allowlist/default", "default mcpTools must be empty")
    }
    for (const cap of wechatMcp) {
      if (!manifestCaps.has(cap)) fail("allowlist/wechat", `unknown capability ${cap}`)
    }
    if (wechatMcp.length !== manifestCaps.size) {
      fail("allowlist/wechat", `expected ${manifestCaps.size} caps, got ${wechatMcp.length}`)
    }
    console.log(`smoke ok [allowlist]: wechat ${wechatMcp.length} MCP caps match manifest`)
  } else {
    console.log("smoke SKIP [allowlist]: config/mcp-manifest.json or allowlist not present")
  }

  const knownServerIds = servers.map((server) => server.serverId)
  const configured = (process.env["BUTLER_V5_MCP_CAPABILITY"] ?? "").trim()
  const capability = configured !== "" ? configured : String(tools[0])
  const parsed = parseCapability(capability, knownServerIds)
  if (parsed === null) fail("grant/capability", `cannot parse capability ${capability}`)
  console.log(`smoke ok [grant/target]: ${capability}`)

  const prompt =
    `你必须调用工具 ${capability}（参数 {}）。不要凭记忆回答，必须先调用该工具。` +
    "如果工具不可用，请如实说明。"
  const inbound = await postInbound(prompt, `mcp-smoke-inbound-${Date.now()}`)
  const reply = String(inbound.reply ?? "")
  let stepId =
    reply.match(/审批编号:\s*([0-9a-f-]{36})/i)?.[1] ??
    reply.match(/waiting approval ([0-9a-f-]{36})/i)?.[1]

  if (!stepId) {
    let pending = await findPendingStep(capability)
    for (let i = 0; i < 15 && !pending; i += 1) {
      await sleep(2000)
      pending = await findPendingStep(capability)
    }
    stepId = pending?.id
  }

  if (!stepId) {
    const toolCalls = inbound.meta?.toolCalls ?? 0
    if (toolCalls > 0) {
      console.log(
        `smoke ok [grant/readonly-auto]: owner low-risk MCP executed without Ask (toolCalls=${toolCalls})`,
      )
      console.log("smoke PASS")
      return
    }
    fail("grant/pending", `no waiting approval for ${capability}; reply=${reply.slice(0, 400)}`)
  }

  const approveRes = await fetch(
    `${base}/v1/owner/approvals/${encodeURIComponent(stepId)}/approve`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject: "owner" }),
    },
  )
  const approveText = await approveRes.text()
  let approved
  try {
    approved = JSON.parse(approveText)
  } catch {
    fail("owner/approve", `${approveRes.status} ${approveText}`)
  }
  if (approved.grant?.mcp?.serverId !== parsed.serverId) {
    fail(
      "grant/mcp",
      `expected grant.mcp.serverId=${parsed.serverId}, got ${JSON.stringify(approved.grant)}`,
    )
  }
  if (approved.grant?.mcp?.toolName !== parsed.toolName) {
    fail(
      "grant/mcp",
      `expected grant.mcp.toolName=${parsed.toolName}, got ${JSON.stringify(approved.grant?.mcp)}`,
    )
  }
  if (approved.ok && approved.output && String(approved.output).length >= 2) {
    console.log(
      `smoke ok [grant]: executed step=${stepId} output len=${String(approved.output).length}`,
    )
  } else {
    const reason = String(approved.reason ?? approveText)
    if (/502|503|401|403|timeout|ECONNREFUSED|API request failed/i.test(reason)) {
      console.log(
        `smoke ok [grant]: grant issued; MCP exec external error (check MCP server credentials/config): ${reason.slice(0, 160)}`,
      )
    } else if (!approveRes.ok) {
      fail("owner/approve", `${approveRes.status} ${approveText}`)
    } else {
      fail("owner/approve", approveText)
    }
  }

  const mcpAfter = await fetch(`${base}/v1/owner/mcp/status`)
  const afterBody = JSON.parse(await mcpAfter.text())
  console.log(`smoke ok [mcp/status-after]: activeGrants=${afterBody.activeGrants ?? "?"}`)

  console.log("smoke PASS")
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

import type { LLMTool } from "@butler/adapters"
import type { McpTransport } from "@butler/adapters/mcp/client.js"
import { makeMcpClientAdapter } from "@butler/adapters/mcp/client.js"
import { makeMcpHttpTransport } from "@butler/adapters/mcp/http-transport.js"
import { makeMcpSseTransport } from "@butler/adapters/mcp/sse-transport.js"
import { makeMcpStdioTransport } from "@butler/adapters/mcp/stdio-transport.js"
import type { McpSessionRef } from "@butler/adapters/mcp/session.js"
import type { McpManifestServer } from "@butler/domain/mcp/manifest.js"
import { mcpServerIds } from "@butler/domain/mcp/manifest.js"
import type { ToolDefinition } from "@butler/runtime/tool-runtime.js"
import { isMcpEnabled } from "@butler/runtime/mcp-gate.js"
import {
  mcpServerDescriptorForInvoke,
  rejectMcpTokenPassthrough,
} from "@butler/domain/governance/mcp-tool-capability.js"
import { assertMcpServerConsented, mcpServerIdFromEnv } from "@butler/runtime/mcp-consent.js"
import { revokeScopedGrantsForMcpServer } from "@butler/runtime/mcp-grant-lifecycle.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import {
  assertMcpServerInManifest,
  loadMcpManifestFromEnv,
  resolveMcpManifestServer,
} from "./manifest.js"
import {
  loadMcpLlmTools,
  loadMcpToolDefinitions,
  mcpLlmToolDescriptor,
  type McpDiscoveredTool,
  type McpInvokeFn,
} from "./tools.js"
import {
  mcpFailClosedOnBootstrap,
  mcpHasServerEndpoint,
  mcpUsesStubTools,
  parseMcpConnectionConfig,
  type McpConnectionConfig,
} from "./config.js"
import { makeNodeStdioSpawn } from "./spawn.js"
import type { ExecAuditContext } from "../task/exec-audit.js"
import { makeGuardedFetch } from "../lib/dns-recheck.js"
import { isBlockedMcpHost, envAllowsPrivateMcpHosts } from "./config.js"

type McpBootstrapMode = "off" | "stub" | "multi" | McpConnectionConfig["kind"]

interface McpServerBootstrap {
  readonly serverId: string
  readonly mode: McpBootstrapMode
  readonly discovered: readonly McpDiscoveredTool[]
}

export interface McpToolBundle {
  readonly runtimeTools: readonly ToolDefinition[]
  readonly llmTools: readonly LLMTool[]
  readonly mode: McpBootstrapMode
  readonly discovered: readonly McpDiscoveredTool[]
  readonly servers: readonly McpServerBootstrap[]
  readonly serverIdByCapability: Readonly<Record<string, string>>
  readonly close?: () => Promise<void>
}

const EMPTY_BUNDLE: McpToolBundle = {
  runtimeTools: [],
  llmTools: [],
  mode: "off",
  discovered: [],
  servers: [],
  serverIdByCapability: {},
}

function authHeaders(token?: string): Record<string, string> {
  if (!token) return {}
  return { authorization: `Bearer ${token}` }
}

function makeTransport(
  conn: McpConnectionConfig,
  options: {
    readonly fetch?: typeof fetch
    readonly session: McpSessionRef
    readonly audit?: ExecAuditContext
    /** D82 T1: the injected env, not the ambient `process.env`. Every
     *  other decision in this file (consent / manifest / parse /
     *  fail-closed) reads the injected env; the fetch-time guard used
     *  to read `process.env`, so a caller that injected a private-host
     *  opt-in got it honoured at parse time but ignored at fetch time. */
    readonly env: NodeJS.ProcessEnv
  },
): McpTransport {
  // D73 SEC-002: wrap the fetch with a DNS-recheck guard so each request
  // re-resolves the hostname and re-validates every returned address
  // against isBlockedMcpHost. parse-time guard alone is bypassable via
  // DNS rebinding between parse and fetch. Operator can opt out via
  // BUTLER_V5_MCP_ALLOW_PRIVATE_HOSTS=1 (matches parse-time env knob).
  // stdio transport doesn't make outbound HTTP, so no guard needed.
  const baseFetch = options.fetch ?? fetch
  const httpOrSse = conn.kind === "http" || conn.kind === "sse"
  const guardedFetch =
    !httpOrSse || envAllowsPrivateMcpHosts(options.env)
      ? baseFetch
      : makeGuardedFetch(baseFetch, conn.url, isBlockedMcpHost)
  switch (conn.kind) {
    case "http":
      return makeMcpHttpTransport({
        url: conn.url,
        timeoutMs: conn.timeoutMs,
        headers: { ...(conn.headers ?? {}), ...authHeaders(conn.token) },
        session: options.session,
        fetch: guardedFetch,
      })
    case "sse":
      return makeMcpSseTransport({
        url: conn.url,
        timeoutMs: conn.timeoutMs,
        headers: { ...(conn.headers ?? {}), ...authHeaders(conn.token) },
        session: options.session,
        fetch: guardedFetch,
      })
    case "stdio":
      return makeMcpStdioTransport({
        command: conn.command,
        args: conn.args,
        timeoutMs: conn.timeoutMs,
        ...(conn.env === undefined ? {} : { env: conn.env }),
        ...(conn.cwd === undefined ? {} : { cwd: conn.cwd }),
        spawn: makeNodeStdioSpawn(options.audit),
      })
  }
}

function resolveServersToBootstrap(
  env: NodeJS.ProcessEnv,
  manifestLoaded: ReturnType<typeof loadMcpManifestFromEnv>,
): readonly string[] {
  const explicit = (env["BUTLER_V5_MCP_SERVER_ID"] ?? "").trim()
  if (explicit) {
    return [explicit]
  }
  if (manifestLoaded.kind === "loaded") {
    return mcpServerIds(manifestLoaded.manifest).filter(
      (serverId) => assertMcpServerConsented(serverId, env).ok,
    )
  }
  return [mcpServerIdFromEnv(env)]
}

function filterDiscoveredByManifest(
  discovered: readonly McpDiscoveredTool[],
  manifestServer: McpManifestServer | null,
): readonly McpDiscoveredTool[] {
  const manifestTools = manifestServer?.tools ?? []
  const allowed = manifestTools.map((tool) => tool.name.trim())
  const riskByName = new Map(
    manifestTools.map((tool) => [tool.name.trim(), tool.risk ?? "high"] as const),
  )
  const filtered =
    allowed.length === 0 ? discovered : discovered.filter((tool) => allowed.includes(tool.name))
  return filtered.map((tool) => {
    const risk = riskByName.get(tool.name)
    return {
      ...tool,
      ...(risk === undefined ? {} : { risk }),
    }
  })
}

function mergeBundles(partials: readonly McpToolBundle[]): McpToolBundle {
  if (partials.length === 0) {
    return EMPTY_BUNDLE
  }
  if (partials.length === 1) {
    const only = partials[0]
    if (!only) {
      return EMPTY_BUNDLE
    }
    return only
  }
  const runtimeTools = partials.flatMap((part) => part.runtimeTools)
  const llmTools = partials.flatMap((part) => part.llmTools)
  const discovered = partials.flatMap((part) => part.discovered)
  const servers = partials.flatMap((part) => part.servers)
  const serverIdByCapability = partials.reduce<Record<string, string>>((acc, part) => {
    return { ...acc, ...part.serverIdByCapability }
  }, {})
  const closeFns = partials
    .map((part) => part.close)
    .filter((fn): fn is () => Promise<void> => !!fn)
  return {
    mode: "multi",
    runtimeTools,
    llmTools,
    discovered,
    servers,
    serverIdByCapability,
    ...(closeFns.length > 0
      ? {
          close: async () => {
            await Promise.all(closeFns.map((fn) => fn()))
          },
        }
      : {}),
  }
}

/**
 * Phase 15：单服务器启动（导出给运行期 supervisor 复用）。
 *
 * `connection` / `skipConsent` / `token` 供"已由 Owner 批准安装"的动态
 * server 使用；环境变量启动路径保持原有行为。
 */
export async function bootstrapSingleMcpServer(
  serverId: string,
  env: NodeJS.ProcessEnv,
  options: {
    readonly fetch?: typeof fetch
    readonly discover?: () => Promise<readonly McpDiscoveredTool[]>
    readonly invoke?: McpInvokeFn
    readonly transport?: McpTransport
    readonly runtimeStore?: RuntimeStore
    readonly manifestLoaded: ReturnType<typeof loadMcpManifestFromEnv>
    readonly namespaced: boolean
    /** 已解析的连接参数；缺省从 env/manifest 解析。 */
    readonly connection?: McpConnectionConfig
    /** Owner 审批过的安装跳过 env 级 consent 列表。 */
    readonly skipConsent?: boolean
    /** 覆盖 env 中的全局 MCP token（用于 manifest.tokenEnv）。 */
    readonly token?: string
    /** 运行期安装必须真实连接，禁止落到 env stub 分支。 */
    readonly skipStub?: boolean
  },
): Promise<McpToolBundle> {
  const maybeRevoke = async () => {
    if (options.runtimeStore) {
      await revokeScopedGrantsForMcpServer(options.runtimeStore, serverId)
    }
  }

  const manifestServer =
    options.manifestLoaded.kind === "loaded"
      ? resolveMcpManifestServer(options.manifestLoaded.manifest, serverId)
      : null

  if (options.manifestLoaded.kind === "loaded") {
    const inManifest = assertMcpServerInManifest(options.manifestLoaded.manifest, serverId)
    if (!inManifest.ok) {
      if (mcpFailClosedOnBootstrap(env)) {
        throw new Error(`MCP bootstrap failed: ${inManifest.reason}`)
      }
      await maybeRevoke()
      return EMPTY_BUNDLE
    }
  }

  const consent = options.skipConsent
    ? { ok: true as const }
    : assertMcpServerConsented(serverId, env)
  if (!consent.ok) {
    if (mcpFailClosedOnBootstrap(env)) {
      throw new Error(`MCP bootstrap failed: ${consent.reason}`)
    }
    await maybeRevoke()
    return EMPTY_BUNDLE
  }

  if (
    options.skipStub !== true &&
    mcpUsesStubTools(env, manifestServer) &&
    !mcpHasServerEndpoint(env, manifestServer)
  ) {
    const discovered = mcpStubDiscovered(env)
    const invoke = options.invoke
    const toolOptions = {
      serverId,
      ...(options.namespaced ? { namespaced: true as const } : {}),
    }
    const runtimeTools = loadMcpToolDefinitions(env, {
      discovered,
      ...(invoke ? { invoke } : {}),
      ...toolOptions,
    })
    const serverIdByCapability = Object.fromEntries(
      runtimeTools.map((tool) => [tool.name as string, serverId]),
    )
    return {
      mode: "stub",
      discovered,
      runtimeTools,
      llmTools: loadMcpLlmTools(env, { discovered, ...toolOptions }),
      servers: [{ serverId, mode: "stub", discovered }],
      serverIdByCapability,
    }
  }

  const connection =
    options.connection === undefined
      ? parseMcpConnectionConfig(env, manifestServer, {
          serverId,
          ...(options.token === undefined ? {} : { token: options.token }),
        })
      : { ok: true as const, value: options.connection }
  if (!connection.ok) {
    if (mcpFailClosedOnBootstrap(env)) {
      throw new Error(`MCP bootstrap failed: ${connection.reason}`)
    }
    await maybeRevoke()
    return EMPTY_BUNDLE
  }

  try {
    const session: McpSessionRef = {}
    const audit = options.runtimeStore
      ? { runtimeStore: options.runtimeStore, subject: "mcp" }
      : undefined
    const transport =
      options.transport ??
      makeTransport(connection.value, {
        ...options,
        env,
        session,
        ...(audit === undefined ? {} : { audit }),
      })
    const client = makeMcpClientAdapter({ transport })
    const rawDiscovered = options.discover
      ? await options.discover()
      : (await client.discover()).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }))
    const discovered = filterDiscoveredByManifest(rawDiscovered, manifestServer)
    const invoke: McpInvokeFn =
      options.invoke ??
      (async (toolName, args) => {
        const kind = connection.value.kind
        if (kind === "http" || kind === "sse") {
          const guard = rejectMcpTokenPassthrough(
            mcpServerDescriptorForInvoke({
              id: serverId,
              transport: kind,
              oauthAudience: manifestServer?.oauthAudience,
            }),
            args,
          )
          if (!guard.ok) return { ok: false, reason: guard.reason }
        }
        const result = await client.invoke(toolName, args)
        if (!result.ok) {
          return { ok: false, reason: result.reason ?? "MCP invoke failed" }
        }
        return { ok: true, output: result.output }
      })
    const toolOptions = {
      serverId,
      ...(options.namespaced ? { namespaced: true as const } : {}),
    }
    const runtimeTools = loadMcpToolDefinitions(env, { discovered, invoke, ...toolOptions })
    const serverIdByCapability = Object.fromEntries(
      runtimeTools.map((tool) => [tool.name as string, serverId]),
    )
    return {
      mode: connection.value.kind,
      discovered,
      runtimeTools,
      llmTools: discovered.map((tool) => mcpLlmToolDescriptor(tool, toolOptions)),
      servers: [{ serverId, mode: connection.value.kind, discovered }],
      serverIdByCapability,
      close: async () => {
        await transport.close()
      },
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    if (mcpFailClosedOnBootstrap(env)) {
      throw new Error(`MCP bootstrap failed: ${reason}`, { cause: err })
    }
    await maybeRevoke()
    return EMPTY_BUNDLE
  }
}

export async function bootstrapMcpTools(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly fetch?: typeof fetch
    readonly discover?: () => Promise<readonly McpDiscoveredTool[]>
    readonly invoke?: McpInvokeFn
    readonly transport?: McpTransport
    /** When set, revoke MCP ScopedGrants on disconnect / consent removal (P3). */
    readonly runtimeStore?: RuntimeStore
  } = {},
): Promise<McpToolBundle> {
  if (!isMcpEnabled(env)) {
    const serverId = mcpServerIdFromEnv(env)
    if (options.runtimeStore) {
      await revokeScopedGrantsForMcpServer(options.runtimeStore, serverId)
    }
    return EMPTY_BUNDLE
  }

  const manifestLoaded = loadMcpManifestFromEnv(env)
  if (manifestLoaded.kind === "error") {
    if (mcpFailClosedOnBootstrap(env)) {
      throw new Error(`MCP bootstrap failed: ${manifestLoaded.reason}`)
    }
    return EMPTY_BUNDLE
  }

  const serverIds = resolveServersToBootstrap(env, manifestLoaded)
  const namespaced = serverIds.length > 1
  // A single wedged server used to hold the whole gateway for its full
  // request timeout (120s → two minutes of downtime after every restart).
  // Cap startup per server; a slow one is skipped loudly instead of
  // blocking the channel. Tool calls keep the longer request timeout.
  const bootstrapTimeoutMs = (() => {
    const raw = Number(env["BUTLER_V5_MCP_BOOTSTRAP_TIMEOUT_MS"] ?? 20_000)
    return Number.isFinite(raw) && raw >= 1_000 ? raw : 20_000
  })()
  const partials = (
    await Promise.all(
      serverIds.map(async (serverId) => {
        // Cold start used to take ~120s with no indication which server was
        // responsible. One line per server makes the offender obvious.
        const startedAt = Date.now()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const part = await Promise.race([
            bootstrapSingleMcpServer(serverId, env, {
              ...options,
              manifestLoaded,
              namespaced,
            }),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), bootstrapTimeoutMs)
            }),
          ])
          if (part === null) {
            // eslint-disable-next-line no-console -- operator startup log
            console.error(
              `[mcp] bootstrap server=${serverId} timed out after ${bootstrapTimeoutMs}ms; skipped`,
            )
            return EMPTY_BUNDLE
          }
          // eslint-disable-next-line no-console -- operator startup log
          console.error(
            `[mcp] bootstrap server=${serverId} mode=${part.mode} tools=${part.runtimeTools.length} in ${Date.now() - startedAt}ms`,
          )
          return part
        } catch (err) {
          // eslint-disable-next-line no-console -- operator startup log
          console.error(
            `[mcp] bootstrap server=${serverId} failed in ${Date.now() - startedAt}ms: ${err instanceof Error ? err.message : String(err)}`,
          )
          throw err
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }),
    )
  ).filter((part) => part.runtimeTools.length > 0 || part.mode === "stub")

  if (partials.length === 0) {
    return EMPTY_BUNDLE
  }
  return mergeBundles(partials)
}

function mcpStubDiscovered(env: NodeJS.ProcessEnv): readonly McpDiscoveredTool[] {
  const raw = (env["BUTLER_V5_MCP_TOOL_NAMES"] ?? "").trim()
  if (!raw) return []
  return raw
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((name) => ({ name, description: `MCP stub: ${name}` }))
}

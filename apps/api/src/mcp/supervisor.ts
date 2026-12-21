/**
 * Phase 15：MCP 运行期宿主。
 *
 * 启动时的 env/manifest server 仍由 `bootstrapMcpTools` 生成基础 bundle；
 * 这个 supervisor 负责"对话安装"的 server：连接、合并、断连、撤权。
 * 变更后调用方负责让 CapabilityManager.version 递增（manager 自身完成）。
 */
import { isAbsolute, relative, resolve } from "node:path"
import { interpolateEnvRefs } from "@butler/domain/capability.js"
import type {
  CapabilityManifest,
  CapabilityRecord,
  CapabilityScope,
} from "@butler/domain/capability.js"
import type { McpManifestServer, McpManifestTool } from "@butler/domain/mcp/manifest.js"
import type { RuntimeStore } from "@butler/domain/runtime.js"
import { revokeScopedGrantsForMcpServer } from "@butler/runtime/mcp-grant-lifecycle.js"
import { bootstrapSingleMcpServer, type McpToolBundle } from "./bootstrap.js"
import type { McpConnectionConfig } from "./config.js"

const DEFAULT_TIMEOUT_MS = 60_000

export interface McpServerStatus {
  readonly serverId: string
  readonly scope: CapabilityScope
  readonly connected: boolean
  readonly toolCount: number
  readonly lastError?: string
}

export interface McpSupervisor {
  /** 基础 bundle + 全部已连接 server 的合并视图。 */
  current(): McpToolBundle
  /** 某一项目可见的视图：基础 bundle + global + 该项目 scope。 */
  bundleFor(projectId?: string): McpToolBundle
  /** 连接并合并一个已批准安装的 MCP server；同 id 会先断开旧连接。 */
  install(manifest: CapabilityManifest, scope: CapabilityScope): Promise<void>
  /** 断开并移除；同时撤销该 server 的 ScopedGrant。 */
  remove(serverId: string): Promise<void>
  /** 启动/重载时按持久化记录重建（只处理 enabled 的 mcp 记录）。 */
  reload(records: readonly CapabilityRecord[]): Promise<readonly string[]>
  /** 运行期连接状态；失败记录保留 lastError 供控制台展示。 */
  status(): readonly McpServerStatus[]
  /** 用已登记的 manifest/scope 重新连接；连接失败会写入 lastError 并抛出。 */
  reconnect(serverId: string): Promise<void>
  /** 只关闭 supervisor 自己连接的 server，基础 bundle 由调用方关闭。 */
  close(): Promise<void>
}

export interface McpSupervisorOptions {
  readonly env: NodeJS.ProcessEnv
  readonly base: McpToolBundle
  readonly runtimeStore?: RuntimeStore
  readonly logger?: { warn(message: string, extra?: unknown): void }
  /** 解析 global 范围 MCP 的 cwd（缺省读 env/process.cwd）。 */
  readonly workspaceRoot?: string
  /** 解析项目范围 MCP 的 cwd；与 CapabilityManager 使用同一份项目根映射。 */
  readonly projects?: Readonly<Record<string, string>>
  /** 测试 seam：替换真实连接实现。 */
  readonly bootstrap?: typeof bootstrapSingleMcpServer
}

function serverIdOf(manifest: CapabilityManifest): string | null {
  return manifest.mcp?.serverId ?? null
}

/** CapabilityManifest.mcp → bootstrap 需要的 manifest server 形状。 */
export function toMcpManifestServer(manifest: CapabilityManifest): McpManifestServer | null {
  const mcp = manifest.mcp
  if (!mcp) return null
  const tools: McpManifestTool[] | undefined = mcp.tools?.map((tool) => ({
    name: tool.name,
    ...(tool.risk === undefined ? {} : { risk: tool.risk }),
  }))
  return {
    id: mcp.serverId,
    transport: mcp.transport,
    ...(mcp.url === undefined ? {} : { url: mcp.url }),
    ...(mcp.command === undefined ? {} : { command: mcp.command }),
    ...(mcp.args === undefined ? {} : { args: mcp.args }),
    ...(tools === undefined ? {} : { tools }),
  }
}

function resolveEnvRecord(
  map: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv,
  label: string,
): Record<string, string> | undefined {
  if (map === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(map)) {
    const resolved = interpolateEnvRefs(raw, env)
    if (!resolved.ok) throw new Error(`MCP ${label}.${key}: ${resolved.reason}`)
    out[key] = resolved.value
  }
  return out
}

function connectionOf(
  manifest: CapabilityManifest,
  env: NodeJS.ProcessEnv,
  resolveCwd: (cwd: string) => string,
): McpConnectionConfig | null {
  const mcp = manifest.mcp
  if (!mcp) return null
  const token = mcp.tokenEnv ? (env[mcp.tokenEnv] ?? "").trim() : ""
  if (mcp.transport === "stdio") {
    if (!mcp.command) return null
    const childEnv = resolveEnvRecord(mcp.env, env, "env")
    const cwd = mcp.cwd === undefined ? undefined : resolveCwd(mcp.cwd)
    return {
      kind: "stdio",
      command: mcp.command,
      args: [...(mcp.args ?? [])],
      timeoutMs: DEFAULT_TIMEOUT_MS,
      ...(childEnv === undefined || Object.keys(childEnv).length === 0 ? {} : { env: childEnv }),
      ...(cwd === undefined ? {} : { cwd }),
    }
  }
  if (!mcp.url) return null
  const headers = resolveEnvRecord(mcp.headers, env, "headers")
  return {
    kind: mcp.transport,
    url: mcp.url,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    ...(token ? { token } : {}),
    ...(headers === undefined || Object.keys(headers).length === 0 ? {} : { headers }),
  }
}

function mergeBundles(base: McpToolBundle, installed: readonly McpToolBundle[]): McpToolBundle {
  if (installed.length === 0) return base
  const bundles = [base, ...installed]
  const serverIdByCapability: Record<string, string> = {}
  for (const bundle of bundles) Object.assign(serverIdByCapability, bundle.serverIdByCapability)
  const last = bundles[bundles.length - 1]
  return {
    runtimeTools: bundles.flatMap((bundle) => bundle.runtimeTools),
    llmTools: bundles.flatMap((bundle) => bundle.llmTools),
    mode: last?.mode ?? base.mode,
    discovered: bundles.flatMap((bundle) => bundle.discovered),
    servers: bundles.flatMap((bundle) => bundle.servers),
    serverIdByCapability,
  }
}

export function createMcpSupervisor(options: McpSupervisorOptions): McpSupervisor {
  const bootstrap = options.bootstrap ?? bootstrapSingleMcpServer
  const installed = new Map<string, { bundle: McpToolBundle; scope: CapabilityScope }>()
  /** 已登记的连接参数；连接失败后 `status()` 与控制台重连仍可用。 */
  const known = new Map<string, { manifest: CapabilityManifest; scope: CapabilityScope }>()
  const lastErrors = new Map<string, string>()

  async function closeOne(serverId: string): Promise<void> {
    const entry = installed.get(serverId)
    if (!entry) return
    installed.delete(serverId)
    try {
      await entry.bundle.close?.()
    } catch (error) {
      options.logger?.warn(
        `[mcp-supervisor] close ${serverId} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  function rootForScope(scope: CapabilityScope): string | null {
    if (scope.kind === "global") {
      const explicit = options.workspaceRoot?.trim()
      if (explicit !== undefined && explicit.length > 0) return explicit
      const fromEnv = (options.env["BUTLER_V5_WORKSPACE_ROOT"] ?? "").trim()
      return fromEnv.length > 0 ? fromEnv : process.cwd()
    }
    const root = options.projects?.[scope.projectId]
    return root !== undefined && root.trim().length > 0 ? root : null
  }

  function resolveCwdForScope(cwd: string, scope: CapabilityScope): string {
    const root = rootForScope(scope)
    if (root === null) {
      throw new Error(
        `无法解析 MCP cwd：未知项目 ${scope.kind === "project" ? scope.projectId : "global"}`,
      )
    }
    const resolved = resolve(root, cwd)
    const rel = relative(root, resolved)
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("MCP cwd 必须位于项目工作区内")
    return resolved
  }

  async function connect(manifest: CapabilityManifest, scope: CapabilityScope): Promise<void> {
    const serverId = serverIdOf(manifest)
    if (serverId === null) throw new Error("manifest 缺少 mcp.serverId")
    known.set(serverId, { manifest, scope })
    await closeOne(serverId)
    try {
      const connection = connectionOf(manifest, options.env, (cwd) =>
        resolveCwdForScope(cwd, scope),
      )
      if (connection === null) throw new Error("MCP 连接参数不完整")
      const bundle = await bootstrap(serverId, options.env, {
        manifestLoaded: { kind: "none" },
        namespaced: true,
        skipConsent: true,
        skipStub: true,
        connection,
        ...(options.runtimeStore === undefined ? {} : { runtimeStore: options.runtimeStore }),
      })
      if (bundle.servers.length === 0) {
        throw new Error(
          `MCP server ${serverId} 未连接成功；请确认 BUTLER_V5_MCP_ENABLED=1 且端点可达`,
        )
      }
      installed.set(serverId, { bundle, scope })
      lastErrors.delete(serverId)
    } catch (error) {
      lastErrors.set(serverId, error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  function visibleBundles(projectId?: string): McpToolBundle[] {
    return [...installed.values()]
      .filter(({ scope }) =>
        scope.kind === "global" ? true : projectId !== undefined && scope.projectId === projectId,
      )
      .map(({ bundle }) => bundle)
  }

  return {
    current() {
      return mergeBundles(
        options.base,
        [...installed.values()].map(({ bundle }) => bundle),
      )
    },

    bundleFor(projectId) {
      return mergeBundles(options.base, visibleBundles(projectId))
    },

    async install(manifest, scope) {
      await connect(manifest, scope)
    },

    async remove(serverId) {
      await closeOne(serverId)
      known.delete(serverId)
      lastErrors.delete(serverId)
      if (options.runtimeStore) {
        await revokeScopedGrantsForMcpServer(options.runtimeStore, serverId)
      }
    },

    async reload(records) {
      const errors: string[] = []
      for (const serverId of [...installed.keys()]) await closeOne(serverId)
      known.clear()
      lastErrors.clear()
      for (const record of records) {
        if (record.kind !== "mcp" || record.status !== "enabled") continue
        try {
          await connect(record.manifest, record.scope)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          errors.push(`${record.id}: ${reason}`)
          options.logger?.warn(`[mcp-supervisor] reload ${record.id} failed: ${reason}`)
        }
      }
      return errors
    },

    status() {
      return [...known.entries()].map(([serverId, entry]) => {
        const bundle = installed.get(serverId)?.bundle
        const lastError = lastErrors.get(serverId)
        return {
          serverId,
          scope: entry.scope,
          connected: bundle !== undefined,
          toolCount: bundle?.discovered.length ?? 0,
          ...(lastError === undefined ? {} : { lastError }),
        }
      })
    },

    async reconnect(serverId) {
      const entry = known.get(serverId)
      if (!entry) throw new Error(`未知 MCP server ${serverId}`)
      await connect(entry.manifest, entry.scope)
    },

    async close() {
      for (const serverId of [...installed.keys()]) await closeOne(serverId)
    },
  }
}

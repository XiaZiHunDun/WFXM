/**
 * Phase 15：插件宿主 API v1（仅声明式）。
 *
 * 本阶段不加载第三方代码；这个接口先用于内部装配与测试，确保 P15-D
 * 之后的代码插件有稳定的注册面。所有 register 都返回 dispose。
 */
import type { McpManifestServer } from "@butler/domain/mcp/manifest.js"

export const CAPABILITY_HOST_API_VERSION = 1 as const

export interface HostToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly risk?: "low" | "medium" | "high"
}

export interface HostSkillDefinition {
  readonly name: string
  readonly description: string
  readonly body: string
}

export interface HostMcpServerConfig {
  readonly server: McpManifestServer
  readonly tokenEnv?: string
}

export interface CapabilityPluginContext {
  readonly apiVersion: typeof CAPABILITY_HOST_API_VERSION
  readonly plugin: { readonly name: string; readonly version: string }
  readonly tools: { register(spec: HostToolSpec): () => void }
  readonly skills: { register(def: HostSkillDefinition): () => void }
  readonly mcp: { registerServer(config: HostMcpServerConfig): () => void }
  readonly log: { info(message: string): void; warn(message: string, extra?: unknown): void }
  readonly storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
  }
  readonly audit: { emit(action: string, detail: Record<string, unknown>): Promise<void> }
}

export interface DeclarativeHostSink {
  readonly tools: readonly HostToolSpec[]
  readonly skills: readonly HostSkillDefinition[]
  readonly mcpServers: readonly HostMcpServerConfig[]
}

export interface CreatePluginHostOptions {
  readonly plugin: { readonly name: string; readonly version: string }
  readonly logger?: { info(message: string): void; warn(message: string, extra?: unknown): void }
  readonly audit?: (event: {
    readonly action: string
    readonly detail: Record<string, unknown>
  }) => Promise<void>
  /** 默认进程内 Map；P15-D 代码插件会替换为持久化实现。 */
  readonly storage?: Map<string, unknown>
}

export function createDeclarativePluginContext(options: CreatePluginHostOptions): {
  readonly context: CapabilityPluginContext
  readonly sink: DeclarativeHostSink
} {
  const tools: HostToolSpec[] = []
  const skills: HostSkillDefinition[] = []
  const mcpServers: HostMcpServerConfig[] = []
  const storage = options.storage ?? new Map<string, unknown>()
  const prefix = `${options.plugin.name}:`

  const context: CapabilityPluginContext = {
    apiVersion: CAPABILITY_HOST_API_VERSION,
    plugin: options.plugin,
    tools: {
      register(spec) {
        tools.push(spec)
        return () => {
          const index = tools.indexOf(spec)
          if (index >= 0) tools.splice(index, 1)
        }
      },
    },
    skills: {
      register(def) {
        skills.push(def)
        return () => {
          const index = skills.indexOf(def)
          if (index >= 0) skills.splice(index, 1)
        }
      },
    },
    mcp: {
      registerServer(config) {
        mcpServers.push(config)
        return () => {
          const index = mcpServers.indexOf(config)
          if (index >= 0) mcpServers.splice(index, 1)
        }
      },
    },
    log: {
      info(message) {
        options.logger?.info(`[plugin:${options.plugin.name}] ${message}`)
      },
      warn(message, extra) {
        options.logger?.warn(`[plugin:${options.plugin.name}] ${message}`, extra)
      },
    },
    storage: {
      async get(key) {
        return storage.get(prefix + key)
      },
      async set(key, value) {
        storage.set(prefix + key, value)
      },
    },
    audit: {
      async emit(action, detail) {
        await options.audit?.({ action: `plugin.${action}`, detail })
      },
    },
  }

  return {
    context,
    sink: {
      get tools() {
        return tools
      },
      get skills() {
        return skills
      },
      get mcpServers() {
        return mcpServers
      },
    },
  }
}

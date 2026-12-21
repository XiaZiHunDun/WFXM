/**
 * Phase 15：默认 no-op 管理器。
 *
 * 没有配置能力存储的环境（测试、CLI 一次性运行）不需要新表；Wiring 默认
 * 注入它，调用方不必到处判空。
 */
import { DEFAULT_CAPABILITY_POLICY } from "./policy.js"
import { createSkillRegistry } from "../skills/skill-registry.js"
import type { CapabilityManager } from "./manager.js"

export function createNoopCapabilityManager(): CapabilityManager {
  const notSupported = { ok: false as const, reason: "capability manager is not configured" }
  return {
    version: 0,
    list: () => [],
    get: () => null,
    listRequests: async () => [],
    requestInstall: async () => notSupported,
    upgrade: async () => notSupported,
    rollback: async () => notSupported,
    approve: async () => notSupported,
    reject: async () => undefined,
    enable: async () => notSupported,
    disable: async () => notSupported,
    uninstall: async () => notSupported,
    reload: async () => undefined,
    effectivePolicy: () => DEFAULT_CAPABILITY_POLICY,
    updatePolicy: async () => notSupported,
    rollbackPolicy: async () => notSupported,
    skillRegistryFor: (cwd) => createSkillRegistry({ cwd }),
    projectRoot: () => null,
    exposure: () => ({ toolNames: [], diagnostics: [] }),
    dispose: async () => undefined,
  }
}

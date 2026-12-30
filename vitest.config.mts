import { defineConfig } from "vitest/config"
import { resolve } from "path"

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "cli/**/*.test.ts",
      "tests/**/*.test.ts",
      "tests/e2e/**/*.test.ts",
      "scripts/**/*.test.{ts,mjs}",
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.turbo/**",
      "**/*.tsbuildinfo",
      // Uses node:test directly and is executed by `node --test` in CI.
      "scripts/release-eval-policy.test.mjs",
      "scripts/verify-release-assets.test.mjs",
      // 真人模拟 fixture 是独立示例项目，其测试由场景内 `pnpm test` 运行。
      "scripts/acceptance/human-sim/fixtures/**",
    ],
    coverage: {
      provider: "v8",
      include: [
        "packages/domain/src/**/*.ts",
        "packages/ports/src/**/*.ts",
        "packages/runtime/src/**/*.ts",
        "packages/persistence/src/**/*.ts",
        "packages/adapters/src/**/*.ts",
        "apps/api/src/**/*.ts",
      ],
      exclude: ["**/*.test.ts", "**/index.ts"],
      thresholds: {
        branches: 60,
        functions: 70,
        lines: 70,
        statements: 70,
      },
    },
    testTimeout: 10_000,
    hookTimeout: 10_000,
    // 限制本地高核机器上的并发 worker 数，降低 PGlite/WASM 与计时类用例
    // 因过载导致的偶发超时；CI 2 核 runner 不受上限影响。
    minWorkers: 1,
    maxWorkers: 4,
  },
  resolve: {
    alias: [
      {
        find: "@butler/domain/runtime.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/runtime/index.ts"),
      },
      {
        find: "@butler/domain/governance/types.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/governance/types.ts"),
      },
      {
        find: "@butler/domain/governance/wechat-network-hosts.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/governance/wechat-network-hosts.ts",
        ),
      },
      {
        find: "@butler/domain/governance/grant-network-hosts.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/governance/grant-network-hosts.ts",
        ),
      },
      {
        find: "@butler/domain/governance/network-allowlist.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/governance/network-allowlist.ts",
        ),
      },
      {
        find: "@butler/domain/governance/mcp-tool-capability.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/governance/mcp-tool-capability.ts",
        ),
      },
      {
        find: "@butler/domain/mcp/manifest.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/mcp/manifest.ts"),
      },
      {
        find: "@butler/domain/capability.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/capability/index.ts"),
      },
      {
        find: "@butler/domain/knowledge/auto-promote.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/knowledge/auto-promote.ts"),
      },
      {
        find: "@butler/domain/knowledge/candidate-expires.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/candidate-expires.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/dedup.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/knowledge/dedup.ts"),
      },
      {
        find: "@butler/domain/knowledge/durable-memory.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/durable-memory.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/artifact.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/knowledge/artifact.ts"),
      },
      {
        find: "@butler/domain/knowledge/attachment.js",
        replacement: resolve(import.meta.dirname, "packages/domain/src/knowledge/attachment.ts"),
      },
      {
        find: "@butler/domain/knowledge/memory-llm-intake.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/memory-llm-intake.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/memory-proposal.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/memory-proposal.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/durable-memory-profile.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/durable-memory-profile.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/memory-supersession.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/memory-supersession.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/document-ingest.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/document-ingest.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/project-knowledge.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/project-knowledge.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/project-knowledge-sources.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/project-knowledge-sources.ts",
        ),
      },
      {
        find: "@butler/domain/knowledge/task-procedure.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/knowledge/task-procedure.ts",
        ),
      },
      {
        find: "@butler/domain/observability/local-trace.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/observability/local-trace.ts",
        ),
      },
      {
        find: "@butler/domain/observability/error-codes.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/observability/error-codes.ts",
        ),
      },
      {
        find: "@butler/domain/observability/scenario-draft.js",
        replacement: resolve(
          import.meta.dirname,
          "packages/domain/src/observability/scenario-draft.ts",
        ),
      },
      {
        find: "@butler/domain",
        replacement: resolve(import.meta.dirname, "packages/domain/src/index.ts"),
      },
      {
        find: "@butler/runtime",
        replacement: resolve(import.meta.dirname, "packages/runtime/src"),
      },
      {
        find: "@butler/persistence",
        replacement: resolve(import.meta.dirname, "packages/persistence/src"),
      },
      { find: "@butler/ports", replacement: resolve(import.meta.dirname, "packages/ports/src") },
      { find: "@butler/shared", replacement: resolve(import.meta.dirname, "packages/shared/src") },
      // 子路径别名必须排在 "@butler/adapters" 前缀别名之前，否则会拼成
      // packages/adapters/src/config.js（不存在）。
      {
        find: "@butler/adapters/config.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/config/index.ts"),
      },
      {
        find: "@butler/adapters",
        replacement: resolve(import.meta.dirname, "packages/adapters/src"),
      },
      {
        find: "@butler/adapters/mcp/client.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/mcp/client.ts"),
      },
      {
        find: "@butler/adapters/mcp/http-transport.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/mcp/http-transport.ts"),
      },
      {
        find: "@butler/adapters/mcp/stdio-transport.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/mcp/stdio-transport.ts"),
      },
      {
        find: "@butler/adapters/mcp/sse-transport.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/mcp/sse-transport.ts"),
      },
      {
        find: "@butler/adapters/mcp/session.js",
        replacement: resolve(import.meta.dirname, "packages/adapters/src/mcp/session.ts"),
      },
      {
        find: "@butler/migration",
        replacement: resolve(import.meta.dirname, "packages/migration/src"),
      },
      {
        find: "@butler/api/bootstrap-wiring.js",
        replacement: resolve(import.meta.dirname, "apps/api/src/bootstrap/bootstrap-wiring.ts"),
      },
      {
        find: "@butler/api/cli-run.js",
        replacement: resolve(import.meta.dirname, "apps/api/src/bootstrap/cli-run.ts"),
      },
      { find: "@butler/api", replacement: resolve(import.meta.dirname, "apps/api/src") },
      { find: "@butler/cli", replacement: resolve(import.meta.dirname, "cli/src") },
    ],
  },
})

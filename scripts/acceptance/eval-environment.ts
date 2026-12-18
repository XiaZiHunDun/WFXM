/**
 * P22-A/B 真实 LLM 评测共享环境。
 *
 * 评测要衡量「模型会不会选对工具」，而不是「评测环境有没有把工具/工作区给全」：
 *   - 工作区：复制一份 fixture 工作区并补 README，让 `read_file`/`list_dir` 等
 *     文件类用例有真实项目上下文；
 *   - MCP 只读能力：用临时 manifest + `BUTLER_V5_MCP_TOOL_NAMES` 走 MCP stub，
 *     挂载 `open_meteo` 与 `github` 两个 server，让 `weather_forecast` /
 *     `git_list_issues` 等 P20 能力别名出现在模型工具面里（不联网、不落 key）。
 *     stub 模式下调用会返回「暂不可用」，但工具轨迹仍会被记录与判分。
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { makeAcceptanceApp, type AcceptanceApp } from "../../tests/acceptance/harness.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const WORKSPACE_FIXTURE = join(REPO_ROOT, "scripts/acceptance/human-sim/fixtures/workspace")

const MCP_STUB_SERVERS: ReadonlyArray<{
  readonly id: string
  readonly tools: readonly string[]
}> = [
  { id: "open_meteo", tools: ["geocoding", "weather_forecast", "air_quality"] },
  {
    id: "github",
    tools: [
      "list_issues",
      "search_issues",
      "get_pull_request",
      "list_pull_requests",
      "get_pull_request_status",
    ],
  },
]

const README = `# Eval Project

- [ ] 整理发布说明
- [ ] 补齐回归测试
- [ ] 清理旧 TODO
`

export interface EvalAppEnvironment {
  readonly app: AcceptanceApp
  readonly workspaceRoot: string
  readonly mcpManifestPath: string
  close(): Promise<void>
}

export function evalMcpManifest(): {
  readonly version: 1
  readonly servers: ReadonlyArray<{
    readonly id: string
    readonly transport: "stdio"
    readonly tools: ReadonlyArray<{ readonly name: string; readonly risk: "low" }>
  }>
} {
  return {
    version: 1,
    servers: MCP_STUB_SERVERS.map((server) => ({
      id: server.id,
      transport: "stdio",
      tools: server.tools.map((name) => ({ name, risk: "low" })),
    })),
  }
}

export function evalMcpStubToolNames(): readonly string[] {
  return [...new Set(MCP_STUB_SERVERS.flatMap((server) => server.tools))]
}

export async function createEvalAppEnvironment(): Promise<EvalAppEnvironment> {
  const root = mkdtempSync(join(tmpdir(), "wb-eval-env-"))
  const workspaceRoot = join(root, "workspace")
  mkdirSync(workspaceRoot, { recursive: true })
  cpSync(WORKSPACE_FIXTURE, workspaceRoot, { recursive: true })
  writeFileSync(join(workspaceRoot, "README.md"), README, "utf8")

  const mcpManifestPath = join(root, "mcp-manifest.json")
  writeFileSync(mcpManifestPath, `${JSON.stringify(evalMcpManifest(), null, 2)}\n`, "utf8")

  const app = await makeAcceptanceApp({
    noFixture: true,
    workspaceRoot,
    overrides: {
      BUTLER_V5_MCP_ENABLED: "1",
      BUTLER_V5_MCP_MANIFEST_PATH: mcpManifestPath,
      BUTLER_V5_MCP_TOOL_NAMES: evalMcpStubToolNames().join(","),
      // 占位名只用于进入 MCP 桥梁分支并注册稳定能力别名，避免把底层
      // `mcp_open_meteo_*` 原始工具暴露给模型干扰工具选择评测。
      BUTLER_V5_MCP_READONLY_TOOLS: "mcp_eval_stub_placeholder",
      BUTLER_V5_MCP_SERVER_ID: "",
      BUTLER_V5_MCP_URL: "",
      BUTLER_V5_MCP_COMMAND: "",
      BUTLER_V5_MCP_TRANSPORT: "",
      BUTLER_V5_MCP_ARGS: "",
    },
  })

  async function close(): Promise<void> {
    try {
      await app.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  return { app, workspaceRoot, mcpManifestPath, close }
}

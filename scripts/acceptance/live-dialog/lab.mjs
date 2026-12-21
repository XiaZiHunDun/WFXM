#!/usr/bin/env node
/**
 * WFXM 隔离实时对话环境（live-dialog lab）。
 *
 * 启动一份独立数据目录 + 独立端口的部署网关（current/index.js），并接入
 * human-sim 的 iLink mock；不会触碰生产网关实例和真实微信。
 *
 * 用法：
 *   node scripts/acceptance/live-dialog/lab.mjs \
 *     --deploy-dir /path/to/wfxm-deploy \
 *     --project LingWen1,灵文1号=/tmp/lingwen-worktree:灵文:docs/STATUS.md
 *
 * 启动后会在 --out/info.json 写入连接信息，供 say.mjs 使用；
 * 前台常驻，Ctrl+C / SIGTERM 会同时回收网关与 mock。
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { FIXTURE_PROJECT_ID, REPO_ROOT, resolveGatewayCommand } from "../human-sim/lib/config.mjs"
import { buildIsolatedGatewayEnv } from "../human-sim/lib/gateway.mjs"
import { startMock } from "../human-sim/lib/mock.mjs"
import { getJson, sleep, spawnLogged, stopChild, waitFor } from "../human-sim/lib/process.mjs"

const HELP = `WFXM 隔离实时对话环境

用法：node scripts/acceptance/live-dialog/lab.mjs --deploy-dir <dir> [选项]

选项：
  --deploy-dir <dir>   部署目录（默认 WFXM_LIVE_DEPLOY_DIR / WFXM_HUMAN_SIM_DEPLOY_DIR / 仓库根）
  --out <dir>          隔离产物根目录（默认 .scratch/live-dialog；每次启动会清空）
  --project <spec>     额外项目，可重复：Id1,Id2=<项目根>[:<展示名>[:<知识文件相对路径>]]
  --user <id>          模拟微信用户 id（默认 owner-live-dialog）
  --api-port <port>    隔离网关 HTTP 端口（默认 3360）
  --ws-port <port>     隔离网关 WS 端口（默认 3361）
  --mock-port <port>   iLink mock 端口（默认 9960）
  --config <file>      网关 config.yaml（默认 <deploy-dir>/config.yaml，其次仓库根）
  --credentials <file> 网关 credentials.yaml（默认 <deploy-dir>/credentials.yaml，其次仓库根）
  -h, --help           显示帮助

说明：
  - 只读取配置与凭据路径，不复制/打印密钥；
  - 绝不向生产端口（默认 3010）发送任何入站消息；
  - --out 下会生成 session/（pglite、日志、outbox）与 info.json。`

const argv = process.argv.slice(2)
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(HELP)
  process.exit(0)
}

function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

function projectFlags() {
  const values = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--project" && argv[index + 1] !== undefined) values.push(argv[index + 1])
  }
  return values
}

function parsePositiveInt(raw, name, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 必须是正整数：${raw}`)
  return value
}

function parseProjects(specs) {
  const projects = []
  for (const spec of specs) {
    const eq = spec.indexOf("=")
    if (eq <= 0) throw new Error(`--project 格式应为 Id1,Id2=<root>[:label[:readmeRel]]：${spec}`)
    const ids = spec
      .slice(0, eq)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
    const parts = spec.slice(eq + 1).split(":")
    const root = resolve(parts[0] ?? "")
    if (ids.length === 0 || !existsSync(root)) throw new Error(`项目根不存在：${spec}`)
    const label = (parts[1] ?? ids[0]).trim() || ids[0]
    const explicitReadme = parts[2]?.trim()
    const readmeCandidates = explicitReadme
      ? [join(root, explicitReadme)]
      : [join(root, "docs/STATUS.md"), join(root, "README.md")]
    const readmePath = readmeCandidates.find((path) => existsSync(path)) ?? readmeCandidates[0]
    for (const id of ids) projects.push({ id, label, root, readmePath })
  }
  return projects
}

function resolveFile(explicit, envName, candidates, kind) {
  const candidate = explicit ?? process.env[envName] ?? candidates.find((path) => existsSync(path))
  if (!candidate || !existsSync(resolve(candidate))) {
    throw new Error(`找不到${kind}：${candidate ?? "未指定"}（可用命令行参数指定）`)
  }
  return resolve(candidate)
}

const deployDir = resolve(
  flag(
    "deploy-dir",
    process.env["WFXM_LIVE_DEPLOY_DIR"] ?? process.env["WFXM_HUMAN_SIM_DEPLOY_DIR"] ?? REPO_ROOT,
  ),
)
const outRoot = resolve(
  flag("out", process.env["WFXM_LIVE_OUT"] ?? join(REPO_ROOT, ".scratch/live-dialog")),
)
const user = flag("user", process.env["WFXM_LIVE_USER"] ?? "owner-live-dialog")
const apiPort = parsePositiveInt(
  flag("api-port", process.env["WFXM_LIVE_API_PORT"]),
  "--api-port",
  3360,
)
const wsPort = parsePositiveInt(
  flag("ws-port", process.env["WFXM_LIVE_WS_PORT"]),
  "--ws-port",
  3361,
)
const mockPort = parsePositiveInt(
  flag("mock-port", process.env["WFXM_LIVE_MOCK_PORT"]),
  "--mock-port",
  9960,
)
const configPath = resolveFile(
  flag("config"),
  "WFXM_LIVE_CONFIG",
  [join(deployDir, "config.yaml"), join(REPO_ROOT, "config.yaml")],
  "配置文件",
)
const credentialsPath = resolveFile(
  flag("credentials"),
  "WFXM_LIVE_CREDENTIALS",
  [join(deployDir, "credentials.yaml"), join(REPO_ROOT, "credentials.yaml")],
  "凭据文件",
)
const gateway = resolveGatewayCommand(deployDir)
const customProjects = parseProjects(projectFlags())

rmSync(outRoot, { recursive: true, force: true })
const runDir = join(outRoot, "session")
const workspaceRoot = join(runDir, "ws")
const fixtureProjectDir = join(runDir, "projects", FIXTURE_PROJECT_ID)
const activeProjectPath = join(runDir, "active-project.json")
mkdirSync(workspaceRoot, { recursive: true })
mkdirSync(join(runDir, "ws-ledger"), { recursive: true })
mkdirSync(join(runDir, "config"), { recursive: true })
mkdirSync(fixtureProjectDir, { recursive: true })
writeFileSync(activeProjectPath, "{}\n", "utf8")

const projectPathsPath = join(runDir, "wechat-project-paths.json")
const projectPaths = {
  version: 1,
  projects: {
    wechat: { label: "WFXM", readmePath: join(workspaceRoot, "README.md") },
    ...Object.fromEntries(
      customProjects.map((project) => [
        project.id,
        { label: project.label, readmePath: project.readmePath },
      ]),
    ),
  },
}
writeFileSync(projectPathsPath, JSON.stringify(projectPaths, null, 2), "utf8")

const log = (line) => console.log(`[lab] ${line}`)
let mock
let gatewayProc

const stopAll = async () => {
  if (gatewayProc) await stopChild(gatewayProc).catch(() => undefined)
  if (mock) await mock.stop().catch(() => undefined)
}

try {
  mock = await startMock({
    port: mockPort,
    repoRoot: REPO_ROOT,
    logPath: join(runDir, "mock.log"),
    outboxPath: join(runDir, "outbox.jsonl"),
    activeProjectPath,
    projects: [
      { id: "wechat", label: "WFXM" },
      ...customProjects.map((project) => ({ id: project.id, label: project.label })),
    ],
    defaultUser: user,
    log,
  })

  const config = {
    repoRoot: REPO_ROOT,
    deployDir,
    configPath,
    credentialsPath,
    gateway,
  }
  const env = buildIsolatedGatewayEnv({
    config,
    runDir,
    apiPort,
    wsPort,
    mockBaseUrl: mock.baseUrl,
    workspaceRoot,
    fixtureProjectDir,
    ownerIds: [user],
  })
  env.BUTLER_V5_PROJECT_ROOTS = JSON.stringify({
    wechat: workspaceRoot,
    ...Object.fromEntries(customProjects.map((project) => [project.id, project.root])),
  })
  env.BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP = [
    `wechat:${projectPaths.projects.wechat.label}`,
    ...customProjects.map((project) => `${project.id}:${project.label}`),
  ].join(",")
  env.BUTLER_V5_WECHAT_PROJECT_PATHS = projectPathsPath
  env.BUTLER_V5_PROJECT_KNOWLEDGE = "1"
  env.BUTLER_V5_TURN_TRACES = "1"
  env.BUTLER_V5_RUN_NOTIFY_ENABLED = "1"
  env.BUTLER_V5_TASK_RUN_ASYNC = "1"

  const logPath = join(runDir, "gateway.log")
  gatewayProc = spawnLogged(gateway.cmd, gateway.args, {
    cwd: gateway.cwd,
    env,
    logPath,
  })
  const baseUrl = `http://127.0.0.1:${apiPort}`
  const up = await waitFor(
    async () => {
      if (gatewayProc.exitCode !== null) return false
      return (await getJson(`${baseUrl}/health`, 3000)).ok
    },
    { timeoutMs: 45000, intervalMs: 300 },
  )
  if (!up) {
    await stopAll()
    throw new Error(
      `网关未就绪（exit=${gatewayProc.exitCode}，端口 ${apiPort} 可能被占用）：\n${gatewayProc.tail()}`,
    )
  }
  await sleep(300)
  const info = {
    apiBaseUrl: baseUrl,
    mockBaseUrl: mock.baseUrl,
    user,
    outRoot,
    runDir,
    gatewayLog: logPath,
    mockLog: join(runDir, "mock.log"),
    outboxPath: join(runDir, "outbox.jsonl"),
    gatewayPid: gatewayProc.pid,
    deployDir,
    projects: projectPaths.projects,
  }
  writeFileSync(join(outRoot, "info.json"), JSON.stringify(info, null, 2), "utf8")
  const health = await getJson(`${baseUrl}/health`)
  log(`READY api=${baseUrl} mock=${mock.baseUrl} user=${user}`)
  log(`HEALTH ${JSON.stringify(health.body)}`)
  log(`INFO ${join(outRoot, "info.json")}`)
} catch (error) {
  log(`FATAL ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  await stopAll()
  process.exit(1)
}

const shutdown = async () => {
  log("shutting down")
  await stopAll()
  process.exit(0)
}
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
await new Promise(() => {})

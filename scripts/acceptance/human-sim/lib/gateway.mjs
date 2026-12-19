import { join } from "node:path"
import { FIXTURE_PROJECT_ID, FIXTURE_PROJECT_LABEL } from "./config.mjs"
import { getJson, spawnLogged, stopChild, waitFor } from "./process.mjs"

const STRIPPED_PROVIDER_ENV = [
  "DEEPSEEK_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MINIMAX_BASE_URL",
  "DEEPSEEK_BASE_URL",
  "BUTLER_V5_MODEL_CONFIG",
  "BUTLER_V5_MODEL_PLAN_PROVIDER",
  "BUTLER_V5_MODEL_PLAN",
  "BUTLER_V5_MODEL_EXEC_PROVIDER",
  "BUTLER_V5_MODEL_EXEC",
]

export function buildIsolatedGatewayEnv({
  config,
  runDir,
  apiPort,
  wsPort,
  mockBaseUrl,
  workspaceRoot,
  fixtureProjectDir,
  ownerIds,
}) {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(apiPort),
    WS_PORT: String(wsPort),
    BUTLER_ENV_FILE: join(runDir, "no.env"),
    XDG_CONFIG_HOME: join(runDir, "config"),
    HOME: process.env.HOME,
    BUTLER_V5_PID_FILE: join(runDir, "butler.pid"),
    BUTLER_V5_LOG_FILE: join(runDir, "butler.log"),
    BUTLER_V5_PGLITE_DATA_DIR: join(runDir, "pglite"),
    BUTLER_V5_MEMORY_PATH: join(runDir, "memory.json"),
    BUTLER_V5_ATTACHMENTS_DIR: join(runDir, "attachments"),
    BUTLER_V5_ILINK_SYNC_BUF_PATH: join(runDir, "ilink-sync.txt"),
    BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE: join(runDir, "active-project.json"),
    BUTLER_V5_WECHAT_SESSION_STATE: join(runDir, "session-state.json"),
    BUTLER_V5_WORKSPACE_ROOT: workspaceRoot,
    BUTLER_V5_SANDBOX_WORKSPACE_ROOT: workspaceRoot,
    BUTLER_V5_PROJECT_ROOTS: JSON.stringify({
      wechat: workspaceRoot,
      ledger: join(runDir, "ws-ledger"),
      [FIXTURE_PROJECT_ID]: fixtureProjectDir,
    }),
    BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP: `wechat:WFXM,ledger:Ledger,${FIXTURE_PROJECT_ID}:${FIXTURE_PROJECT_LABEL}`,
    BUTLER_V5_PROJECT_KNOWLEDGE: "1",
    BUTLER_V5_MCP_ENABLED: "0",
    BUTLER_V5_INTAKE_LLM: "0",
    // 与生产默认一致启用本地记忆（路径已隔离到 runDir/memory.json）；
    // 关闭会让 recall_durable_memory 从工具面消失，导致记忆类用例失真。
    BUTLER_V5_MEMORY_MODE: "local",
    BUTLER_V5_ILINK_ENABLED: "1",
    WECHAT_TOKEN: "mock-token",
    ILINK_BASE_URL: mockBaseUrl,
    WECHAT_BASE_URL: mockBaseUrl,
    BUTLER_V5_INBOUND_ALLOW_PRIVATE_HOSTS: "1",
    WECHAT_DM_POLICY: "open",
    BUTLER_OWNER_WECHAT_ID: ownerIds.join(","),
    BUTLER_V5_INBOUND_SHARED_SECRET: "test-inbound-secret-ilink",
    BUTLER_V5_RUN_NOTIFY_ENABLED: "1",
    BUTLER_V5_TASK_RUN_ASYNC: "1",
    BUTLER_V5_TURN_TRACES: "1",
    BUTLER_V5_SUBAGENT_WORKER_INTERVAL_MS: "500",
    WFXM_CONFIG: config.configPath,
    WFXM_CREDENTIALS: config.credentialsPath,
    BUTLER_V5_PI_MAX_TOKENS: "4096",
    BUTLER_V5_OUTBOUND_SUMMARY: "0",
  }
  for (const key of STRIPPED_PROVIDER_ENV) delete env[key]
  return env
}

export async function launchGateway({ config, env, logPath }) {
  const { cmd, args, cwd } = config.gateway
  const proc = spawnLogged(cmd, args, { cwd, env, logPath })
  const baseUrl = `http://127.0.0.1:${config.ports.api}`
  const up = await waitFor(
    async () => {
      if (proc.exitCode !== null) return false
      return (await getJson(`${baseUrl}/healthz`, 3000)).ok
    },
    { timeoutMs: 45000, intervalMs: 300 },
  )
  if (!up) {
    await stopChild(proc)
    throw new Error(`网关未就绪（exit=${proc.exitCode}）：\n${proc.tail()}`)
  }
  return { proc, baseUrl, stop: () => stopChild(proc) }
}

export function createAdminApi(baseUrl) {
  return {
    getJson: (path, timeoutMs = 5000) => getJson(`${baseUrl}${path}`, timeoutMs),
  }
}

import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")
export const FIXTURE_PROJECT_ID = "sample-app"
export const FIXTURE_PROJECT_LABEL = "SampleApp"
export const ADMIN_USER = "wechat-mock-user"
export const FIXTURE_PROJECT_SOURCE = join(
  REPO_ROOT,
  "scripts/acceptance/human-sim/fixtures/sample-app",
)
export const WORKSPACE_FIXTURE_SOURCE = join(
  REPO_ROOT,
  "scripts/acceptance/human-sim/fixtures/workspace",
)

const VERSION = "0.1.0"
const DEFAULT_JUDGE_URLS = {
  minimax: "https://api.minimaxi.com/v1/chat/completions",
  deepseek: "https://api.deepseek.com/chat/completions",
}

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null
}

function resolveEnvRef(value, env) {
  const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)
  if (!match) return value
  return env[match[1]] ?? ""
}

function unquote(value) {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function readProviderKeyFromYaml(text, provider, env = process.env) {
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    const header = /^(\s*)([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line)
    if (!header || header[2] !== provider) continue
    const baseIndent = header[1].length
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      const candidate = lines[inner] ?? ""
      if (candidate.trim() === "" || candidate.trim().startsWith("#")) continue
      const indent = /^(\s*)/.exec(candidate)?.[1].length ?? 0
      if (indent <= baseIndent) break
      const apiKey = /^\s*apiKey:\s*(.+?)\s*$/.exec(candidate)
      if (!apiKey) continue
      return resolveEnvRef(unquote(apiKey[1]), env)
    }
  }
  return null
}

export function resolveGatewayCommand(deployDir) {
  const deployed = join(deployDir, "current/index.js")
  if (existsSync(deployed)) {
    return { cmd: process.execPath, args: [deployed, "start"], cwd: deployDir }
  }
  const dist = join(deployDir, "cli/dist/index.js")
  if (existsSync(dist)) {
    return { cmd: process.execPath, args: [dist, "start"], cwd: deployDir }
  }
  const source = join(deployDir, "cli/src/index.ts")
  if (existsSync(source)) {
    return {
      cmd: "pnpm",
      args: ["exec", "tsx", "cli/src/index.ts", "start"],
      cwd: deployDir,
    }
  }
  throw new Error(
    `找不到网关入口：${deployDir} 下没有 current/index.js、cli/dist/index.js 或 cli/src/index.ts`,
  )
}

function parsePositiveInt(name, raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`${name} 必须是 1-65535 的整数：${raw}`)
  }
  return value
}

export function parseCliArgs(argv, env = process.env) {
  const cli = {
    help: false,
    list: false,
    only: [],
    out: null,
    deployDir: null,
    config: null,
    credentials: null,
    judgeProvider: null,
    judgeUrl: null,
    judgeModel: null,
    sample: null,
    seed: null,
    corpus: false,
    regressions: [],
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (!value || value.startsWith("--")) throw new Error(`${arg} 需要一个参数`)
      index += 1
      return value
    }
    if (arg === "--help" || arg === "-h") cli.help = true
    else if (arg === "--list") cli.list = true
    else if (arg === "--only" || arg === "--scenario") {
      cli.only.push(
        ...next()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      )
    } else if (arg === "--out") cli.out = next()
    else if (arg === "--deploy-dir") cli.deployDir = next()
    else if (arg === "--config") cli.config = next()
    else if (arg === "--credentials") cli.credentials = next()
    else if (arg === "--judge-provider") cli.judgeProvider = next()
    else if (arg === "--judge-url") cli.judgeUrl = next()
    else if (arg === "--judge-model") cli.judgeModel = next()
    else if (arg === "--sample") {
      const raw = next()
      const value = Number(raw)
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`--sample 必须是正整数：${raw}`)
      }
      cli.sample = value
    } else if (arg === "--seed") cli.seed = next()
    else if (arg === "--corpus") cli.corpus = true
    else if (arg === "--regressions") {
      cli.regressions.push(
        ...next()
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean),
      )
    } else throw new Error(`未知参数：${arg}（用 --help 查看用法）`)
  }
  return { ...cli, env }
}

export function resolveConfig(cli) {
  const env = cli.env ?? process.env
  const repoRoot = REPO_ROOT
  const deployDir = resolve(cli.deployDir ?? env["WFXM_HUMAN_SIM_DEPLOY_DIR"] ?? repoRoot)
  const gateway = resolveGatewayCommand(deployDir)

  const configCandidate =
    cli.config ??
    env["WFXM_HUMAN_SIM_CONFIG"] ??
    firstExisting([join(deployDir, "config.yaml"), join(repoRoot, "config.yaml")])
  if (!configCandidate || !existsSync(resolve(configCandidate))) {
    throw new Error(
      `找不到配置文件：${configCandidate ?? "未指定"}（可用 --config 或 WFXM_HUMAN_SIM_CONFIG 指定）`,
    )
  }
  const configPath = resolve(configCandidate)

  const credentialsCandidate =
    cli.credentials ??
    env["WFXM_HUMAN_SIM_CREDENTIALS"] ??
    firstExisting([join(deployDir, "credentials.yaml"), join(repoRoot, "credentials.yaml")])
  if (!credentialsCandidate || !existsSync(resolve(credentialsCandidate))) {
    throw new Error(
      `找不到凭据文件：${credentialsCandidate ?? "未指定"}（可用 --credentials 或 WFXM_HUMAN_SIM_CREDENTIALS 指定）`,
    )
  }
  const credentialsPath = resolve(credentialsCandidate)

  const judgeProvider = cli.judgeProvider ?? env["WFXM_HUMAN_SIM_JUDGE_PROVIDER"] ?? "minimax"
  const credentialsText = readFileSync(credentialsPath, "utf8")
  const explicitJudgeKey = (env["WFXM_HUMAN_SIM_JUDGE_API_KEY"] ?? "").trim()
  const judgeApiKey =
    explicitJudgeKey || readProviderKeyFromYaml(credentialsText, judgeProvider, env)
  if (!judgeApiKey) {
    throw new Error(
      `未找到语义评审凭据：credentials 中没有 provider=${judgeProvider} 的 apiKey，且未设置 WFXM_HUMAN_SIM_JUDGE_API_KEY`,
    )
  }
  const judgeUrl =
    cli.judgeUrl ?? env["WFXM_HUMAN_SIM_JUDGE_URL"] ?? DEFAULT_JUDGE_URLS[judgeProvider]
  if (!judgeUrl) {
    throw new Error(
      `未知 judge provider=${judgeProvider}，请设置 WFXM_HUMAN_SIM_JUDGE_URL 或 --judge-url`,
    )
  }
  const judgeModel = cli.judgeModel ?? env["WFXM_HUMAN_SIM_JUDGE_MODEL"] ?? "deepseek-flash"

  const outRoot = resolve(
    cli.out ?? env["WFXM_HUMAN_SIM_OUT"] ?? join(repoRoot, ".scratch/human-sim"),
  )
  const sampleRaw = cli.sample ?? env["WFXM_HUMAN_SIM_SAMPLE"] ?? null
  const sample =
    sampleRaw === null || sampleRaw === "" || sampleRaw === undefined ? null : Number(sampleRaw)
  if (sample !== null && (!Number.isInteger(sample) || sample <= 0)) {
    throw new Error(`WFXM_HUMAN_SIM_SAMPLE 必须是正整数：${sampleRaw}`)
  }
  const seed = cli.seed ?? env["WFXM_HUMAN_SIM_SEED"] ?? "1"
  const corpus =
    cli.corpus ||
    ["1", "true", "yes", "on"].includes(
      String(env["WFXM_HUMAN_SIM_CORPUS"] ?? "")
        .trim()
        .toLowerCase(),
    )
  const regressionDirs =
    cli.regressions.length > 0
      ? cli.regressions.map((dir) => resolve(repoRoot, dir))
      : [join(outRoot, "regressions"), join(repoRoot, "tests/acceptance/scenarios/drafts")]

  return {
    version: VERSION,
    repoRoot,
    deployDir,
    configPath,
    credentialsPath,
    outRoot,
    only: cli.only,
    list: cli.list,
    help: cli.help,
    sample,
    seed,
    corpus,
    regressionDirs,
    gateway,
    ports: {
      api: parsePositiveInt("WFXM_HUMAN_SIM_API_PORT", env["WFXM_HUMAN_SIM_API_PORT"], 3340),
      ws: parsePositiveInt("WFXM_HUMAN_SIM_WS_PORT", env["WFXM_HUMAN_SIM_WS_PORT"], 3341),
      mock: parsePositiveInt("WFXM_HUMAN_SIM_MOCK_PORT", env["WFXM_HUMAN_SIM_MOCK_PORT"], 9977),
    },
    judge: {
      provider: judgeProvider,
      url: judgeUrl,
      model: judgeModel,
      apiKey: judgeApiKey,
    },
    fixtureProjectSource: FIXTURE_PROJECT_SOURCE,
    workspaceFixtureSource: WORKSPACE_FIXTURE_SOURCE,
  }
}

export const HELP_TEXT = `WFXM 真人模拟测试（black-box：部署网关 + iLink Mock + 真实模型 + 语义评审）

用法：
  node scripts/acceptance/human-sim/run.mjs [选项]

选项：
  --deploy-dir <dir>   部署目录（默认 WFXM_HUMAN_SIM_DEPLOY_DIR 或仓库根）
                       优先 current/index.js，其次 cli/dist/index.js、cli/src/index.ts
  --config <file>      网关 config.yaml（默认 <deploy-dir>/config.yaml 或仓库根 config.yaml）
  --credentials <file> 凭据 credentials.yaml（默认 <deploy-dir>/credentials.yaml）
  --only <ids>         只跑指定场景，逗号分隔（如 h6,h10,corpus-12；按场景 id 匹配）
  --list               列出全部场景（配合 --corpus 可列语料生成场景）
  --out <dir>          产物根目录（默认 .scratch/human-sim）
  --corpus             加入 P22-A 语料/变体生成的场景（默认关闭，控制真实 LLM 成本）
  --sample <n>         对所有选中场景做确定性抽样，只跑 n 个
  --seed <s>           抽样与失败重试变体的种子（默认 1）
  --regressions <dirs> 回归注入目录，逗号分隔（默认 <out>/regressions 与 tests/acceptance/scenarios/drafts）
  --judge-provider <p> 语义评审 provider（默认 minimax，从 credentials.yaml 读 key）
  --judge-url <url>    语义评审 OpenAI-compatible endpoint
  --judge-model <m>    语义评审模型（默认 deepseek-flash）
  -h, --help           显示帮助

常用环境变量：
  WFXM_HUMAN_SIM_DEPLOY_DIR / WFXM_HUMAN_SIM_CONFIG / WFXM_HUMAN_SIM_CREDENTIALS
  WFXM_HUMAN_SIM_JUDGE_PROVIDER / WFXM_HUMAN_SIM_JUDGE_URL / WFXM_HUMAN_SIM_JUDGE_MODEL
  WFXM_HUMAN_SIM_JUDGE_API_KEY
  WFXM_HUMAN_SIM_API_PORT / WFXM_HUMAN_SIM_WS_PORT / WFXM_HUMAN_SIM_MOCK_PORT
  WFXM_HUMAN_SIM_OUT
  WFXM_HUMAN_SIM_CORPUS / WFXM_HUMAN_SIM_SAMPLE / WFXM_HUMAN_SIM_SEED

设计说明：
  - 每个场景使用独立模拟微信用户（human-sim-<场景id>），会话/待办/提醒/记忆互不污染。
  - 测试网关使用独立 PGlite/工作区/附件/会话状态目录，不触碰部署目录真实数据。
  - 凭据 key 不会写入日志或结果文件；产物包括 results.json/results.jsonl/transcript 日志。
  - 失败重试：生成场景 judge 失败时自动用口语/错别字变体复测，仍失败则写入 <out>/regressions/ 供下次自动回归注入。
`

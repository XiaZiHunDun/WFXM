#!/usr/bin/env node
/**
 * WFXM 真人模拟测试（reusable black-box human-simulation suite）。
 *
 * 设计目标：
 * - 真实链路：部署的网关产物 + iLink mock 模拟微信 + 真实 LLM + 语义评审。
 * - 隔离：每个场景使用独立模拟微信用户（会话/待办/提醒/记忆互不污染），
 *   网关数据目录全部落在本次运行产物目录内。
 * - 无隐藏状态：场景定义在 scenarios/*.mjs，断言分 deterministic / semantic-judge /
 *   dev-task-external-verify / safety-side-effect / negative-isolation。
 * - 可配置：部署目录、配置、凭据、端口、judge 模型均可通过 CLI 或环境变量覆盖；
 *   凭据 key 不写入日志与结果文件。
 *
 * 用法见 --help 或 docs/TESTS.md。
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { loadRegressionDescriptors, sampleScenarios } from "./lib/adaptive.mjs"
import {
  ADMIN_USER,
  FIXTURE_PROJECT_ID,
  FIXTURE_PROJECT_LABEL,
  HELP_TEXT,
  REPO_ROOT,
  parseCliArgs,
  resolveConfig,
} from "./lib/config.mjs"
import { loadEvalCorpus } from "./lib/corpus-loader.mjs"
import { copyDirectoryContents } from "./lib/fixture.mjs"
import { buildIsolatedGatewayEnv, launchGateway } from "./lib/gateway.mjs"
import { buildCorpusScenarios, buildRegressionScenarios } from "./lib/generated-scenarios.mjs"
import { createHarness } from "./lib/harness.mjs"
import { createJudge } from "./lib/judge.mjs"
import { startMock } from "./lib/mock.mjs"
import { getJson, sleep } from "./lib/process.mjs"
import { createReporter } from "./lib/reporter.mjs"
import { isErrorFallback } from "./lib/text.mjs"
import { scenarios, selectScenarios, validateScenarios } from "./scenarios/index.mjs"

function buildAllScenarios({ repoRoot, corpus, regressionDirs, seed, log }) {
  const list = [...scenarios]
  if (corpus) {
    const data = loadEvalCorpus(repoRoot)
    list.push(
      ...buildCorpusScenarios({
        cases: data.cases ?? [],
        variants: data.variants ?? [],
        options: { seed },
      }),
    )
  }
  const descriptors = loadRegressionDescriptors(regressionDirs, { log })
  list.push(...buildRegressionScenarios(descriptors, { seed }))
  const seen = new Set()
  const unique = []
  for (const item of list) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    unique.push(item)
  }
  return validateScenarios(unique)
}

function defaultRegressionDirs(repoRoot, outDir) {
  return [join(outDir, "regressions"), join(repoRoot, "tests/acceptance/scenarios/drafts")]
}

const cli = parseCliArgs(process.argv.slice(2), process.env)
if (cli.help) {
  process.stdout.write(HELP_TEXT)
  process.exit(0)
}

if (cli.list) {
  const outRoot = resolve(
    cli.out ?? cli.env?.["WFXM_HUMAN_SIM_OUT"] ?? join(REPO_ROOT, ".scratch/human-sim"),
  )
  const regressionDirs =
    cli.regressions.length > 0
      ? cli.regressions.map((dir) => resolve(REPO_ROOT, dir))
      : defaultRegressionDirs(REPO_ROOT, outRoot)
  const allScenarios = buildAllScenarios({
    repoRoot: REPO_ROOT,
    corpus: cli.corpus,
    regressionDirs,
    seed: cli.seed ?? "1",
  })
  for (const scenario of allScenarios) {
    process.stdout.write(`${scenario.id}\t${scenario.title}\n`)
  }
  process.exit(0)
}

const config = resolveConfig(cli)
const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const tmpDir = join(config.outRoot, `run-${stamp}`)
const workspaceRoot = join(tmpDir, "ws")
const fixtureProjectDir = join(tmpDir, "projects", FIXTURE_PROJECT_ID)
const activeProjectPath = join(tmpDir, "active-project.json")
const logPath = join(tmpDir, "harness.log")
const gatewayLog = join(tmpDir, "gateway.log")
const mockLog = join(tmpDir, "mock.log")
const judgeLog = join(tmpDir, "judge.jsonl")

mkdirSync(workspaceRoot, { recursive: true })
mkdirSync(join(tmpDir, "ws-ledger"), { recursive: true })
mkdirSync(join(tmpDir, "config"), { recursive: true })
mkdirSync(fixtureProjectDir, { recursive: true })
copyDirectoryContents(config.workspaceFixtureSource, workspaceRoot)
copyDirectoryContents(config.fixtureProjectSource, fixtureProjectDir)
writeFileSync(activeProjectPath, "{}\n", "utf8")

let gateway = null
let mock = null
let reporter = null

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`
  console.log(text)
  try {
    writeFileSync(logPath, `${text}\n`, { flag: "a" })
  } catch {
    // 日志落盘失败不阻断测试，控制台仍可见
  }
}

const allScenarios = buildAllScenarios({
  repoRoot: config.repoRoot,
  corpus: config.corpus,
  regressionDirs: config.regressionDirs,
  seed: config.seed,
  log,
})
const matched = selectScenarios(allScenarios, config.only)
if (matched.length === 0) {
  throw new Error(
    `没有匹配的场景：${config.only.join(",")}；可选：${allScenarios.map((item) => item.id).join(",")}`,
  )
}
const selected = sampleScenarios(matched, config.sample, config.seed)

try {
  reporter = createReporter({ tmpDir, log })
  const judgeClient = createJudge({
    url: config.judge.url,
    model: config.judge.model,
    apiKey: config.judge.apiKey,
    logFile: judgeLog,
    log,
  })

  log(`TMP=${tmpDir}`)
  log(
    `deployDir=${config.deployDir} config=${config.configPath} credentials=${config.credentialsPath}`,
  )
  log(
    `judge=${config.judge.provider}/${config.judge.model}; apiPort=${config.ports.api} mockPort=${config.ports.mock} (keys not logged)`,
  )
  log(`scenarios=${selected.map((item) => item.id).join(",")}`)
  log(
    `adaptive: matched=${matched.length} selected=${selected.length} sample=${config.sample ?? "all"} seed=${config.seed} corpus=${config.corpus} regressionDirs=${config.regressionDirs.join(",")}`,
  )

  mock = await startMock({
    port: config.ports.mock,
    repoRoot: config.repoRoot,
    logPath: mockLog,
    outboxPath: join(tmpDir, "outbox.jsonl"),
    activeProjectPath,
    projects: [
      { id: "wechat", label: "WFXM" },
      { id: "ledger", label: "Ledger" },
      { id: FIXTURE_PROJECT_ID, label: FIXTURE_PROJECT_LABEL },
    ],
    defaultUser: ADMIN_USER,
    log,
  })

  const ownerIds = [ADMIN_USER, ...selected.map((item) => `human-sim-${item.id}`)]
  const gatewayEnv = buildIsolatedGatewayEnv({
    config,
    runDir: tmpDir,
    apiPort: config.ports.api,
    wsPort: config.ports.ws,
    mockBaseUrl: mock.baseUrl,
    workspaceRoot,
    fixtureProjectDir,
    ownerIds,
  })
  gateway = await launchGateway({ config, env: gatewayEnv, logPath: gatewayLog })

  const harness = createHarness({
    config,
    reporter,
    judgeClient,
    mock,
    log,
    tmpDir,
    workspaceRoot,
    fixtureProjectDir,
  })

  const admin = harness.session(ADMIN_USER)
  const health = await getJson(`${gateway.baseUrl}/healthz`)
  reporter.record(
    "H00 网关健康",
    "GET /healthz",
    "ok",
    JSON.stringify(health.body),
    health.ok === true,
  )
  const configReply = (await admin.sendAndCollect("/config")).join("\n")
  reporter.record(
    "H00c /config 可用",
    "/config",
    "返回管家层/任务层模型配置",
    configReply,
    /管家层（plan）：/.test(configReply) &&
      /任务层（exec）：/.test(configReply) &&
      !isErrorFallback(configReply),
  )

  for (const scenario of selected) {
    log(`=== 场景 ${scenario.id}: ${scenario.title} ===`)
    const ctx = harness.session(`human-sim-${scenario.id}`)
    try {
      await scenario.run(ctx)
    } catch (err) {
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
      log(`SCENARIO ERROR ${scenario.id}: ${detail}`)
      reporter.record(
        `${scenario.id.toUpperCase()} 场景执行错误`,
        scenario.title,
        "场景无异常完成",
        detail.slice(0, 2000),
        false,
        "scenario-error",
      )
    }
  }

  const summary = reporter.summarize({
    version: config.version,
    deployDir: config.deployDir,
    configPath: config.configPath,
    judge: { provider: config.judge.provider, model: config.judge.model },
    scenarios: selected.map((item) => item.id),
    adaptive: {
      matched: matched.length,
      sample: config.sample,
      seed: config.seed,
      corpus: config.corpus,
    },
  })
  if (summary.failed > 0) process.exitCode = 2
} catch (err) {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
  console.error(`[human-sim] HARNESS ERROR: ${detail}`)
  if (gateway?.proc) console.error(`gateway tail:\n${gateway.proc.tail()}`)
  if (mock?.proc) console.error(`mock tail:\n${mock.proc.tail()}`)
  try {
    log(`HARNESS ERROR: ${detail}`)
  } catch {
    // ignore logging failure
  }
  process.exitCode = 1
} finally {
  try {
    if (gateway) await gateway.stop()
  } catch {
    // ignore cleanup failure
  }
  try {
    if (mock) await mock.stop()
  } catch {
    // ignore cleanup failure
  }
  await sleep(100)
  try {
    log(`DONE tmp=${tmpDir}`)
  } catch {
    // ignore
  }
}

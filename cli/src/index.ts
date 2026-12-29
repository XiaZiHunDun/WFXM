#!/usr/bin/env node
/* eslint-disable no-console -- CLI entrypoint: stdout/stderr is the product interface */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Command } from "commander"
import { serve } from "@hono/node-server"
import { findPreset, PROVIDER_PRESETS } from "@butler/ports/core/model-presets.js"
import {
  loadConfig,
  resolveConfigLocation,
  migrateLegacyEnv,
  validateConfigFile,
} from "./config/index.js"
import {
  blockingIssues,
  formatConfigIssue,
  parseConfigAssignment,
  resolveEditor,
  setConfigValue,
  setMailConfigFields,
  setMailPasswordValue,
  writeConfigText,
} from "./config-edit.js"
import {
  applyModelRef,
  describeModelRoles,
  isModelRole,
  MODEL_ROLES,
  parseModelRefInput,
} from "./model-cmd.js"
import { runWechatLogin } from "./wechat-login.js"
import { promptInitSelection } from "./onboarding/prompt.js"
import {
  applyWechatAnswers,
  askOwnerFallback,
  collectSetupAnswers,
  createSetupIo,
} from "./onboarding/setup.js"
import { collectMailSetupAnswers, mailFieldsFromAnswers } from "./mail-setup.js"
import { ask, askHidden } from "./onboarding/prompt-io.js"
import { checkForUpdate, guessInstallDir } from "./update-check.js"
import {
  buildInstallArgs,
  childEnvWithoutVersion,
  installerUrl,
  listInstalledVersions,
  normalizeVersionTag,
  planRollback,
  readCurrentVersion,
} from "./install-versions.js"
import { effectiveVersion } from "./version-info.js"
import {
  credentialsFromConfig,
  loadAndApplyConfig,
  loadProjectEnv,
  parseEnvFile,
  resolveEnvFilePath,
  runBackup,
  runDoctor,
  runInit,
  printPostInitStorageMigrationHint,
  runMigratePgliteToSqlite,
  runRestore,
  resolveMemoryOwnerSubject,
  saveConfig,
} from "./deploy-ops.js"
import {
  fetchHealth,
  getButlerStatus,
  readPid,
  removePidFile,
  resolvePidFile,
  startButlerDaemon,
  stopButler,
  waitForHealth,
  writePidFile,
} from "./runtime-control.js"

declare const __BUTLER_NPM_VERSION__: string | undefined

const program = new Command()

/**
 * 统一入口：--env 指向旧 env（CI/兼容），--config 指向新 config.yaml。
 * 两者都给时，env 只用于覆盖，config 是主配置。
 */
function prepareEnv(
  env?: string,
  configPath?: string,
  options: { allowMissingConfig?: boolean } = {},
): void {
  if (env) process.env["BUTLER_ENV_FILE"] = env
  if (configPath) process.env["WFXM_CONFIG"] = resolve(configPath)
  loadProjectEnv(process.env, process.cwd())
  // init 的目标文件本来就不存在，不应按「指定配置缺失」报错。
  if (
    options.allowMissingConfig === true &&
    configPath !== undefined &&
    !existsSync(resolve(configPath))
  ) {
    return
  }
  const applied = loadAndApplyConfig({
    env: process.env,
    cwd: process.cwd(),
    ...(configPath === undefined ? {} : { configPath }),
  })
  for (const issue of applied.issues) {
    if (issue.level === "error") {
      console.error(`配置错误 ${issue.path === "" ? "config" : issue.path}: ${issue.message}`)
    }
  }
}

/**
 * 打印配置检查结果并返回阻断项。
 * 没有配置文件（旧 env 模式）时视为无阻断，保持旧行为。
 */
function reportConfigBlocking(configPath: string): ReturnType<typeof blockingIssues> {
  if (!existsSync(configPath)) return []
  const issues = validateConfigFile(configPath)
  for (const issue of issues) console.log(formatConfigIssue(issue))
  return blockingIssues(issues)
}

/**
 * 配置有 error 时拒绝重启：旧进程继续服务，别把线上换成「一启动就崩」的配置。
 */
function assertRestartableConfig(configPath: string): void {
  const blocking = reportConfigBlocking(configPath)
  if (blocking.length === 0) return
  console.error(`配置有 ${blocking.length} 处错误，已拒绝重启；旧进程未动，改好后重试`)
  process.exit(1)
}

/** start 同样拒绝：配置本身坏了就不拉起进程，避免半启动后再被健康检查兜底。 */
export function assertStartableConfig(configPath: string): void {
  const blocking = reportConfigBlocking(configPath)
  if (blocking.length === 0) return
  console.error(`配置有 ${blocking.length} 处错误，已拒绝启动；修好后重试`)
  process.exit(1)
}

/** 停旧进程 → 起新进程 → 等健康检查；失败时把日志路径交回去。 */
async function restartService(env: NodeJS.ProcessEnv, envFile?: string): Promise<void> {
  const stop = await stopButler(env)
  if (!stop.stopped && stop.reason !== "not-running" && stop.reason !== "stale") {
    console.error(
      stop.reason === "not-butler"
        ? `refusing to stop pid=${stop.pid}: not a wfxm process`
        : `stop timed out for pid=${stop.pid}`,
    )
    process.exit(1)
  }
  const started = startButlerDaemon(env, envFile === undefined ? {} : { envFile })
  if (!(await waitForHealth(env))) {
    console.error(`restart failed; see ${started.logFile}`)
    process.exit(1)
  }
  console.log(`restarted pid=${started.pid} pidFile=${started.pidFile} log=${started.logFile}`)
}

/** 改完配置后本进程的 env 也要跟着换（端口/主机可能变了），再重启。 */
async function applyConfigAndRestart(
  configPath: string | undefined,
  envFile?: string,
): Promise<void> {
  loadAndApplyConfig({
    env: process.env,
    cwd: process.cwd(),
    ...(configPath === undefined ? {} : { configPath }),
    override: true,
  })
  await restartService(process.env, envFile)
}

/** `config edit`：用 $EDITOR 打开 config.yaml，保存后校验，再问要不要重启。 */
async function runConfigEdit(
  configPath: string,
  opts: { config?: string; env?: string; restart?: boolean; yes?: boolean },
): Promise<void> {
  if (!existsSync(configPath)) {
    console.error(`配置不存在：${configPath}；先运行 bin/butler init`)
    process.exit(1)
  }
  const editor = resolveEditor(process.env)
  const run = spawnSync("sh", ["-c", `${editor} "$1"`, "sh", configPath], { stdio: "inherit" })
  if (run.error !== undefined || run.status !== 0) {
    console.error(`编辑器 ${editor} 未正常结束：${run.error?.message ?? `退出码 ${run.status}`}`)
    process.exit(1)
  }
  const issues = validateConfigFile(configPath)
  const blocking = blockingIssues(issues)
  for (const issue of issues) console.log(formatConfigIssue(issue))
  if (blocking.length > 0) {
    console.error(`配置有 ${blocking.length} 处错误，未重启服务；改好后重跑 bin/butler config edit`)
    process.exit(1)
  }
  console.log(`配置校验通过：${configPath}`)
  if (opts.restart === false) {
    console.log("未重启服务；改动将在下次启动生效")
    return
  }
  if (opts.yes !== true) {
    if (!process.stdin.isTTY) {
      console.log("非交互环境：改动已保存，运行 bin/butler restart 让其生效")
      return
    }
    const answer = (await ask("现在重启服务让改动生效？[Y/n]：")).trim()
    if (answer !== "" && !/^(y|yes)$/i.test(answer)) {
      console.log("未重启；稍后运行 bin/butler restart 生效")
      return
    }
  }
  await applyConfigAndRestart(opts.config, opts.env)
}

/** `config set`：只改一个白名单键，先校验再落盘，按需重启。 */
async function runConfigSet(
  configPath: string,
  key: string | undefined,
  value: string | undefined,
  opts: { config?: string; env?: string; restart?: boolean; dryRun?: boolean },
): Promise<void> {
  if (key === undefined || value === undefined) {
    console.error(
      "用法：bin/butler config set <键> <值>，例如 bin/butler config set server.port 3011",
    )
    process.exit(1)
  }
  const parsed = parseConfigAssignment(key, value)
  if (!parsed.ok) {
    console.error(parsed.reason)
    process.exit(1)
  }
  if (!existsSync(configPath)) {
    console.error(`配置不存在：${configPath}；先运行 bin/butler init`)
    process.exit(1)
  }
  const applied = setConfigValue(readFileSync(configPath, "utf8"), parsed.assignment, {
    env: process.env,
  })
  if (!applied.ok) {
    console.error(applied.reason)
    process.exit(1)
  }
  const blocking = blockingIssues(applied.issues)
  for (const issue of applied.issues) console.log(formatConfigIssue(issue))
  if (blocking.length > 0) {
    console.error(`改动会让配置有 ${blocking.length} 处错误，未写入`)
    process.exit(1)
  }
  console.log(`${parsed.assignment.key}: ${applied.before} -> ${applied.after}`)
  if (opts.dryRun === true) {
    console.log(`将写入 ${configPath}；--dry-run 未落盘、未重启`)
    return
  }
  writeConfigText(configPath, applied.text)
  console.log(`配置已写入 ${configPath}`)
  if (opts.restart === false) {
    console.log("未重启服务；改动将在下次启动生效")
    return
  }
  await applyConfigAndRestart(opts.config, opts.env)
}

function mailShowData(config: ReturnType<typeof loadConfig>["config"]): Record<string, unknown> {
  const mail = config.mail
  const env = process.env
  if (mail === undefined) {
    const host = (env["BUTLER_V5_MAIL_HOST"] ?? env["DSH_WFXM_MAIL_HOST"] ?? "").trim()
    const user = (env["BUTLER_V5_MAIL_USER"] ?? env["DSH_WFXM_MAIL_USER"] ?? "").trim()
    const password = (env["BUTLER_V5_MAIL_PASSWORD"] ?? env["DSH_WFXM_MAIL_PASSWORD"] ?? "").trim()
    if (host === "" && user === "" && password === "") return { configured: false }
    const secureRaw = (env["BUTLER_V5_MAIL_SECURE"] ?? env["DSH_WFXM_MAIL_SECURE"] ?? "")
      .trim()
      .toLowerCase()
    const portRaw = Number(env["BUTLER_V5_MAIL_PORT"] ?? env["DSH_WFXM_MAIL_PORT"] ?? "993")
    return {
      configured: host !== "" && user !== "" && password !== "",
      source: "env",
      host,
      user,
      passwordConfigured: password !== "",
      secure: secureRaw === "" ? true : !["0", "false", "off", "no"].includes(secureRaw),
      port: Number.isInteger(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : 993,
    }
  }
  const password = (
    mail.password ??
    env["BUTLER_V5_MAIL_PASSWORD"] ??
    env["DSH_WFXM_MAIL_PASSWORD"] ??
    ""
  ).trim()
  return {
    configured: (mail.host ?? "") !== "" && (mail.user ?? "") !== "" && password !== "",
    source: "config",
    host: mail.host ?? "",
    port: mail.port ?? 993,
    secure: mail.secure ?? true,
    user: mail.user ?? "",
    passwordConfigured: password !== "",
    ...(mail.draftFolder === undefined ? {} : { draftFolder: mail.draftFolder }),
    ...(mail.smtpHost === undefined ? {} : { smtpHost: mail.smtpHost }),
    ...(mail.smtpPort === undefined ? {} : { smtpPort: mail.smtpPort }),
    ...(mail.smtpSecure === undefined ? {} : { smtpSecure: mail.smtpSecure }),
  }
}

async function runMailShow(opts: { config?: string; json?: boolean }): Promise<void> {
  const loaded = loadConfig({
    env: process.env,
    cwd: process.cwd(),
    ...(opts.config === undefined ? {} : { configPath: opts.config }),
  })
  const data = mailShowData(loaded.config)
  const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
  if (opts.json === true) {
    console.log(JSON.stringify({ config: location.primaryConfig, mail: data }, null, 2))
    return
  }
  console.log(`config: ${location.primaryConfig}`)
  if (data["configured"] === false && data["host"] === undefined && data["user"] === undefined) {
    console.log("mail: 未配置（运行 wfxm mail setup 配置邮箱地址与授权码）")
  } else {
    const host = String(data["host"] ?? "(缺少 host)")
    const user = String(data["user"] ?? "(缺少 user)")
    const port = data["port"] ?? 993
    const secure = data["secure"] !== false
    console.log(
      `mail: ${user} @ ${host}:${String(port)}（${secure ? "SSL/TLS" : "STARTTLS"}）` +
        `${data["source"] === "env" ? "（来自环境变量 / 旧配置）" : ""}`,
    )
    console.log(`password: ${data["passwordConfigured"] === true ? "已配置" : "未配置"}`)
    const smtpHost = data["smtpHost"]
    const smtpPort = data["smtpPort"]
    const smtpSecure = data["smtpSecure"]
    console.log(
      `smtp: ${typeof smtpHost === "string" && smtpHost !== "" ? smtpHost : "自动派生"}` +
        `${smtpPort === undefined ? "" : `:${String(smtpPort)}`}` +
        `${smtpSecure === undefined ? "" : `（${smtpSecure === false ? "STARTTLS" : "SSL/TLS"}）`}`,
    )
    if (typeof data["draftFolder"] === "string" && data["draftFolder"] !== "") {
      console.log(`draftFolder: ${data["draftFolder"]}`)
    }
  }
  for (const issue of loaded.issues) console.log(formatConfigIssue(issue))
}

async function runMailSetup(opts: {
  config?: string
  credentials?: string
  restart?: boolean
}): Promise<void> {
  if (!process.stdin.isTTY) {
    console.error(
      "wfxm mail setup 需要交互式终端（授权码不回显输入）；非交互环境请编辑 config.yaml 与 credentials.yaml",
    )
    process.exit(1)
  }
  const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
  const credentialsPath =
    opts.credentials !== undefined && opts.credentials !== ""
      ? opts.credentials
      : location.primaryCredentials
  let loaded = loadConfig({
    env: process.env,
    cwd: process.cwd(),
    ...(opts.config === undefined ? {} : { configPath: opts.config }),
  })
  if (!loaded.found) {
    const created = runInit({
      cwd: process.cwd(),
      env: process.env,
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
      ...(opts.credentials === undefined ? {} : { credentialsPath: opts.credentials }),
    })
    console.log(`created ${created.configPath}`)
    loaded = loadConfig({
      env: process.env,
      cwd: process.cwd(),
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
    })
  }
  const currentMail = loaded.config.mail
  const answers = await collectMailSetupAnswers(createSetupIo(), currentMail)
  if (!answers.user.includes("@")) {
    console.error("邮箱地址格式不正确（需要包含 @），未保存任何改动。")
    process.exit(1)
  }
  if (answers.host.trim() === "") {
    console.error("IMAP 服务器不能为空，未保存任何改动。")
    process.exit(1)
  }
  if (answers.smtpHost.trim() === "") {
    console.error("SMTP 服务器不能为空，未保存任何改动。")
    process.exit(1)
  }
  const existingPassword = (currentMail?.password ?? "").trim()
  const password = answers.password === "" ? existingPassword : answers.password
  if (password === "") {
    console.error("未输入授权码，未保存任何改动；重新运行 wfxm mail setup 并在授权码步骤输入。")
    process.exit(1)
  }
  if (!existsSync(location.primaryConfig)) {
    console.error(`配置不存在：${location.primaryConfig}；先运行 wfxm init`)
    process.exit(1)
  }
  const applied = setMailConfigFields(
    readFileSync(location.primaryConfig, "utf8"),
    mailFieldsFromAnswers(answers, currentMail),
    { env: process.env },
  )
  if (!applied.ok) {
    console.error(applied.reason)
    process.exit(1)
  }
  const blocking = blockingIssues(applied.issues)
  for (const issue of applied.issues) console.log(formatConfigIssue(issue))
  if (blocking.length > 0) {
    console.error(`改动会让配置有 ${blocking.length} 处错误，未写入`)
    process.exit(1)
  }
  const credentialsText = existsSync(credentialsPath) ? readFileSync(credentialsPath, "utf8") : ""
  const credentialsApplied = setMailPasswordValue(credentialsText, password)
  if (!credentialsApplied.ok) {
    console.error(credentialsApplied.reason)
    process.exit(1)
  }
  writeConfigText(location.primaryConfig, applied.text)
  writeConfigText(credentialsPath, credentialsApplied.text)
  console.log(`配置已写入 ${location.primaryConfig}`)
  console.log(`凭据已写入 ${credentialsPath}（权限 0600）`)
  console.log(
    `邮箱：${answers.user} @ ${answers.host}:${answers.port}` +
      `（${answers.secure ? "SSL/TLS" : "STARTTLS"}）`,
  )
  console.log(
    `发信：${answers.smtpHost}:${answers.smtpPort}` +
      `（${answers.smtpSecure ? "SSL/TLS" : "STARTTLS"}）`,
  )
  loadAndApplyConfig({
    env: process.env,
    cwd: process.cwd(),
    ...(opts.config === undefined ? {} : { configPath: opts.config }),
    override: true,
  })
  if (opts.restart !== false && getButlerStatus(process.env).running) {
    await restartService(process.env)
    console.log("服务已重启，邮件工具下一轮消息生效。")
  } else if (opts.restart === false) {
    console.log("未重启服务；改动将在下次启动生效。")
  } else {
    console.log("服务未运行；下次 wfxm start 后生效。")
  }
  console.log("验证：在微信里让管家查未读邮件，或运行 wfxm doctor 查看 mail 检查项。")
}

// 所有子命令（含 wechat-login / memory / task）统一加载 env 与配置。
const envFlagIndex = process.argv.indexOf("--env")
if (envFlagIndex >= 0 && process.argv[envFlagIndex + 1]) {
  process.env["BUTLER_ENV_FILE"] = process.argv[envFlagIndex + 1]
}
const configFlagIndex = process.argv.indexOf("--config")
if (configFlagIndex >= 0 && process.argv[configFlagIndex + 1]) {
  process.env["WFXM_CONFIG"] = process.argv[configFlagIndex + 1]
}
loadProjectEnv(process.env, process.cwd())
loadAndApplyConfig({ env: process.env, cwd: process.cwd() })

if (!process.env["BUTLER_VERSION"]) process.env["BUTLER_VERSION"] = effectiveVersion()

export function describeListenError(error: unknown, host: string, port: number): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : ""
  if (code === "EADDRINUSE") {
    return `监听失败：${host}:${port} 已被占用。请停止占用该端口的进程，或通过 PORT/WS_PORT 使用其他端口。`
  }
  if (code === "EACCES") {
    return `监听失败：没有权限绑定 ${host}:${port}（${code}）。请使用非特权端口或调整 HOST/端口配置。`
  }
  const message = error instanceof Error ? error.message : String(error)
  return `监听失败 ${host}:${port}${code ? `（${code}）` : ""}：${message}`
}

program.name("butler").description("Butler v5 CLI").version(effectiveVersion())

program
  .command("start")
  .description("Start the v5 wiring (server)")
  .option("--env <path>", "load env file (default: .env, then ~/.config/butler-v5/env)")
  .option("--config <path>", "config.yaml 路径")
  .option("--daemon", "run in the background, write a PID file and log file")
  .action(async (opts: { env?: string; config?: string; daemon?: boolean }) => {
    prepareEnv(opts.env, opts.config)
    // 配置有 ERROR 时拒绝启动：不产生进程，也就不留 pid / 半启动实例。
    assertStartableConfig(
      resolveConfigLocation(process.env, process.cwd(), opts.config).primaryConfig,
    )
    if (opts.daemon) {
      const result = startButlerDaemon(process.env, opts.env ? { envFile: opts.env } : {})
      if (!(await waitForHealth(process.env))) {
        console.error(`start failed; see ${result.logFile}`)
        process.exit(1)
      }
      console.log(`started pid=${result.pid} pidFile=${result.pidFile} log=${result.logFile}`)
      return
    }

    const pidFile = resolvePidFile(process.env)
    const existing = getButlerStatus(process.env)
    if (existing.running) {
      console.error(`already running pid=${existing.pid} (${existing.pidFile})`)
      process.exit(1)
    }

    const { default: app, startIlinkPollerIfEnabled, __wiring__ } = await import("@butler/api")
    const { startWsServer } = await import("@butler/api/ws-routes.js")
    const port = Number(process.env["PORT"] ?? 3000)
    // D63 T4 (audit #9 F-06): default-bind to loopback (127.0.0.1)
    // unless HOST env var is explicitly set. Previously the Hono
    // server bound to 0.0.0.0 because hostname was omitted from
    // @hono/node-server's serve() options. Combined with F-03
    // (unauthenticated /v1/wechat/inbound), any network-reachable
    // attacker could act as any wechat user. Mirror the WS server
    // pattern (HOST env override + loopback default).
    const host = process.env["HOST"] ?? "127.0.0.1"
    writePidFile(pidFile)
    const cleanupPid = (): void => {
      if (readPid(pidFile) === process.pid) removePidFile(pidFile)
    }
    let stopIlink: (() => void) | undefined
    let stopWs: (() => Promise<void>) | undefined
    const server = (() => {
      try {
        return serve({ fetch: app.fetch, port, hostname: host }, () => {
          console.log(`v5 wiring listening on ${host}:${port}`)
          try {
            const handle = startIlinkPollerIfEnabled(process.env, {
              ...(__wiring__.attachmentService === null
                ? {}
                : { attachmentService: __wiring__.attachmentService }),
            })
            stopIlink = handle?.stop
          } catch (error) {
            console.error(error instanceof Error ? error.message : String(error))
            cleanupPid()
            server.close(() => process.exit(1))
            return
          }
          // R8.x.8：WS 推送服务与 HTTP 共用进程、独立端口（WS_PORT，默认 3001）。
          const wsPortRaw = process.env["WS_PORT"]
          void startWsServer({
            ...(wsPortRaw === undefined ? {} : { port: Number(wsPortRaw) }),
            ...(process.env["WS_HOST"] === undefined ? {} : { host: process.env["WS_HOST"] }),
          })
            .then((wsHandle) => {
              stopWs = wsHandle.close
            })
            .catch((error) => {
              console.error(
                describeListenError(
                  error,
                  process.env["WS_HOST"] ?? host,
                  Number(process.env["WS_PORT"] ?? 3001),
                ),
              )
              stopIlink?.()
              cleanupPid()
              server.close(() => process.exit(1))
            })
        })
      } catch (error) {
        cleanupPid()
        throw error
      }
    })()
    server.on("error", (error) => {
      console.error(describeListenError(error, host, port))
      stopIlink?.()
      cleanupPid()
      process.exit(1)
    })
    const shutdown = (): void => {
      stopIlink?.()
      void stopWs?.()
      cleanupPid()
      server.close(() => process.exit(0))
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
  })

program
  .command("stop")
  .description("Stop the wfxm process recorded in the env's PID file")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .option("--timeout <ms>", "milliseconds to wait for shutdown", "30000")
  .action(async (opts: { env?: string; config?: string; timeout?: string }) => {
    prepareEnv(opts.env, opts.config)
    const timeout = Number(opts.timeout ?? "30000")
    const result = await stopButler(process.env, Number.isFinite(timeout) ? timeout : 30_000)
    if (result.stopped) {
      console.log(`stopped pid=${result.pid}`)
      return
    }
    if (result.reason === "not-running") {
      console.log("not running")
      return
    }
    if (result.reason === "stale") {
      console.log(`removed stale pid file (pid=${result.pid})`)
      return
    }
    console.error(
      result.reason === "not-butler"
        ? `refusing to stop pid=${result.pid}: not a wfxm process`
        : `stop timed out for pid=${result.pid}`,
    )
    process.exit(1)
  })

program
  .command("status")
  .description("Show whether wfxm is running and check /health")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .option("--json", "print JSON")
  .action(async (opts: { env?: string; config?: string; json?: boolean }) => {
    prepareEnv(opts.env, opts.config)
    const status = getButlerStatus(process.env)
    const health = status.running ? await fetchHealth(process.env) : undefined
    const payload = { ...status, version: effectiveVersion(), health }
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2))
    } else if (!status.running) {
      console.log("not running")
    } else {
      console.log(`running pid=${status.pid} pidFile=${status.pidFile}`)
      console.log(
        health
          ? `health: ${health.ok ? "OK" : "FAILED"}${health.version ? ` version=${health.version}` : ""}`
          : "health: unreachable",
      )
    }
    if (!status.running || !health?.ok) process.exit(1)
  })

program
  .command("restart")
  .description("Stop and start wfxm in the background")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .action(async (opts: { env?: string; config?: string }) => {
    prepareEnv(opts.env, opts.config)
    assertRestartableConfig(
      resolveConfigLocation(process.env, process.cwd(), opts.config).primaryConfig,
    )
    await restartService(process.env, opts.env)
  })

program
  .command("init")
  .description("生成 config.yaml + credentials.yaml（默认交互；--yes 从现有 env 迁移）")
  .option("--config <path>", "config.yaml 路径（默认 ~/.config/wfxm/config.yaml）")
  .option("--credentials <path>", "credentials.yaml 路径（默认与 config 同目录）")
  .option("--local", "写到当前目录 ./wfxm.yaml")
  .option("--yes", "不交互，按现有环境变量生成（CI / 自动化）")
  .option("--force", "覆盖已有配置")
  .option("--no-doctor", "生成后不运行自检")
  .action(
    async (opts: {
      config?: string
      credentials?: string
      local?: boolean
      yes?: boolean
      force?: boolean
      doctor?: boolean
    }) => {
      prepareEnv(undefined, opts.config, { allowMissingConfig: true })
      const interactive = opts.yes !== true
      if (interactive && !process.stdin.isTTY) {
        console.error("当前不是交互式终端：请加 --yes 按现有环境变量生成，或先完成环境变量配置")
        process.exit(1)
      }
      // 扫码在向导第一步内完成（promptInitSelection 负责），这里拿到的已是最终选择，
      // 安装器因此不需要再调一次 setup 追问微信。
      const selection = interactive ? await promptInitSelection() : undefined
      const result = runInit({
        cwd: process.cwd(),
        env: process.env,
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
        ...(opts.credentials === undefined ? {} : { credentialsPath: opts.credentials }),
        ...(opts.local === true ? { local: true } : {}),
        ...(opts.force === true ? { force: true } : {}),
        ...(selection === undefined ? {} : { selection }),
      })
      if (!result.created) {
        console.log(`配置已存在：${result.configPath}`)
        console.log("使用 --force 覆盖（会丢失现有配置）")
        return
      }
      console.log(`created ${result.configPath}`)
      console.log(`credentials ${result.credentialsPath}`)
      console.log(`data dir ${result.dataDir}`)
      printPostInitStorageMigrationHint(process.env)
      if (opts.doctor === false) return
      const doctor = await runDoctor({
        cwd: process.cwd(),
        env: process.env,
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
      })
      for (const check of doctor.checks) {
        console.log(`${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`)
      }
      console.log(
        doctor.ok ? "doctor: OK" : "doctor: FAILED（按上面提示修改配置后重跑 wfxm doctor）",
      )
      if (!doctor.ok) process.exitCode = 1
    },
  )

program
  .command("config")
  .description("查看 / 编辑生效配置（show | path | edit | set）")
  .argument("<action>", "show | path | edit | set")
  .argument("[key]", "set 的键名，例如 server.port")
  .argument("[value]", "set 的新值")
  .option("--config <path>", "config.yaml 路径")
  .option("--env <path>", "env file to load (CI / 覆盖)")
  .option("--json", "show 时输出 JSON（密钥已脱敏）")
  .option("--dry-run", "set 只预览改动，不写配置也不重启")
  .option("--no-restart", "edit / set 后只写配置，不重启服务")
  .option("--yes", "edit 保存后直接重启，不再询问")
  .action(
    async (
      action: string,
      key: string | undefined,
      value: string | undefined,
      opts: {
        config?: string
        env?: string
        json?: boolean
        dryRun?: boolean
        restart?: boolean
        yes?: boolean
      },
    ) => {
      prepareEnv(opts.env, opts.config)
      const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
      if (action === "path") {
        console.log(`config: ${location.primaryConfig}`)
        console.log(`credentials: ${location.primaryCredentials}`)
        if (location.configFiles.length > 0) {
          console.log(`loaded: ${location.configFiles.join(", ")}`)
        }
        return
      }
      if (action === "edit") {
        await runConfigEdit(location.primaryConfig, opts)
        return
      }
      if (action === "set") {
        await runConfigSet(location.primaryConfig, key, value, opts)
        return
      }
      if (action !== "show") {
        console.error("action must be show | path | edit | set")
        process.exit(1)
      }
      const loaded = loadConfig({
        env: process.env,
        cwd: process.cwd(),
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
      })
      const redacted = {
        files: loaded.configFiles,
        providers: Object.fromEntries(
          Object.entries(loaded.config.providers).map(([id, spec]) => [
            id,
            {
              api: spec.api,
              baseUrl: spec.baseUrl,
              apiKey: (spec.apiKey ?? "") === "" ? "" : "***",
              models: spec.models?.map((model) => model.id) ?? [],
            },
          ]),
        ),
        model: loaded.config.model,
        server: {
          ...loaded.config.server,
          inboundSecret: loaded.config.server.inboundSecret === undefined ? undefined : "***",
        },
        wechat: {
          ...loaded.config.wechat,
          token: loaded.config.wechat.token === undefined ? undefined : "***",
        },
        paths: loaded.config.paths,
        mail:
          loaded.config.mail === undefined
            ? undefined
            : {
                ...loaded.config.mail,
                password: loaded.config.mail.password === undefined ? undefined : "***",
              },
        issues: loaded.issues,
      }
      if (opts.json) {
        console.log(JSON.stringify(redacted, null, 2))
        return
      }
      if (!loaded.found) {
        console.log("未找到配置文件；运行 wfxm init 生成")
      }
      console.log(`config: ${location.primaryConfig}`)
      console.log(`providers: ${Object.keys(loaded.config.providers).join(", ") || "无"}`)
      for (const role of ["plan", "exec", "intake", "vision", "image"] as const) {
        const ref = loaded.config.model[role]
        if (ref !== undefined) console.log(`${role}: ${ref.provider}/${ref.model}`)
      }
      console.log(`planVisionInput: ${loaded.config.model.planVisionInput}`)
      console.log(
        `server: ${loaded.config.server.host}:${loaded.config.server.port} (ws ${loaded.config.server.wsPort})`,
      )
      console.log(`wechat: ${loaded.config.wechat.enabled ? "启用" : "未启用"}`)
      if (loaded.config.mail === undefined) {
        console.log("mail: 未配置（运行 wfxm mail setup 配置）")
      } else {
        console.log(
          `mail: ${loaded.config.mail.user ?? "(缺少 user)"} @ ${loaded.config.mail.host ?? "(缺少 host)"}` +
            `（授权码${loaded.config.mail.password === undefined ? "未配置" : "已配置"}）`,
        )
      }
      for (const issue of loaded.issues) console.log(formatConfigIssue(issue))
    },
  )

program
  .command("mail")
  .description("查看或配置邮箱账号（show | setup）；授权码通过不回显输入写入 credentials.yaml")
  .argument("[action]", "show | setup", "show")
  .option("--config <path>", "config.yaml 路径")
  .option("--credentials <path>", "credentials.yaml 路径（setup）")
  .option("--json", "show 时输出 JSON（授权码已脱敏）")
  .option("--no-restart", "setup 后只写配置，不重启服务")
  .action(
    async (
      action: string,
      opts: {
        config?: string
        credentials?: string
        json?: boolean
        restart?: boolean
      },
    ) => {
      prepareEnv(undefined, opts.config)
      if (action === "show") {
        await runMailShow(opts)
        return
      }
      if (action === "setup") {
        await runMailSetup(opts)
        return
      }
      console.error("action must be show | setup")
      process.exit(1)
    },
  )

program
  .command("model")
  .description("查看或切换角色模型（plan/exec/intake/vision/image），切换后自动重启")
  .argument("[action]", "show | list | set", "show")
  .argument("[args...]", "list: [provider]；set: <role> <provider>/<model>")
  .option("--config <path>", "config.yaml 路径")
  .option("--api-key <key>", "为目标 provider 写入 API key（换服务商时需要）")
  .option("--force", "允许写入不在目录里的私有模型名")
  .option("--dry-run", "只预览改动，不写配置也不重启")
  .option("--no-restart", "只写配置，不重启服务")
  .action(
    async (
      action: string,
      args: string[],
      opts: {
        config?: string
        restart?: boolean
        apiKey?: string
        force?: boolean
        dryRun?: boolean
      },
    ) => {
      prepareEnv(undefined, opts.config)
      const loaded = loadConfig({
        env: process.env,
        cwd: process.cwd(),
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
      })
      if (action === "list") {
        const wanted = (args[0] ?? "").trim()
        if (wanted === "") {
          for (const preset of PROVIDER_PRESETS) console.log(`${preset.id}\t${preset.label}`)
          return
        }
        const preset = findPreset(wanted)
        if (preset === undefined) {
          console.error(`未知 provider：${wanted}`)
          process.exit(1)
        }
        console.log(`${preset.label}（${preset.id}）api=${preset.api} baseUrl=${preset.baseUrl}`)
        for (const model of preset.models) {
          const tag = model.input?.includes("image") === true ? "（支持图片）" : ""
          console.log(`  ${model.id}${tag}`)
        }
        for (const model of preset.imageModels ?? []) console.log(`  ${model}（图片生成）`)
        return
      }
      if (action === "set") {
        const role = (args[0] ?? "").trim()
        const target = (args[1] ?? "").trim()
        if (!isModelRole(role)) {
          console.error(`用法：wfxm model set <${MODEL_ROLES.join("|")}> <provider>/<model>`)
          process.exit(1)
        }
        const ref = parseModelRefInput(target)
        if (ref === undefined) {
          console.error("模型写法应为 <provider>/<model>，例如 deepseek/deepseek-flash")
          process.exit(1)
        }
        let applied
        try {
          applied = applyModelRef(loaded.config, role, ref, {
            ...(opts.force === true ? { forceModel: true } : {}),
          })
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exit(1)
        }
        for (const warning of applied.warnings) console.log(`warn: ${warning}`)

        if (opts.dryRun === true) {
          const before = loaded.config.model[role]
          const from = before === undefined ? "(未配置)" : `${before.provider}/${before.model}`
          const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
          console.log(`预览：${role} ${from} -> ${ref.provider}/${ref.model}`)
          if (loaded.config.providers[ref.provider] === undefined) {
            console.log(`将新增 provider「${ref.provider}」声明`)
          }
          if ((loaded.config.providers[ref.provider]?.apiKey ?? "").trim() === "") {
            console.log(`provider「${ref.provider}」缺 API key：写入后仍需补，否则 doctor 会 FAIL`)
          }
          console.log(`将写入 ${location.primaryConfig}；--dry-run 未落盘、未重启`)
          return
        }

        // 换服务商时常见坑：新 provider 没有 key，重启后一切正常但消息全失败。
        const credentials = credentialsFromConfig(loaded.config)
        const existingKey = (loaded.config.providers[ref.provider]?.apiKey ?? "").trim()
        let apiKey = (opts.apiKey ?? "").trim()
        if (apiKey === "" && existingKey === "" && process.stdin.isTTY) {
          console.log(`provider「${ref.provider}」还没有 API key（换服务商需要它才能调通）`)
          apiKey = (await askHidden("  API key（输入不回显，回车跳过稍后再补）：")).trim()
        }
        let savedCredentials = credentials
        if (apiKey !== "") {
          savedCredentials = {
            ...credentials,
            providers: { ...credentials.providers, [ref.provider]: { apiKey } },
          }
        } else if (existingKey === "") {
          const presetKeyEnv = findPreset(ref.provider)?.apiKeyEnv[0]
          console.log(
            `warn: provider「${ref.provider}」仍没有 API key：doctor 会报 FAIL，可写入 credentials.yaml` +
              (presetKeyEnv === undefined ? "" : ` 或用环境变量 ${presetKeyEnv}`),
          )
        }

        const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
        const saved = saveConfig({
          config: applied.config,
          credentials: savedCredentials,
          configPath: location.primaryConfig,
          credentialsPath: location.primaryCredentials,
        })
        console.log(`${role} -> ${ref.provider}/${ref.model}`)
        console.log(`配置已写入 ${saved.configPath}`)
        if (opts.restart === false) {
          console.log("未重启服务；改动将在下次启动生效")
          return
        }
        if (existingKey === "" && apiKey === "") {
          // 缺 key 时重启只会让线上消息全失败，保留旧进程更安全。
          console.log("未重启服务：该 provider 还缺 API key，补好后运行 bin/butler restart")
          return
        }
        const stop = await stopButler(process.env)
        if (!stop.stopped && stop.reason !== "not-running" && stop.reason !== "stale") {
          console.error(`停止服务失败（${stop.reason}），改动已保存，请手动重启`)
          process.exit(1)
        }
        const started = startButlerDaemon(process.env)
        if (!(await waitForHealth(process.env))) {
          console.error(`重启后未通过健康检查；日志 ${started.logFile}`)
          process.exit(1)
        }
        console.log(`已重启 pid=${started.pid} log=${started.logFile}`)
        return
      }
      if (action !== "show") {
        console.error(`未知动作：${action}（可用 show | list | set）`)
        process.exit(1)
      }
      if (!loaded.found) {
        console.log("未找到配置文件；运行 wfxm init 生成")
      }
      console.log(`config: ${loaded.configFiles.join(" → ") || "(none)"}`)
      console.log(`providers: ${Object.keys(loaded.config.providers).join(", ") || "无"}`)
      for (const item of describeModelRoles(loaded.config)) {
        console.log(
          `${item.role}: ${item.ref === undefined ? "(未配置)" : `${item.ref.provider}/${item.ref.model}`}`,
        )
      }
    },
  )

program
  .command("update")
  .description("检查新版本；--apply 直接下载安装器原地升级（配置与数据保留）")
  .option("--repo <owner/repo>", "GitHub 仓库", "XiaZiHunDun/WFXM")
  .option("--apply", "直接下载安装器并原地升级")
  .option("--tag <tag>", "指定目标版本（默认最新）")
  .option("--dir <path>", "安装目录（默认从 CLI 路径推断）")
  .option("--yes", "升级前不询问确认")
  .option("--json", "输出 JSON")
  .action(
    async (opts: {
      repo?: string
      apply?: boolean
      tag?: string
      dir?: string
      yes?: boolean
      json?: boolean
    }) => {
      const repo = (opts.repo ?? "XiaZiHunDun/WFXM").trim()
      try {
        const result = await checkForUpdate({ current: effectiveVersion(), repo })
        const installDir = opts.dir ?? guessInstallDir(process.argv[1])
        if (opts.apply !== true) {
          if (opts.json) {
            console.log(JSON.stringify({ ...result, installDir }, null, 2))
            return
          }
          console.log(`当前版本：${result.current}`)
          if (result.latest === undefined) {
            console.log("未获取到 Release 列表（仓库可能还没有发布）")
            return
          }
          const track = result.latest.prerelease ? "（预发布）" : ""
          console.log(`最新版本：${result.latest.tag}${track}`)
          if (!result.hasUpdate) {
            console.log("已是最新版本")
            return
          }
          const target = installDir === undefined ? "--dir <你的安装目录>" : `--dir ${installDir}`
          console.log("升级（原地保留配置与数据；升级前会备份）：")
          console.log(
            `  curl -fsSL https://github.com/${repo}/releases/download/${result.latest.tag}/install.sh | bash -s -- ${target}`,
          )
          console.log("或直接执行：bin/butler update --apply")
          return
        }

        const tag = (opts.tag ?? result.latest?.tag ?? "").trim()
        if (tag === "") {
          throw new Error("未获取到可用的 Release 版本；可用 --tag 指定目标版本")
        }
        if (installDir === undefined) {
          throw new Error("无法定位安装目录：请加 --dir <安装目录>（<目录>/current 的上一级）")
        }
        // 目标目录可能被回滚过，以它的 current 为准，而不是当前这个 CLI 的版本。
        const installed = readCurrentVersion(join(installDir, "current")) ?? result.current
        if (normalizeVersionTag(tag) === normalizeVersionTag(installed)) {
          console.log(`已是最新版本（${installed}）`)
          return
        }
        console.log(`升级 ${installed} → ${normalizeVersionTag(tag)}（安装目录 ${installDir}）`)
        if (opts.yes !== true) {
          if (process.stdin.isTTY !== true) {
            throw new Error("非交互环境下请加 --yes 确认升级")
          }
          const answer = (await ask("继续？[y/N]：")).trim().toLowerCase()
          if (answer !== "y" && answer !== "yes") {
            console.log("已取消")
            return
          }
        }
        const url = installerUrl(repo, tag)
        const script = join(tmpdir(), `wfxm-install-${normalizeVersionTag(tag)}.sh`)
        // 优先用 curl：它会走 HTTP(S)_PROXY，Node 的 fetch 在代理环境下经常直连失败。
        const curl = spawnSync("curl", ["-fsSL", url, "-o", script], { stdio: "pipe" })
        if (curl.error !== undefined || curl.status !== 0) {
          const response = await fetch(url)
          if (!response.ok) throw new Error(`下载安装器失败：HTTP ${response.status}（${url}）`)
          writeFileSync(script, await response.text(), { mode: 0o700 })
        }
        chmodSync(script, 0o700)
        console.log(`已下载安装器：${script}`)
        const run = spawnSync("bash", [script, ...buildInstallArgs(installDir)], {
          stdio: "inherit",
          env: childEnvWithoutVersion(process.env),
        })
        rmSync(script, { force: true })
        if (run.status !== 0) {
          throw new Error(`安装器退出码 ${run.status ?? "unknown"}：升级未完成，查看上方日志`)
        }
        console.log("升级完成；用 bin/butler status 确认，bin/butler versions 看可回滚版本")
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        console.error("可手动访问 https://github.com/" + repo + "/releases 检查版本")
        process.exit(1)
      }
    },
  )

program
  .command("versions")
  .description("列出已安装版本（* 为当前，- 为回滚目标）")
  .option("--dir <path>", "安装目录（默认从 CLI 路径推断）")
  .option("--json", "输出 JSON")
  .action((opts: { dir?: string; json?: boolean }) => {
    const installDir = opts.dir ?? guessInstallDir(process.argv[1])
    if (installDir === undefined) {
      console.error("无法定位安装目录：请加 --dir <安装目录>")
      process.exit(1)
    }
    const versions = listInstalledVersions(join(installDir, "versions"))
    const current = readCurrentVersion(join(installDir, "current"))
    const plan = planRollback(versions, current)
    if (opts.json === true) {
      console.log(
        JSON.stringify({ installDir, current, versions, rollbackTarget: plan.target }, null, 2),
      )
      return
    }
    console.log(`安装目录：${installDir}`)
    console.log(`当前版本：${current ?? "（未识别 current 软链）"}`)
    if (versions.length === 0) {
      console.log("versions/ 里没有已安装版本")
      return
    }
    for (const version of versions) {
      const mark = version === current ? "*" : version === plan.target ? "-" : " "
      const note = version === current ? "（当前）" : version === plan.target ? "（回滚目标）" : ""
      console.log(`  ${mark} ${version}${note}`)
    }
  })

program
  .command("rollback")
  .description("切回上一版（改 current 软链）并重启，配置与数据保留")
  .option("--to <version>", "指定回滚到的版本")
  .option("--dir <path>", "安装目录（默认从 CLI 路径推断）")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .option("--no-restart", "只切软链，不重启服务")
  .action(
    async (opts: {
      to?: string
      dir?: string
      env?: string
      config?: string
      restart?: boolean
    }) => {
      const installDir = opts.dir ?? guessInstallDir(process.argv[1])
      if (installDir === undefined) {
        console.error("无法定位安装目录：请加 --dir <安装目录>")
        process.exit(1)
      }
      const linkPath = join(installDir, "current")
      const versions = listInstalledVersions(join(installDir, "versions"))
      const current = readCurrentVersion(linkPath)
      const plan = planRollback(versions, current, opts.to)
      if (plan.ok !== true || plan.target === undefined) {
        console.error(plan.reason ?? "无法确定回滚目标")
        process.exit(1)
      }
      const wanted = plan.target
      try {
        rmSync(linkPath, { force: true })
        symlinkSync(join("versions", wanted), linkPath, "dir")
      } catch (error) {
        console.error(
          `切换 current 失败：${error instanceof Error ? error.message : String(error)}`,
        )
        process.exit(1)
      }
      console.log(`current: ${current ?? "(未知)"} -> ${wanted}`)
      if (opts.restart === false) {
        console.log("未重启服务：下次启动生效")
        return
      }
      prepareEnv(opts.env, opts.config)
      const stop = await stopButler(process.env)
      if (!stop.stopped && stop.reason !== "not-running" && stop.reason !== "stale") {
        console.error(`已切换 current，但停止旧进程失败：${stop.reason}`)
        process.exit(1)
      }
      // 回滚后服务要按旧版本的构建号上报，不能继承 CLI 自己写进 env 的 BUTLER_VERSION。
      const childEnv = childEnvWithoutVersion(process.env)
      const started = startButlerDaemon(
        childEnv,
        opts.env === undefined ? {} : { envFile: opts.env },
      )
      if (!(await waitForHealth(childEnv))) {
        console.error(`已切到 ${wanted}，但健康检查失败；见 ${started.logFile}`)
        console.error("可用 bin/butler rollback --to <版本> 切回，或查看日志")
        process.exit(1)
      }
      console.log(`已回滚到 ${wanted} 并重启 pid=${started.pid} log=${started.logFile}`)
    },
  )

program
  .command("migrate")
  .description("把旧 .env 一次性迁移为 config.yaml + credentials.yaml")
  .option("--from-env <path>", "旧 env 文件（默认按 .env → ~/.config/butler-v5/env 查找）")
  .option("--config <path>", "目标 config.yaml")
  .option("--credentials <path>", "目标 credentials.yaml")
  .option("--force", "覆盖已有配置")
  .action(
    async (opts: { fromEnv?: string; config?: string; credentials?: string; force?: boolean }) => {
      prepareEnv(opts.fromEnv, opts.config)
      const envPath = opts.fromEnv ? opts.fromEnv : resolveEnvFilePath(process.env, process.cwd())
      if (!existsSync(envPath)) {
        console.error(`旧 env 文件不存在：${envPath}；用 --from-env <path> 指定`)
        process.exit(1)
      }
      const migrated = migrateLegacyEnv(process.env)
      if (migrated.applied.length === 0) {
        console.error(`没有可迁移的配置项：${envPath}`)
        process.exit(1)
      }
      const written = runInit({
        cwd: process.cwd(),
        env: process.env,
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
        ...(opts.credentials === undefined ? {} : { credentialsPath: opts.credentials }),
        ...(opts.force === true ? { force: true } : {}),
      })
      if (!written.created) {
        console.log(`配置已存在：${written.configPath}（使用 --force 覆盖）`)
        return
      }
      console.log(`source env: ${envPath}`)
      console.log(`created ${written.configPath}`)
      console.log(`credentials ${written.credentialsPath}`)
      console.log(`migrated keys: ${migrated.applied.join(", ")}`)
      if (migrated.unmapped.length > 0) {
        console.log("")
        console.log("以下键未迁移，仍可通过环境变量或 config.yaml 的 runtime.env 使用：")
        for (const key of migrated.unmapped) console.log(`  - ${key}`)
      }
    },
  )

program
  .command("setup")
  .description("交互式配置微信（扫码或填入 token）；模型与图片能力在 config.yaml")
  .option("--config <path>", "config.yaml 路径")
  .option("--credentials <path>", "credentials.yaml 路径")
  .option("--no-start", "write the config only; do not start or restart the service")
  .action(async (opts: { config?: string; credentials?: string; start?: boolean }) => {
    prepareEnv(undefined, opts.config)
    if (!process.stdin.isTTY) {
      console.error("butler setup 需要交互式终端；非交互环境请直接编辑 config.yaml")
      process.exit(1)
    }
    const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
    const credentialsPath = opts.credentials ? opts.credentials : location.primaryCredentials
    let loaded = loadConfig({
      env: process.env,
      cwd: process.cwd(),
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
    })
    if (!loaded.found) {
      const created = runInit({
        cwd: process.cwd(),
        env: process.env,
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
        ...(opts.credentials === undefined ? {} : { credentialsPath: opts.credentials }),
      })
      console.log(`created ${created.configPath}`)
      loaded = loadConfig({
        env: process.env,
        cwd: process.cwd(),
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
      })
    }

    const io = createSetupIo()
    const answers = await collectSetupAnswers(io, loaded.config.wechat)

    let scannedToken = ""
    let scannedAccount = ""
    let scannedOwner = ""
    if (answers.wechatMode === "qr") {
      const { mkdtempSync, rmSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const dir = mkdtempSync(join(tmpdir(), "wfxm-wechat-login-"))
      const tempEnv = join(dir, "env")
      const existingToken = (loaded.config.wechat.token ?? "").trim()
      const login = await runWechatLogin({
        envPath: tempEnv,
        ...(existingToken === "" ? {} : { localTokens: [existingToken] }),
      })
      if (login.ok) {
        const values = parseEnvFile(readFileSync(tempEnv, "utf8"))
        scannedToken = (values["WECHAT_TOKEN"] ?? "").trim()
        scannedAccount = (values["WECHAT_ACCOUNT_ID"] ?? "").trim()
        scannedOwner = (values["BUTLER_OWNER_WECHAT_ID"] ?? "").trim()
        if (scannedOwner === "") {
          // 只有扫码没带回主人 id 时才问；能拿到就不打扰用户。
          scannedOwner = await askOwnerFallback(io)
        } else {
          console.log(`主人微信 ID（allowlist 放行）：${scannedOwner}`)
        }
      } else if (login.code === "binded") {
        console.log(`微信：${login.reason}，沿用现有 token。`)
      } else {
        console.error(`微信扫码登录未完成：${login.reason}`)
      }
      rmSync(dir, { recursive: true, force: true })
    }

    const merged =
      scannedToken === ""
        ? answers
        : {
            ...answers,
            wechatMode: "token" as const,
            wechatToken: scannedToken,
            wechatOwner: scannedOwner,
          }
    const applied = applyWechatAnswers(loaded.config, credentialsFromConfig(loaded.config), merged)
    const wechatConfig =
      scannedAccount === ""
        ? applied.config.wechat
        : { ...applied.config.wechat, accountId: scannedAccount }
    const saved = saveConfig({
      config: { ...applied.config, wechat: wechatConfig },
      credentials: applied.credentials,
      configPath: location.primaryConfig,
      credentialsPath,
    })
    console.log(`配置已写入 ${saved.configPath} / ${saved.credentialsPath}`)
    loadAndApplyConfig({
      env: process.env,
      cwd: process.cwd(),
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
      override: true,
    })

    const doctor = await runDoctor({
      cwd: process.cwd(),
      env: process.env,
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
    })
    for (const check of doctor.checks) {
      console.log(`${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`)
    }
    if (!doctor.ok) {
      if (doctor.checks.some((check) => check.id === "llm" && check.status !== "ok")) {
        console.log("")
        console.log(
          `微信配置已保存；还缺模型配置。请编辑 ${saved.configPath} 的 providers / model。`,
        )
        console.log("完成后运行：wfxm doctor --no-api && wfxm start --daemon")
        return
      }
      console.error("配置已保存，但自检未通过；修复后运行 butler restart。")
      process.exit(1)
    }

    let started: { pid: number; logFile: string } | undefined
    if (opts.start !== false) {
      const status = getButlerStatus(process.env)
      if (status.running) {
        const stopped = await stopButler(process.env)
        if (!stopped.stopped && stopped.reason !== "not-running" && stopped.reason !== "stale") {
          console.error(`停止旧进程失败（pid=${stopped.pid ?? "?"}）`)
          process.exit(1)
        }
      }
      const result = startButlerDaemon(process.env)
      if (!(await waitForHealth(process.env))) {
        console.error(`服务启动失败；日志：${result.logFile}`)
        process.exit(1)
      }
      started = { pid: result.pid, logFile: result.logFile }
    }

    console.log("")
    console.log("配置完成：")
    console.log(
      `  微信：${wechatConfig.enabled ? (wechatConfig.token ? "已启用" : "已启用（token 缺失）") : "未启用"}`,
    )
    const plan = loaded.config.model.plan
    console.log(`  管家模型：${plan === undefined ? "未配置" : `${plan.provider}/${plan.model}`}`)
    console.log(
      `  任务层模型：${loaded.config.model.exec === undefined ? "跟随管家模型" : `${loaded.config.model.exec.provider}/${loaded.config.model.exec.model}`}`,
    )
    console.log(
      `  图片能力：${loaded.config.model.image === undefined ? (loaded.config.model.vision === undefined ? "未启用" : "仅图片理解") : "理解 + 生成"}`,
    )
    if (started) {
      const host = process.env["HOST"] ?? "127.0.0.1"
      const port = process.env["PORT"] ?? "3000"
      console.log(`  服务：running pid=${started.pid} http://${host}:${port}`)
      console.log(`  日志：${started.logFile}`)
    } else {
      const running = getButlerStatus(process.env)
      console.log(
        running.running
          ? `  服务：running pid=${running.pid}（配置已更新，重启后生效：butler restart）`
          : "  服务：未启动（butler start --daemon）",
      )
    }
  })

program
  .command("doctor")
  .description("Check local deployment prerequisites and optional API health")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .option("--api <url>", "also check a running API (default current PORT)")
  .option("--no-api", "skip the running API check")
  .option("--check-model-api", "make one minimal real model request (may incur cost)")
  .option("--require-llm", "fail when no LLM key or model roles are configured")
  .option("--json", "print JSON")
  .action(
    async (opts: {
      env?: string
      config?: string
      api?: string | boolean
      checkModelApi?: boolean
      requireLlm?: boolean
      json?: boolean
    }) => {
      prepareEnv(opts.env, opts.config)
      const apiUrl =
        opts.api === false
          ? undefined
          : typeof opts.api === "string"
            ? opts.api
            : `http://127.0.0.1:${process.env["PORT"] ?? "3000"}`
      const result = await runDoctor({
        cwd: process.cwd(),
        env: process.env,
        checkModelApi: opts.checkModelApi === true,
        requireLLM: opts.requireLlm === true,
        ...(opts.config === undefined ? {} : { configPath: opts.config }),
        ...(apiUrl ? { apiUrl } : {}),
      })
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        for (const check of result.checks) {
          console.log(`${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`)
        }
        console.log(result.ok ? "doctor: OK" : "doctor: FAILED")
      }
      if (!result.ok) process.exit(1)
    },
  )

program
  .command("backup")
  .description("Back up database + local memory/attachments; stop Butler first")
  .option("--output <dir>", "backup directory (default ./backups/<timestamp>)")
  .option("--api <url>", "API base URL used for running-state check")
  .option("--force", "skip the running API check (not recommended)")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .action(
    async (opts: {
      output?: string
      api?: string
      force?: boolean
      env?: string
      config?: string
    }) => {
      prepareEnv(opts.env, opts.config)
      const result = await runBackup({
        cwd: process.cwd(),
        env: process.env,
        ...(opts.output ? { output: opts.output } : {}),
        ...(opts.api ? { apiUrl: opts.api } : {}),
        ...(opts.force ? { force: true } : {}),
      })
      console.log(`backup complete: ${result.backupDir}`)
    },
  )

program
  .command("migrate-pglite-to-sqlite")
  .description("Copy PGlite public tables into a single SQLite file (Phase S); stop Butler first")
  .option("--pglite-dir <path>", "source PGlite data directory (default BUTLER_V5_PGLITE_DATA_DIR)")
  .option(
    "--sqlite-path <path>",
    "target SQLite file (default BUTLER_V5_SQLITE_PATH / ~/.butler/v5.sqlite)",
  )
  .option(
    "--session-sqlite-path <path>",
    "hybrid session sidecar SQLite（默认 env 解析；与 --sqlite-path 相同时会先缓冲再合并）",
  )
  .option(
    "--no-merge-session-sidecar",
    "skip merging BUTLER_V5_BUTLER_SESSION_STORE=sqlite sidecar",
  )
  .option("--dry-run", "only list source table row counts")
  .option("--force", "overwrite / clear existing target SQLite data")
  .option("--write-config", "set config.yaml server.database=sqlite and sqlitePath after success")
  .option("--api <url>", "API base URL used for running-state check")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .action(
    async (opts: {
      pgliteDir?: string
      sqlitePath?: string
      sessionSqlitePath?: string
      mergeSessionSidecar?: boolean
      dryRun?: boolean
      force?: boolean
      writeConfig?: boolean
      api?: string
      env?: string
      config?: string
    }) => {
      prepareEnv(opts.env, opts.config)
      const result = await runMigratePgliteToSqlite({
        env: process.env,
        cwd: process.cwd(),
        ...(opts.config ? { configPath: opts.config } : {}),
        ...(opts.api ? { apiUrl: opts.api } : {}),
        ...(opts.pgliteDir ? { pgliteDataDir: opts.pgliteDir } : {}),
        ...(opts.sqlitePath ? { sqlitePath: opts.sqlitePath } : {}),
        ...(opts.sessionSqlitePath ? { sessionSqlitePath: opts.sessionSqlitePath } : {}),
        ...(opts.mergeSessionSidecar === false ? { mergeSessionSidecar: false } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.force ? { force: true } : {}),
        ...(opts.writeConfig ? { writeConfig: true } : {}),
      })
      if (!result.ok) {
        console.error(result.reason)
        process.exit(1)
      }
      if (result.dryRun) {
        console.log(`dry-run source: ${result.sourceDataDir}`)
        for (const row of result.tables) {
          console.log(`  ${row.table}: ${row.rowsCopied}`)
        }
        return
      }
      const copied = result.tables.reduce((n, t) => n + t.rowsCopied, 0)
      console.log(`migrated ${copied} rows -> ${result.targetSqlitePath}`)
      for (const row of result.tables.filter((t) => t.rowsCopied > 0)) {
        console.log(`  ${row.table}: ${row.rowsCopied}`)
      }
      if (result.sessionsMerged > 0) {
        console.log(
          `merged ${result.sessionsMerged} butler_sessions from sidecar${result.sessionSidecarPath ? `: ${result.sessionSidecarPath}` : ""}`,
        )
      }
      if (result.configPath) {
        console.log(`config updated: ${result.configPath} (server.database=sqlite)`)
      } else {
        console.log(
          "next: set BUTLER_V5_DB=sqlite and BUTLER_V5_SQLITE_PATH, or re-run with --write-config",
        )
      }
    },
  )

program
  .command("restore")
  .description("Restore a backup; stop Butler first")
  .argument("<dir>", "backup directory containing manifest.json")
  .option("--api <url>", "API base URL used for running-state check")
  .option("--force", "skip the running API check (not recommended)")
  .option("--env <path>", "env file to load")
  .option("--config <path>", "config.yaml 路径")
  .action(
    async (dir: string, opts: { api?: string; force?: boolean; env?: string; config?: string }) => {
      prepareEnv(opts.env, opts.config)
      const result = await runRestore({
        backupDir: dir,
        cwd: process.cwd(),
        env: process.env,
        ...(opts.api ? { apiUrl: opts.api } : {}),
        ...(opts.force ? { force: true } : {}),
      })
      console.log(`restore complete: ${result.restoredFrom}`)
      if (result.previousPath) console.log(`previous data kept at: ${result.previousPath}`)
    },
  )

program
  .command("wechat-login")
  .description("扫码登录 iLink，并把 token 写入 credentials.yaml（无配置时回退到 env 文件）")
  .option("--env <path>", "env file to update (default: .env, then ~/.config/butler-v5/env)")
  .option("--config <path>", "config.yaml 路径")
  .action(async (opts: { env?: string; config?: string }) => {
    prepareEnv(opts.env, opts.config)
    const location = resolveConfigLocation(process.env, process.cwd(), opts.config)
    if (location.configFiles.length === 0) {
      // 兼容：没有 config.yaml 时仍写旧 env 文件。
      const envPath = resolveEnvFilePath(process.env, process.cwd())
      const result = await runWechatLogin({
        envPath,
        ...(process.env["WECHAT_BASE_URL"] ? { baseUrl: process.env["WECHAT_BASE_URL"] } : {}),
        ...(process.env["WECHAT_TOKEN"] ? { localTokens: [process.env["WECHAT_TOKEN"]] } : {}),
      })
      if (!result.ok) {
        console.error(result.reason)
        process.exit(1)
      }
      return
    }

    const { mkdtempSync, rmSync } = await import("node:fs")
    const { tmpdir } = await import("node:os")
    const dir = mkdtempSync(join(tmpdir(), "wfxm-wechat-login-"))
    const tempEnv = join(dir, "env")
    const login = await runWechatLogin({
      envPath: tempEnv,
      ...(process.env["WECHAT_BASE_URL"] ? { baseUrl: process.env["WECHAT_BASE_URL"] } : {}),
      ...(process.env["WECHAT_TOKEN"] ? { localTokens: [process.env["WECHAT_TOKEN"]] } : {}),
    })
    if (!login.ok) {
      rmSync(dir, { recursive: true, force: true })
      console.error(login.reason)
      process.exit(1)
    }
    const values = parseEnvFile(readFileSync(tempEnv, "utf8"))
    rmSync(dir, { recursive: true, force: true })
    const loaded = loadConfig({
      env: process.env,
      cwd: process.cwd(),
      ...(opts.config === undefined ? {} : { configPath: opts.config }),
    })
    const token = (values["WECHAT_TOKEN"] ?? "").trim()
    const accountId = (values["WECHAT_ACCOUNT_ID"] ?? "").trim()
    const ownerId = (values["BUTLER_OWNER_WECHAT_ID"] ?? "").trim()
    const saved = saveConfig({
      config: {
        ...loaded.config,
        wechat: {
          ...loaded.config.wechat,
          enabled: true,
          ...(accountId === "" ? {} : { accountId }),
          ...(ownerId === "" ? {} : { ownerId }),
        },
      },
      credentials: {
        ...credentialsFromConfig(loaded.config),
        ...(token === "" ? {} : { wechat: { token } }),
      },
      configPath: location.primaryConfig,
      credentialsPath: location.primaryCredentials,
    })
    console.log(`已写入 ${saved.credentialsPath}（不打印 token）。重启服务后生效。`)
  })

program
  .command("schedule")
  .description("Schedule / heartbeat (Owner API)")
  .argument("<action>", "tick — run one schedule evaluation pass")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .action(async (action: string, opts: { api: string }) => {
    if (action !== "tick") {
      console.error("action must be tick")
      process.exit(1)
    }
    const res = await fetch(`${opts.api}/v1/owner/schedule/tick`, { method: "POST" })
    console.log(await res.text())
    if (!res.ok) process.exit(1)
  })

program
  .command("conversations")
  .description("List conversations for a project (Owner API loopback)")
  .requiredOption("--project <id>", "project id (e.g. wechat, WFXM, proj-x)")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--limit <n>", "max rows", "50")
  .option("--offset <n>", "skip newest rows", "0")
  .option("--json", "pretty-print JSON response")
  .action(
    async (opts: {
      api: string
      project: string
      limit: string
      offset: string
      json?: boolean
    }) => {
      const qs = new URLSearchParams({
        projectId: opts.project,
        limit: opts.limit,
        offset: opts.offset,
      })
      const res = await fetch(`${opts.api}/v1/owner/conversations?${qs.toString()}`)
      const text = await res.text()
      if (opts.json) {
        try {
          console.log(JSON.stringify(JSON.parse(text), null, 2))
        } catch {
          console.log(text)
        }
      } else {
        console.log(text)
      }
      if (!res.ok) process.exit(1)
    },
  )

program
  .command("approvals")
  .description("List pending approval steps (Owner API loopback)")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .action(async (opts: { api: string }) => {
    const res = await fetch(`${opts.api}/v1/owner/approvals`)
    console.log(await res.text())
  })

program
  .command("approve")
  .description("Approve a waiting_approval step by id")
  .argument("<stepId>", "approval step id")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--capability <name>", "granted capability", "run_command")
  .option("--elevate-network", "stamp Grant sandboxProfile=network-allow")
  .option(
    "--network-allowlist <hosts>",
    "comma-separated host:port list (e.g. registry.npmjs.org:443,pypi.org:443)",
  )
  .action(
    async (
      stepId: string,
      opts: {
        api: string
        capability: string
        elevateNetwork?: boolean
        networkAllowlist?: string
      },
    ) => {
      const networkAllowlist = opts.networkAllowlist
        ?.split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      const res = await fetch(
        `${opts.api}/v1/owner/approvals/${encodeURIComponent(stepId)}/approve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            capabilities: [opts.capability],
            ...(opts.elevateNetwork ? { elevateNetwork: true } : {}),
            ...(networkAllowlist && networkAllowlist.length > 0 ? { networkAllowlist } : {}),
          }),
        },
      )
      console.log(await res.text())
    },
  )

program
  .command("deny")
  .description("Deny a waiting_approval step by id")
  .argument("<stepId>", "approval step id")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .action(async (stepId: string, opts: { api: string }) => {
    const res = await fetch(`${opts.api}/v1/owner/approvals/${encodeURIComponent(stepId)}/deny`, {
      method: "POST",
    })
    console.log(await res.text())
  })

program
  .command("cancel")
  .description("Cancel an active Run by id (Owner API)")
  .argument("<runId>", "run id")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--reason <text>", "cancel reason")
  .action(async (runId: string, opts: { api: string; reason?: string }) => {
    const res = await fetch(`${opts.api}/v1/owner/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subject: "owner",
        ...(opts.reason ? { reason: opts.reason } : {}),
      }),
    })
    console.log(await res.text())
    if (!res.ok) process.exit(1)
  })

program
  .command("expire-runs")
  .description("Expire active Runs past their deadline (Owner API)")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .action(async (opts: { api: string }) => {
    const res = await fetch(`${opts.api}/v1/owner/runs/expire-overdue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subject: "owner" }),
    })
    console.log(await res.text())
    if (!res.ok) process.exit(1)
  })

program
  .command("run")
  .description("Run a one-shot goal through the v5 butler loop (CLI RunTrigger)")
  .argument("<goal>", "goal text")
  .option("--subject <id>", "owner subject for policy evaluation")
  .option("--conversation-id <id>", "reuse an existing conversation id")
  .action(async (goal: string, opts: { subject?: string; conversationId?: string }) => {
    const { createProductionWiring } = await import("@butler/api/bootstrap-wiring.js")
    const { runCliGoal } = await import("@butler/api/cli-run.js")
    const boot = await createProductionWiring(process.env)
    if (!boot.ok) {
      console.error(boot.reason)
      process.exit(1)
    }
    try {
      const result = await runCliGoal({
        wiring: boot.value.wiring,
        goal,
        ...(opts.subject ? { subject: opts.subject } : {}),
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
      })
      console.log(result.reply)
      if (result.finalDecision === "WaitForApproval") {
        process.exit(2)
      }
    } finally {
      await boot.value.close()
    }
  })

program
  .command("sandbox-preflight")
  .description("Verify bubblewrap (bwrap) is available for BUTLER_V5_SANDBOX=bubblewrap")
  .option("--bwrap <path>", "bwrap binary path", "bwrap")
  .action(async (opts: { bwrap: string }) => {
    const { preflightBubblewrap } = await import("@butler/adapters/sandbox/bubblewrap-runner.js")
    const sandbox = (process.env["BUTLER_V5_SANDBOX"] ?? "").trim()
    if (sandbox === "bubblewrap") {
      console.error("BUTLER_V5_SANDBOX=bubblewrap — checking bwrap…")
    }
    const result = await preflightBubblewrap(opts.bwrap)
    if (!result.ok) {
      console.error(result.reason)
      console.error("Install bubblewrap (e.g. apt install bubblewrap) or unset BUTLER_V5_SANDBOX.")
      process.exit(1)
    }
    console.log(`bubblewrap ok: ${result.bwrapPath} (${result.version})`)
  })

program
  .command("sandbox-probe")
  .description(
    "Verify network-deny blocks and network-allow reaches probe URL (Grant elevateNetwork path)",
  )
  .option("--workspace <path>", "workspace root for bwrap bind")
  .option("--probe-url <url>", "HTTP URL to fetch inside sandbox", "http://127.0.0.1:3000/health")
  .action(async (opts: { workspace?: string; probeUrl: string }) => {
    const { createDefaultProcessRunner, probeSandboxNetworkIsolation } =
      await import("@butler/adapters/sandbox/sandbox-probe.js")
    const workspaceRoot = (
      opts.workspace ??
      process.env["BUTLER_V5_WORKSPACE_ROOT"] ??
      process.cwd()
    ).trim()
    const productionEnabled = (process.env["BUTLER_V5_SANDBOX"] ?? "").trim() === "bubblewrap"
    const result = await probeSandboxNetworkIsolation({
      workspaceRoot,
      env: { ...process.env, BUTLER_V5_SANDBOX: "bubblewrap" },
      runner: createDefaultProcessRunner(),
      probeUrl: opts.probeUrl,
    })
    if (!productionEnabled) {
      console.error(
        "note: BUTLER_V5_SANDBOX not set in shell; probe forced bubblewrap for isolation check",
      )
    }
    console.log(
      `sandbox probe: denyBlocked=${result.denyBlockedNetwork} allowReached=${result.allowReachedNetwork} url=${result.probeUrl}`,
    )
    if (!result.ok) {
      console.error(result.reason ?? "sandbox network probe failed")
      process.exit(1)
    }
    console.log("sandbox network probe ok")
  })

program
  .command("sandbox-probe-allowlist")
  .description("Verify Grant networkAllowlist egress proxy allows/blocks host:port (P2c)")
  .option("--workspace <path>", "workspace root for bwrap bind")
  .action(async (opts: { workspace?: string }) => {
    const { createDefaultProcessRunner, probeSandboxAllowlistEgress } =
      await import("@butler/adapters/sandbox/sandbox-probe.js")
    const workspaceRoot = (
      opts.workspace ??
      process.env["BUTLER_V5_WORKSPACE_ROOT"] ??
      process.cwd()
    ).trim()
    const result = await probeSandboxAllowlistEgress({
      workspaceRoot,
      runner: createDefaultProcessRunner(),
    })
    console.log(
      `allowlist probe: allowed=${result.allowedReachable} blocked=${result.blockedReachable}`,
    )
    if (!result.ok) {
      console.error(result.reason ?? "allowlist egress probe failed")
      process.exit(1)
    }
    console.log("sandbox allowlist probe ok")
  })

program
  .command("sandbox-probe-allowlist-slirp")
  .description("Verify P2d slirp netns blocks raw socket bypass (needs slirp4netns + unshare)")
  .option("--workspace <path>", "workspace root for bwrap bind")
  .action(async (opts: { workspace?: string }) => {
    const { createDefaultProcessRunner, probeSandboxAllowlistSlirpIsolation } =
      await import("@butler/adapters/sandbox/sandbox-probe.js")
    const workspaceRoot = (
      opts.workspace ??
      process.env["BUTLER_V5_WORKSPACE_ROOT"] ??
      process.cwd()
    ).trim()
    const result = await probeSandboxAllowlistSlirpIsolation({
      workspaceRoot,
      env: {
        ...process.env,
        BUTLER_V5_SANDBOX_EGRESS_ISOLATION: "slirp",
      },
      runner: createDefaultProcessRunner(),
    })
    console.log(
      `slirp probe: rawBlocked=${result.rawSocketBlocked} proxyPath=${result.proxyPathReachable}`,
    )
    if (!result.ok) {
      console.error(result.reason ?? "slirp allowlist probe failed")
      process.exit(1)
    }
    console.log("sandbox allowlist slirp probe ok")
  })

program
  .command("sandbox-p2d-preflight")
  .description("Check host readiness for P2d slirp+iptables spike (binaries + caps)")
  .action(async () => {
    const { preflightP2dSlirpEgress } = await import("@butler/adapters/sandbox/p2d-preflight.js")
    const result = preflightP2dSlirpEgress()
    for (const check of result.checks) {
      console.log(`${check.ok ? "ok" : "FAIL"} ${check.name}: ${check.detail}`)
    }
    console.log(result.note)
    if (!result.readyForSpike) process.exit(1)
  })

program
  .command("sandbox-probe-allowlist-pnpm")
  .description("Live npm registry HTTPS fetch via allowlist egress proxy (needs network)")
  .option("--workspace <path>", "workspace root for bwrap bind")
  .action(async (opts: { workspace?: string }) => {
    const { probeAllowlistPnpmRegistry } = await import("@butler/adapters/sandbox/sandbox-probe.js")
    const { probeSandboxAllowlistEgress, createDefaultProcessRunner } =
      await import("@butler/adapters/sandbox/sandbox-probe.js")
    const workspaceRoot = (
      opts.workspace ??
      process.env["BUTLER_V5_WORKSPACE_ROOT"] ??
      process.cwd()
    ).trim()
    const local = await probeSandboxAllowlistEgress({
      workspaceRoot,
      runner: createDefaultProcessRunner(),
    })
    if (!local.ok) {
      console.error(local.reason ?? "local allowlist probe failed")
      process.exit(1)
    }
    const live = await probeAllowlistPnpmRegistry({ workspaceRoot })
    if (!live.ok) {
      console.error(live.reason ?? "pnpm registry probe failed")
      process.exit(1)
    }
    console.log(`registry allowlist ok: ${(live.output ?? "").trim()}`)
  })

program
  .command("memory")
  .description("List or add Durable Memory via Owner API")
  .argument("<action>", "list | add | confirm | reject | delete")
  .argument("[arg]", "content for add, or memoryId for confirm/reject/delete")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--subject <id>", "memory subject")
  .option("--config <path>", "config.yaml 路径")
  .option("--env <path>", "env 文件路径")
  .action(
    async (
      action: string,
      arg: string | undefined,
      opts: { api: string; subject?: string; config?: string; env?: string },
    ) => {
      prepareEnv(opts.env, opts.config)
      const subject = (opts.subject ?? "").trim() || resolveMemoryOwnerSubject(process.env, "owner")
      const headers = {
        "content-type": "application/json",
      }
      if (action === "list") {
        const res = await fetch(
          `${opts.api}/v1/owner/memories?subject=${encodeURIComponent(subject)}`,
          { headers },
        )
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "add") {
        if (!arg?.trim()) {
          console.error("usage: butler memory add <content>")
          process.exit(1)
        }
        const res = await fetch(`${opts.api}/v1/owner/memories`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            subject,
            content: arg,
            sourceKind: "owner",
          }),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "confirm" || action === "reject" || action === "delete") {
        if (!arg?.trim()) {
          console.error(`usage: butler memory ${action} <memoryId>`)
          process.exit(1)
        }
        const res = await fetch(
          action === "delete"
            ? `${opts.api}/v1/owner/memories/${arg}`
            : `${opts.api}/v1/owner/memories/${arg}/${action}`,
          {
            method: action === "delete" ? "DELETE" : "POST",
            headers,
          },
        )
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      console.error("action must be list | add | confirm | reject | delete")
      process.exit(1)
    },
  )

program
  .command("memory-import-legacy")
  .description("Import legacy memory.json into durable_memories (M3); use after embedded cutover")
  .argument("<path>", "path to legacy memory.json")
  .option("--subject <id>", "default subject when a row omits ownerId", "owner")
  .option("--config <path>", "config.yaml 路径")
  .option("--env <path>", "env 文件路径")
  .option("--project <id>", "project token appended to provenance note (e.g. wechat)")
  .option("--dry-run", "parse and count only; do not write", false)
  .action(
    async (
      path: string,
      opts: { subject: string; config?: string; env?: string; project?: string; dryRun?: boolean },
    ) => {
      prepareEnv(opts.env, opts.config)
      const ownerSubject = resolveMemoryOwnerSubject(process.env, opts.subject)
      const subjectOverrides: Record<string, string> = {}
      if (ownerSubject !== "owner") subjectOverrides["owner"] = ownerSubject
      const { createProductionWiring } = await import("@butler/api/bootstrap-wiring.js")
      const { importLegacyMemoryFile } = await import("@butler/api/memory/import-legacy-memory.js")
      const boot = await createProductionWiring(process.env)
      if (!boot.ok) {
        console.error(boot.reason)
        process.exit(1)
      }
      const store = boot.value.wiring.durableMemoryStore
      if (store === null) {
        console.error("durable memory store unavailable")
        process.exit(1)
      }
      try {
        const result = await importLegacyMemoryFile(store, {
          path: resolve(path),
          defaultSubject: ownerSubject,
          ...(Object.keys(subjectOverrides).length > 0 ? { subjectOverrides } : {}),
          ...(opts.project !== undefined ? { projectId: opts.project } : {}),
          dryRun: Boolean(opts.dryRun),
        })
        console.log(JSON.stringify(result, null, 2))
      } finally {
        await boot.value.close()
      }
    },
  )

program
  .command("project-knowledge")
  .description("Project Knowledge ingest/list via Owner API (WFXM MVP)")
  .argument("<action>", "list | add | get | delete | promote-doc | snapshot | sync")
  .argument("[arg]", "item id, document id, or note content")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--project <id>", "project id", "WFXM")
  .option("--kind <kind>", "note | document | workspace_snapshot", "note")
  .option("--title <title>", "optional title")
  .option("--path <path>", "relative path for snapshot")
  .action(
    async (
      action: string,
      arg: string | undefined,
      opts: { api: string; project: string; kind: string; title?: string; path?: string },
    ) => {
      const headers = { "content-type": "application/json" }
      const base = `${opts.api}/v1/owner/project-knowledge`
      if (action === "list") {
        const res = await fetch(`${base}?projectId=${encodeURIComponent(opts.project)}`, {
          headers,
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "add") {
        if (!arg?.trim()) {
          console.error("usage: butler project-knowledge add <content>")
          process.exit(1)
        }
        const res = await fetch(base, {
          method: "POST",
          headers,
          body: JSON.stringify({
            projectId: opts.project,
            kind: opts.kind === "note" ? "manual_note" : opts.kind,
            title: opts.title,
            text: arg,
          }),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "get") {
        if (!arg?.trim()) {
          console.error("usage: butler project-knowledge get <id>")
          process.exit(1)
        }
        const res = await fetch(`${base}/${arg}`, { headers })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "delete") {
        if (!arg?.trim()) {
          console.error("usage: butler project-knowledge delete <id>")
          process.exit(1)
        }
        const res = await fetch(`${base}/${arg}`, { method: "DELETE", headers })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "promote-doc") {
        if (!arg?.trim()) {
          console.error("usage: butler project-knowledge promote-doc <documentId>")
          process.exit(1)
        }
        const res = await fetch(
          `${opts.api}/v1/owner/documents/${encodeURIComponent(arg)}/promote-project-knowledge`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ projectId: opts.project }),
          },
        )
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "snapshot") {
        if (!opts.path?.trim()) {
          console.error("usage: butler project-knowledge snapshot --path <relative-path>")
          process.exit(1)
        }
        const res = await fetch(base, {
          method: "POST",
          headers,
          body: JSON.stringify({
            projectId: opts.project,
            kind: "file_snapshot",
            title: opts.title ?? opts.path,
            filePath: opts.path,
          }),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "sync") {
        const res = await fetch(`${base}/sync`, { method: "POST", headers })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      console.error("action must be list | add | get | delete | promote-doc | snapshot | sync")
      process.exit(1)
    },
  )

program
  .command("document")
  .description("Ingest or manage documents via Owner API")
  .argument("<action>", "list | add | get | delete | promote")
  .argument("[arg]", "title for add, or documentId for get/delete/promote")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--subject <id>", "document subject", "owner")
  .option("--format <fmt>", "plaintext | markdown | pdf", "plaintext")
  .option("--text <body>", "extracted text body for add")
  .option("--file <path>", "read UTF-8 text from file for add")
  .action(
    async (
      action: string,
      arg: string | undefined,
      opts: {
        api: string
        subject: string
        format: string
        text?: string
        file?: string
      },
    ) => {
      const headers = {
        "content-type": "application/json",
      }
      if (action === "list") {
        const res = await fetch(
          `${opts.api}/v1/owner/documents?subject=${encodeURIComponent(opts.subject)}`,
          { headers },
        )
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "add") {
        const { readFileSync } = await import("node:fs")
        const title = arg?.trim()
        if (!title) {
          console.error("usage: butler document add <title> --text ... | --file ...")
          process.exit(1)
        }
        let text = opts.text ?? ""
        if (opts.file) {
          text = readFileSync(opts.file, "utf8")
        }
        const res = await fetch(`${opts.api}/v1/owner/documents`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            subject: opts.subject,
            title,
            format: opts.format,
            text,
            ...(opts.file ? { provenance: { sourcePath: opts.file } } : {}),
          }),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "get" || action === "delete" || action === "promote") {
        if (!arg?.trim()) {
          console.error(`usage: butler document ${action} <documentId>`)
          process.exit(1)
        }
        const url =
          action === "promote"
            ? `${opts.api}/v1/owner/documents/${arg}/promote-memory`
            : `${opts.api}/v1/owner/documents/${arg}`
        const res = await fetch(url, {
          method: action === "get" ? "GET" : action === "delete" ? "DELETE" : "POST",
          headers,
          ...(action === "promote" ? { body: "{}" } : {}),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      console.error("action must be list | add | get | delete | promote")
      process.exit(1)
    },
  )

program
  .command("traces")
  .description("List or clear local traces (Owner API)")
  .argument("[action]", "list (default) | clear", "list")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--run-id <id>", "filter by runId")
  .option("--conversation-id <id>", "filter by conversationId")
  .option("--kind <kind>", "run|step|capability|policy|grant|approval")
  .option("--limit <n>", "max events", "100")
  .option("--offset <n>", "skip newest events", "0")
  .action(
    async (
      action: string,
      opts: {
        api: string
        runId?: string
        conversationId?: string
        kind?: string
        limit: string
        offset: string
      },
    ) => {
      const headers = {
        "content-type": "application/json",
      }
      if (action === "clear") {
        const res = await fetch(`${opts.api}/v1/owner/traces/clear`, {
          method: "POST",
          headers,
          body: "{}",
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      const qs = new URLSearchParams()
      if (opts.runId) qs.set("runId", opts.runId)
      if (opts.conversationId) qs.set("conversationId", opts.conversationId)
      if (opts.kind) qs.set("kind", opts.kind)
      qs.set("limit", opts.limit)
      qs.set("offset", opts.offset)
      const res = await fetch(`${opts.api}/v1/owner/traces?${qs.toString()}`, { headers })
      console.log(await res.text())
      if (!res.ok) process.exit(1)
    },
  )

program
  .command("task")
  .description("Manage Tasks / Procedures via Owner API")
  .argument("<action>", "list | add | run | done | proc-list | proc-add")
  .argument("[arg]", "title for add, taskId for run/done, or procedure JSON for proc-add")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--subject <id>", "task subject", "owner")
  .option("--goal <text>", "goal for add")
  .option("--procedure-id <id>", "bind procedure on add")
  .action(
    async (
      action: string,
      arg: string | undefined,
      opts: { api: string; subject: string; goal?: string; procedureId?: string },
    ) => {
      const headers = {
        "content-type": "application/json",
      }
      if (action === "list") {
        const res = await fetch(
          `${opts.api}/v1/owner/tasks?subject=${encodeURIComponent(opts.subject)}`,
          { headers },
        )
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "proc-list") {
        const res = await fetch(`${opts.api}/v1/owner/procedures`, { headers })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "proc-add") {
        if (!arg?.trim()) {
          console.error('usage: butler task proc-add \'{"name":"x","steps":[...]}\'')
          process.exit(1)
        }
        const res = await fetch(`${opts.api}/v1/owner/procedures`, {
          method: "POST",
          headers,
          body: arg,
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "add") {
        if (!arg?.trim() || !opts.goal?.trim()) {
          console.error("usage: butler task add <title> --goal <text> [--procedure-id id]")
          process.exit(1)
        }
        const res = await fetch(`${opts.api}/v1/owner/tasks`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            subject: opts.subject,
            title: arg,
            goal: opts.goal,
            ...(opts.procedureId ? { procedureId: opts.procedureId, procedureStepIndex: 0 } : {}),
          }),
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      if (action === "run" || action === "done") {
        if (!arg?.trim()) {
          console.error(`usage: butler task ${action} <taskId>`)
          process.exit(1)
        }
        const res = await fetch(`${opts.api}/v1/owner/tasks/${arg}/${action}`, {
          method: "POST",
          headers,
          body: "{}",
        })
        console.log(await res.text())
        if (!res.ok) process.exit(1)
        return
      }
      console.error("action must be list | add | run | done | proc-list | proc-add")
      process.exit(1)
    },
  )

program
  .command("mcp")
  .description("MCP Owner operations (loopback API)")
  .argument("<action>", "status | revoke-grants")
  .argument("[serverId]", "MCP server id (revoke-grants)")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .action(async (action: string, serverId: string | undefined, opts: { api: string }) => {
    const base = opts.api.replace(/\/$/, "")
    if (action === "status") {
      const res = await fetch(`${base}/v1/owner/mcp/status`)
      console.log(await res.text())
      if (!res.ok) process.exit(1)
      return
    }
    if (action === "revoke-grants") {
      const id = (serverId ?? "").trim()
      if (!id) {
        console.error("serverId required for revoke-grants")
        process.exit(1)
      }
      const res = await fetch(
        `${base}/v1/owner/mcp/servers/${encodeURIComponent(id)}/revoke-grants`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ subject: "owner" }),
        },
      )
      console.log(await res.text())
      if (!res.ok) process.exit(1)
      return
    }
    console.error(`unknown mcp action: ${action}`)
    process.exit(1)
  })

program
  .command("verify")
  .description("Verify v5 migrations registry and optional Owner API health")
  .option("--api <url>", "API base URL to ping /health", "")
  .action(async (opts: { api: string }) => {
    const { listMigrationFiles } = await import("@butler/persistence")
    const files = listMigrationFiles()
    const required = [
      "0004_durable_memory.sql",
      "0005_documents.sql",
      "0006_task_procedure.sql",
      "0010_project_knowledge.sql",
    ] as const
    const missing = required.filter((name) => !files.includes(name))
    if (missing.length > 0) {
      console.error(`verify failed: missing migrations ${missing.join(", ")}`)
      process.exit(1)
    }
    console.log(`v5 verify: migrations ok (${files.length} files)`)
    for (const name of files) console.log(`  - ${name}`)

    const api = opts.api.trim()
    if (!api) return
    const res = await fetch(`${api.replace(/\/$/, "")}/health`)
    const text = await res.text()
    if (!res.ok) {
      console.error(`verify failed: /health ${res.status} ${text}`)
      process.exit(1)
    }
    console.log(`v5 verify: health ok ${text}`)
  })

program
  .command("incident:show")
  .description("Show one incident by id (Owner API loopback)")
  .requiredOption("--id <incidentId>", "problem id, e.g. IN-7K3F9Q")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--json", "pretty-print JSON response")
  .action(async (opts: { id: string; api: string; json?: boolean }) => {
    const id = opts.id.trim().toUpperCase()
    const res = await fetch(`${opts.api}/v1/owner/incidents/${encodeURIComponent(id)}`)
    const text = await res.text()
    if (opts.json) {
      try {
        console.log(JSON.stringify(JSON.parse(text), null, 2))
      } catch {
        console.log(text)
      }
    } else {
      console.log(text)
    }
    if (!res.ok) process.exit(1)
  })

program
  .command("incident:list")
  .description("List incidents with optional filters (Owner API loopback)")
  .option("--subject <id>", "owner subject")
  .option(
    "--stage <stage>",
    "inbound | llm | tool | task | media | notification | request | startup",
  )
  .option("--status <status>", "open | reported | resolved")
  .option("--since <window>", "epoch ms, ISO time, or relative like 24h / 7d")
  .option("--limit <n>", "max rows", "50")
  .option("--api <url>", "API base URL", "http://127.0.0.1:3000")
  .option("--json", "pretty-print JSON response")
  .action(
    async (opts: {
      subject?: string
      stage?: string
      status?: string
      since?: string
      limit: string
      api: string
      json?: boolean
    }) => {
      const qs = new URLSearchParams({ limit: opts.limit })
      if (opts.subject) qs.set("subject", opts.subject)
      if (opts.stage) qs.set("stage", opts.stage)
      if (opts.status) qs.set("status", opts.status)
      if (opts.since) qs.set("since", opts.since)
      const res = await fetch(`${opts.api}/v1/owner/incidents?${qs.toString()}`)
      const text = await res.text()
      if (opts.json) {
        try {
          console.log(JSON.stringify(JSON.parse(text), null, 2))
        } catch {
          console.log(text)
        }
      } else {
        console.log(text)
      }
      if (!res.ok) process.exit(1)
    },
  )

program.parseAsync(process.argv).catch((err) => {
  console.error(err)
  process.exit(1)
})

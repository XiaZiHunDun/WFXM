/**
 * 部署运维命令：init / doctor / backup / restore。
 *
 * 这些函数不依赖 Hono/LLM，便于在干净环境中单独测试。
 */
import { spawnSync } from "node:child_process"
import {
  constants as fsConstants,
  accessSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { Effect } from "effect"
import { pickPlanLLM, resolveLLMModel } from "@butler/adapters"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { resolveButlerDbKind } from "@butler/persistence"

const DEFAULT_ENV_RELATIVE = ".env"
const NATIVE_ENV_PATH = join(homedir(), ".config", "butler-v5", "env")
const DEFAULT_MEMORY_PATH = join(homedir(), ".butler", "memory", "memory.json")
const DEFAULT_ATTACHMENTS_DIR = join(".butler", "attachments")
const LEGACY_ILINK_SYNC_PATH = join(homedir(), ".config", "butler-v5", "ilink-sync.json")

const MINIMAL_ENV = `# Butler v5 最小配置（由 butler init 生成）
BUTLER_V5_DB=pglite
# 数据目录默认 ~/.butler/v5-data；取消下一行可自定义。
# BUTLER_V5_PGLITE_DATA_DIR=~/.butler/v5-data

# 至少配置一个模型 provider：
DEEPSEEK_API_KEY=
# ANTHROPIC_API_KEY=
# MINIMAX_CN_API_KEY=

# 微信 iLink（可选）：
# BUTLER_V5_ILINK_ENABLED=1
# WECHAT_TOKEN=
`

export type DoctorStatus = "ok" | "warn" | "fail"

export interface DoctorCheck {
  readonly id: string
  readonly status: DoctorStatus
  readonly detail: string
}

export interface DoctorResult {
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
}

export interface InitResult {
  readonly envPath: string
  readonly created: boolean
  readonly dataDir: string
}

function expandHome(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

/** 读取简单 dotenv：支持 KEY=VALUE、引号、注释与 export 前缀。 */
export function parseEnvFile(content: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line
    const eq = withoutExport.indexOf("=")
    if (eq <= 0) continue
    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = withoutExport.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    } else {
      const comment = value.match(/\s+#/)
      if (comment?.index !== undefined) value = value.slice(0, comment.index).trim()
    }
    values[key] = value
  }
  return values
}

/** .env 只填充缺失或为空的环境变量；外部显式注入优先。 */
export function applyEnvFile(target: NodeJS.ProcessEnv, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    if ((target[key] ?? "").trim() === "" && value.trim() !== "") {
      target[key] = value
    }
  }
}

export function resolveEnvFilePath(env: NodeJS.ProcessEnv, cwd: string): string {
  const explicit = (env["BUTLER_ENV_FILE"] ?? env["BUTLER_V5_ENV_PATH"] ?? "").trim()
  if (explicit !== "") return resolve(cwd, expandHome(explicit))
  const local = join(cwd, DEFAULT_ENV_RELATIVE)
  if (existsSync(local)) return local
  return NATIVE_ENV_PATH
}

export function loadProjectEnv(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const path = resolveEnvFilePath(env, cwd)
  if (!existsSync(path)) return undefined
  applyEnvFile(env, parseEnvFile(readFileSync(path, "utf8")))
  return path
}

export function resolveDataDir(env: NodeJS.ProcessEnv): string {
  const explicit = (env["BUTLER_V5_PGLITE_DATA_DIR"] ?? "").trim()
  if (explicit === "" || explicit.toLowerCase() === "memory" || explicit === ":memory:") {
    return explicit.toLowerCase() === "memory" || explicit === ":memory:"
      ? ":memory:"
      : join(homedir(), ".butler", "v5-data")
  }
  return resolve(expandHome(explicit))
}

function resolveMemoryPath(env: NodeJS.ProcessEnv, cwd: string): string {
  const raw = (env["BUTLER_V5_MEMORY_PATH"] ?? "").trim()
  return raw === "" ? DEFAULT_MEMORY_PATH : resolve(cwd, expandHome(raw))
}

function resolveAttachmentsDir(env: NodeJS.ProcessEnv, cwd: string): string {
  const raw = (env["BUTLER_V5_ATTACHMENTS_DIR"] ?? "").trim()
  return resolve(cwd, expandHome(raw === "" ? DEFAULT_ATTACHMENTS_DIR : raw))
}

function resolveIlinkSyncPath(env: NodeJS.ProcessEnv, cwd: string): string {
  const explicit = (env["BUTLER_V5_ILINK_SYNC_BUF_PATH"] ?? "").trim()
  if (explicit !== "") return resolve(cwd, expandHome(explicit))
  if (existsSync(LEGACY_ILINK_SYNC_PATH)) return LEGACY_ILINK_SYNC_PATH
  const dataDir = resolveDataDir(env)
  return dataDir === ":memory:"
    ? LEGACY_ILINK_SYNC_PATH
    : resolve(cwd, dataDir, "..", "ilink", "ilink-sync.json")
}

function isWritable(path: string): boolean {
  try {
    accessSync(path, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function nearestExistingPath(path: string): string {
  let current = path
  while (!existsSync(current) && current !== dirname(current)) current = dirname(current)
  return current
}

function validPort(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return true
  const port = Number(raw)
  return Number.isInteger(port) && port > 0 && port <= 65535
}

async function checkApi(apiUrl: string | undefined): Promise<DoctorCheck | undefined> {
  if (!apiUrl) return undefined
  const base = apiUrl.replace(/\/$/, "")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2_000)
  try {
    const response = await fetch(`${base}/health`, { signal: controller.signal })
    const body = (await response.json().catch(() => undefined)) as
      { status?: string; version?: string } | undefined
    if (response.ok && body?.status === "ok") {
      return {
        id: "api",
        status: "ok",
        detail: `running at ${base} (version ${body.version ?? "unknown"})`,
      }
    }
    return { id: "api", status: "warn", detail: `${base}/health returned HTTP ${response.status}` }
  } catch {
    return { id: "api", status: "warn", detail: `not reachable at ${base} (service not running?)` }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeModelError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, "sk-***")
    .replace(/Bearer\s+\S+/gi, "Bearer ***")
    .replace(/(api[_-]?key|authorization|token)\s*[:=]\s*\S+/gi, "$1=***")
    .slice(0, 240)
}

async function checkModelApi(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const resolved = resolveLLMModel(env, "plan")
  const adapter = pickPlanLLM(env)
  if (!resolved || !adapter) {
    return {
      id: "model-api",
      status: "warn",
      detail: "no plan model configured; skipped live API check",
    }
  }
  const timeoutMs = 30_000
  try {
    const response = await Effect.runPromise(
      adapter
        .complete([{ role: "user", content: "Reply with OK only." }])
        .pipe(Effect.timeout(timeoutMs)),
    )
    return {
      id: "model-api",
      status: "ok",
      detail: `${resolved.provider}/${resolved.model} responded (${response.content.length} chars)`,
    }
  } catch (error) {
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? (error as { readonly status?: number | null }).status
        : null
    const authFailure = status === 401 || status === 403
    return {
      id: "model-api",
      status: "fail",
      detail: authFailure
        ? `${resolved.provider}/${resolved.model} authentication/authorization failed (HTTP ${status}); check the configured key`
        : `${resolved.provider}/${resolved.model} unavailable: ${sanitizeModelError(error)}`,
    }
  }
}

export interface DoctorOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly envFile?: string
  readonly apiUrl?: string
  readonly checkModelApi?: boolean
  readonly modelProbe?: () => Promise<DoctorCheck>
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const checks: DoctorCheck[] = []

  const major = Number(process.versions.node.split(".")[0] ?? 0)
  const supported = major === 22
  checks.push({
    id: "node",
    status: supported ? "ok" : "fail",
    detail: `Node.js ${process.versions.node}${supported ? "" : " (RC1 requires 22.x)"}`,
  })

  const envFile = options.envFile ?? resolveEnvFilePath(env, cwd)
  checks.push({
    id: "env-file",
    status: existsSync(envFile) ? "ok" : "warn",
    detail: existsSync(envFile) ? envFile : `${envFile} not found (run: butler init)`,
  })

  const kind = resolveButlerDbKind(env)
  if (kind === "postgres") {
    const url = (env["DATABASE_URL"] ?? "").trim()
    checks.push({
      id: "database",
      status: url ? "ok" : "fail",
      detail: url ? "BUTLER_V5_DB=postgres, DATABASE_URL is set" : "postgres requires DATABASE_URL",
    })
  } else {
    const dataDir = resolveDataDir(env)
    if (dataDir === ":memory:") {
      checks.push({
        id: "database",
        status: "warn",
        detail: "PGlite memory mode: data is lost on restart",
      })
    } else {
      const writable = isWritable(existsSync(dataDir) ? dataDir : nearestExistingPath(dataDir))
      checks.push({
        id: "database",
        status: writable ? "ok" : "fail",
        detail: writable
          ? `PGlite data dir ${dataDir}`
          : `PGlite data dir is not writable: ${dataDir}`,
      })
    }
  }

  const providers = [
    "DEEPSEEK_API_KEY",
    "ANTHROPIC_API_KEY",
    "MINIMAX_CN_API_KEY",
    "MINIMAX_API_KEY",
    "DASHSCOPE_API_KEY",
  ]
  const configured = providers.filter((name) => (env[name] ?? "").trim() !== "")
  checks.push({
    id: "llm",
    status: configured.length > 0 ? "ok" : "warn",
    detail:
      configured.length > 0
        ? `LLM key configured: ${configured.join(", ")}`
        : "no LLM API key found; server can start but model calls will fail",
  })

  checks.push({
    id: "port",
    status: validPort(env["PORT"]) && validPort(env["WS_PORT"]) ? "ok" : "fail",
    detail:
      validPort(env["PORT"]) && validPort(env["WS_PORT"])
        ? `PORT=${env["PORT"] ?? "3000"}, WS_PORT=${env["WS_PORT"] ?? "3001"}`
        : "PORT / WS_PORT must be integers between 1 and 65535",
  })

  if (options.checkModelApi === true) {
    const probe = options.modelProbe ?? (() => checkModelApi(env))
    checks.push(await probe())
  }

  const apiCheck = await checkApi(options.apiUrl)
  if (apiCheck) checks.push(apiCheck)

  return { ok: checks.every((check) => check.status !== "fail"), checks }
}

export interface InitOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly envPath?: string
  readonly force?: boolean
}

export function runInit(options: InitOptions = {}): InitResult {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  // init 始终写入当前目录的 .env；只有显式 --env-file 才写其他位置。
  const envPath = options.envPath
    ? resolve(cwd, expandHome(options.envPath))
    : join(cwd, DEFAULT_ENV_RELATIVE)

  if (existsSync(envPath) && options.force !== true) {
    return { envPath, created: false, dataDir: resolveDataDir(env) }
  }

  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 })
  // init 只生成最小配置；完整选项见仓库 .env.example。
  const template = MINIMAL_ENV
  writeFileSync(envPath, template, { mode: 0o600 })
  chmodSync(envPath, 0o600)

  const fileValues = parseEnvFile(template)
  const merged = { ...env }
  applyEnvFile(merged, fileValues)
  const dataDir = resolveDataDir(merged)
  if (dataDir !== ":memory:") mkdirSync(dataDir, { recursive: true, mode: 0o700 })

  return { envPath, created: true, dataDir }
}

function timestampFor(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")
}

async function ensureStopped(apiUrl: string, force: boolean): Promise<void> {
  if (force) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2_000)
  try {
    // 只要端口上有 HTTP 响应就视为仍在运行；/health 返回 503 也不能复制活动数据库。
    await fetch(`${apiUrl.replace(/\/$/, "")}/health`, { signal: controller.signal })
    throw new Error(
      `Butler is still running at ${apiUrl}; stop it before backup/restore (or use --force).`,
    )
  } catch (error) {
    if (error instanceof Error && error.message.includes("still running")) throw error
    // 连接失败/超时：服务已停止，符合预期。
  } finally {
    clearTimeout(timer)
  }
}

function copyIfExists(source: string, target: string): boolean {
  if (!existsSync(source)) return false
  mkdirSync(dirname(target), { recursive: true })
  const stat = statSync(source)
  if (stat.isDirectory()) cpSync(source, target, { recursive: true })
  else copyFileSync(source, target)
  return true
}

function postgresEnv(url: string): NodeJS.ProcessEnv {
  const parsed = new URL(url)
  return {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: parsed.pathname.replace(/^\//, "") || "postgres",
  }
}

function runPostgresTool(
  tool: "pg_dump" | "pg_restore",
  args: string[],
  url: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): void {
  const result = spawnSync(tool, args, {
    env: { ...baseEnv, ...postgresEnv(url) },
    stdio: "inherit",
  })
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new Error(`${tool} not found; install PostgreSQL client tools first`)
  }
  if (result.status !== 0)
    throw new Error(`${tool} exited with status ${result.status ?? "unknown"}`)
}

export interface BackupOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly output?: string
  readonly apiUrl?: string
  readonly force?: boolean
  readonly now?: Date
}

export interface BackupResult {
  readonly backupDir: string
}

export async function runBackup(options: BackupOptions = {}): Promise<BackupResult> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const apiUrl = options.apiUrl ?? `http://127.0.0.1:${env["PORT"] ?? "3000"}`
  await ensureStopped(apiUrl, options.force === true)

  const kind = resolveButlerDbKind(env)
  const defaultRoot = resolve(cwd, "backups")
  const backupDir = options.output
    ? resolve(cwd, expandHome(options.output))
    : join(defaultRoot, timestampFor(options.now ?? new Date()))
  if (existsSync(backupDir) && readdirSync(backupDir).length > 0) {
    throw new Error(`backup destination is not empty: ${backupDir}`)
  }
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })

  const manifest: Record<string, unknown> = {
    format: 1,
    kind,
    createdAt: (options.now ?? new Date()).toISOString(),
    butlerVersion: env["BUTLER_VERSION"] ?? "unknown",
  }

  if (kind === "pglite") {
    const dataDir = resolveDataDir(env)
    if (dataDir === ":memory:")
      throw new Error("PGlite memory mode has no persistent data to back up")
    if (!existsSync(dataDir)) throw new Error(`PGlite data directory does not exist: ${dataDir}`)
    if (isPathInside(dataDir, backupDir)) {
      throw new Error("backup output must not be inside the active PGlite data directory")
    }
    copyIfExists(dataDir, join(backupDir, "pglite"))
    manifest["pgliteSource"] = dataDir
  } else {
    const url = (env["DATABASE_URL"] ?? "").trim()
    if (!url) throw new Error("BUTLER_V5_DB=postgres requires DATABASE_URL")
    runPostgresTool(
      "pg_dump",
      [
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--file",
        join(backupDir, "postgres.dump"),
      ],
      url,
      env,
    )
  }

  const memoryPath = resolveMemoryPath(env, cwd)
  if (copyIfExists(memoryPath, join(backupDir, "memory.json"))) {
    manifest["memorySource"] = memoryPath
  }
  const attachmentsDir = resolveAttachmentsDir(env, cwd)
  if (copyIfExists(attachmentsDir, join(backupDir, "attachments"))) {
    manifest["attachmentsSource"] = attachmentsDir
  }
  const ilinkSyncPath = resolveIlinkSyncPath(env, cwd)
  if (copyIfExists(ilinkSyncPath, join(backupDir, "ilink", "ilink-sync.json"))) {
    manifest["ilinkSyncSource"] = ilinkSyncPath
  }

  writeFileSync(join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
    mode: 0o600,
  })
  return { backupDir }
}

export interface RestoreOptions {
  readonly backupDir: string
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly apiUrl?: string
  readonly force?: boolean
  readonly now?: Date
}

export interface RestoreResult {
  readonly restoredFrom: string
  readonly previousPath?: string
}

export async function runRestore(options: RestoreOptions): Promise<RestoreResult> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const source = resolve(cwd, expandHome(options.backupDir))
  const manifestPath = join(source, "manifest.json")
  if (!existsSync(manifestPath))
    throw new Error(`invalid backup (manifest.json missing): ${source}`)
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    format?: number
    kind?: string
  }
  if (manifest.format !== 1)
    throw new Error(`unsupported backup format: ${String(manifest.format)}`)

  const apiUrl = options.apiUrl ?? `http://127.0.0.1:${env["PORT"] ?? "3000"}`
  await ensureStopped(apiUrl, options.force === true)
  const stamp = timestampFor(options.now ?? new Date())

  if (manifest.kind === "pglite") {
    if (resolveButlerDbKind(env) !== "pglite") {
      throw new Error(
        "backup is PGlite but current BUTLER_V5_DB is postgres; switching backends is not automatic",
      )
    }
    const sourceData = join(source, "pglite")
    if (!existsSync(sourceData)) throw new Error(`backup is missing pglite/: ${source}`)
    const target = resolveDataDir(env)
    if (target === ":memory:") throw new Error("cannot restore into PGlite memory mode")
    let previousPath: string | undefined
    if (existsSync(target)) {
      previousPath = `${target}.pre-restore-${stamp}`
      renameSync(target, previousPath)
    }
    mkdirSync(dirname(target), { recursive: true })
    cpSync(sourceData, target, { recursive: true })

    const memorySource = join(source, "memory.json")
    if (existsSync(memorySource)) {
      const memoryTarget = resolveMemoryPath(env, cwd)
      if (existsSync(memoryTarget)) {
        renameSync(memoryTarget, `${memoryTarget}.pre-restore-${stamp}`)
      }
      mkdirSync(dirname(memoryTarget), { recursive: true })
      copyFileSync(memorySource, memoryTarget)
    }
    const attachmentsSource = join(source, "attachments")
    if (existsSync(attachmentsSource)) {
      const attachmentsTarget = resolveAttachmentsDir(env, cwd)
      if (existsSync(attachmentsTarget)) {
        renameSync(attachmentsTarget, `${attachmentsTarget}.pre-restore-${stamp}`)
      }
      mkdirSync(dirname(attachmentsTarget), { recursive: true })
      cpSync(attachmentsSource, attachmentsTarget, { recursive: true })
    }
    const ilinkSyncSource = join(source, "ilink", "ilink-sync.json")
    if (existsSync(ilinkSyncSource)) {
      const ilinkSyncTarget = resolveIlinkSyncPath(env, cwd)
      if (existsSync(ilinkSyncTarget)) {
        renameSync(ilinkSyncTarget, `${ilinkSyncTarget}.pre-restore-${stamp}`)
      }
      mkdirSync(dirname(ilinkSyncTarget), { recursive: true, mode: 0o700 })
      copyFileSync(ilinkSyncSource, ilinkSyncTarget)
      chmodSync(ilinkSyncTarget, 0o600)
    }
    return { restoredFrom: source, ...(previousPath ? { previousPath } : {}) }
  }

  if (manifest.kind === "postgres") {
    if (resolveButlerDbKind(env) !== "postgres") {
      throw new Error(
        "backup is Postgres but current BUTLER_V5_DB is pglite; switching backends is not automatic",
      )
    }
    const dump = join(source, "postgres.dump")
    if (!existsSync(dump)) throw new Error(`backup is missing postgres.dump: ${source}`)
    const url = (env["DATABASE_URL"] ?? "").trim()
    if (!url) throw new Error("BUTLER_V5_DB=postgres requires DATABASE_URL")
    runPostgresTool(
      "pg_restore",
      ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", url, dump],
      url,
      env,
    )
    return { restoredFrom: source }
  }

  throw new Error(`unknown backup kind: ${String(manifest.kind)}`)
}

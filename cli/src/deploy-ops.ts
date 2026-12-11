/**
 * 部署运维命令：init / doctor / backup / restore。
 *
 * 这些函数不依赖 Hono/LLM，便于在干净环境中单独测试。
 */
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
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
import {
  modelSupportsImageInput,
  pickPlanLLM,
  planModelSupportsImages,
  planVisionInputMode,
  resolveLLMModel,
} from "@butler/adapters"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { resolveButlerDbKind } from "@butler/persistence"
import { renderEnvTemplate, type InitPreferences } from "./onboarding/config-groups.js"
import { BUILD_VERSION, detectInstallMethod, effectiveVersion } from "./version-info.js"

const DEFAULT_ENV_RELATIVE = ".env"
const NATIVE_ENV_PATH = join(homedir(), ".config", "butler-v5", "env")
const DEFAULT_MEMORY_PATH = join(homedir(), ".butler", "memory", "memory.json")
const DEFAULT_ATTACHMENTS_DIR = join(".butler", "attachments")
const LEGACY_ILINK_SYNC_PATH = join(homedir(), ".config", "butler-v5", "ilink-sync.json")

export type DoctorStatus = "ok" | "warn" | "fail"

export interface DoctorCheck {
  readonly id: string
  readonly status: DoctorStatus
  readonly detail: string
}

export interface DoctorResult {
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  readonly version?: string
  readonly installMethod?: string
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

function envValue(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim()
}

function truthy(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((raw ?? "").trim().toLowerCase())
}

function versionCheck(): DoctorCheck {
  const installMethod = detectInstallMethod()
  const current = effectiveVersion()
  if (BUILD_VERSION === "0.0.0-dev" || BUILD_VERSION === "0.0.0") {
    return {
      id: "version",
      status: "warn",
      detail: `development build (${current}) via ${installMethod}`,
    }
  }
  if (current !== BUILD_VERSION) {
    return {
      id: "version",
      status: "warn",
      detail: `BUTLER_VERSION=${current} overrides build version ${BUILD_VERSION} (${installMethod})`,
    }
  }
  return { id: "version", status: "ok", detail: `${BUILD_VERSION} via ${installMethod}` }
}

/** 与 packages/ports 的模型名归属规则保持一致：前缀决定 provider。 */
function explicitProviderOf(model: string): "deepseek" | "minimax" | undefined {
  const normalized = model.trim().toLowerCase()
  if (normalized.startsWith("deepseek")) return "deepseek"
  if (normalized.startsWith("minimax") || normalized.startsWith("abab")) return "minimax"
  return undefined
}

function modelRolesCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const roleEnv = {
    plan: "BUTLER_V5_MODEL_PLAN",
    exec: "BUTLER_V5_MODEL_EXEC",
    intake: "BUTLER_V5_MODEL_INTAKE",
  } as const
  const details: string[] = []
  const mismatches: string[] = []
  for (const role of ["plan", "exec", "intake"] as const) {
    const resolved = resolveLLMModel(env, role)
    if (!resolved) {
      details.push(`${role}=未配置`)
      continue
    }
    details.push(`${role}=${resolved.provider}/${resolved.model}`)
    const explicit = envValue(env, roleEnv[role])
    const expectedProvider = explicit === "" ? undefined : explicitProviderOf(explicit)
    if (expectedProvider !== undefined && expectedProvider !== resolved.provider) {
      mismatches.push(
        `${roleEnv[role]}=${explicit} 属于 ${expectedProvider}，但当前解析到 ${resolved.provider}`,
      )
    }
  }
  if (mismatches.length > 0) {
    return { id: "model-roles", status: "fail", detail: mismatches.join("；") }
  }
  if (!resolveLLMModel(env, "plan")) {
    return {
      id: "model-roles",
      status: "warn",
      detail: `未配置可用模型；${details.join(", ")}`,
    }
  }
  return { id: "model-roles", status: "ok", detail: details.join(", ") }
}

function mediaCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const minimaxKey = envValue(env, "MINIMAX_CN_API_KEY") || envValue(env, "MINIMAX_API_KEY")
  const deepseekKey = envValue(env, "DEEPSEEK_API_KEY")
  const explicitProvider = envValue(env, "BUTLER_V5_VISION_PROVIDER").toLowerCase()
  const ocrEnabled = truthy(env["BUTLER_V5_OCR_ENABLED"])
  const visionProvider =
    explicitProvider === "deepseek"
      ? "deepseek"
      : explicitProvider === "minimax"
        ? "minimax"
        : minimaxKey !== ""
          ? "minimax"
          : deepseekKey !== ""
            ? "deepseek"
            : undefined
  const visionKey = visionProvider === "deepseek" ? deepseekKey : minimaxKey
  const visionModel =
    envValue(env, "MINIMAX_VISION_MODEL") ||
    (visionProvider === "deepseek"
      ? envValue(env, "DEEPSEEK_VISION_MODEL") || "deepseek-flash"
      : "MiniMax-M3.1-Flash")
  const imageModel = envValue(env, "MINIMAX_IMAGE_MODEL") || "image-01"
  const imageEndpoint =
    envValue(env, "MINIMAX_IMAGE_ENDPOINT").toLowerCase() === "h3" ? "h3" : "legacy"
  const imageConfigured =
    envValue(env, "MINIMAX_IMAGE_MODEL") !== "" || envValue(env, "MINIMAX_IMAGE_ENDPOINT") !== ""
  const mediaConfigured =
    ocrEnabled ||
    explicitProvider !== "" ||
    envValue(env, "MINIMAX_VISION_MODEL") !== "" ||
    imageConfigured
  const plan = resolveLLMModel(env, "plan")
  const planVision = planModelSupportsImages(env)
  const planVisionDetail = `plan-vision=${planVision ? "on" : "off"} (${planVisionInputMode(env)})`

  if (explicitProvider === "minimax" && minimaxKey === "") {
    return {
      id: "media",
      status: "fail",
      detail: "BUTLER_V5_VISION_PROVIDER=minimax 但未配置 MINIMAX_CN_API_KEY 或 MINIMAX_API_KEY",
    }
  }
  if (explicitProvider === "deepseek" && deepseekKey === "") {
    return {
      id: "media",
      status: "fail",
      detail: "BUTLER_V5_VISION_PROVIDER=deepseek 但未配置 DEEPSEEK_API_KEY",
    }
  }
  if (ocrEnabled && visionKey === "") {
    return {
      id: "media",
      status: "fail",
      detail: "BUTLER_V5_OCR_ENABLED 已开启，但没有可用于图片理解的 key",
    }
  }
  if (imageConfigured && minimaxKey === "") {
    return {
      id: "media",
      status: "fail",
      detail: "图片生成需要 MINIMAX_CN_API_KEY 或 MINIMAX_API_KEY",
    }
  }
  const maxBytes = envValue(env, "BUTLER_V5_IMAGE_MAX_INPUT_BYTES")
  if (maxBytes !== "" && (!/^\d+$/.test(maxBytes) || Number(maxBytes) <= 0)) {
    return {
      id: "media",
      status: "fail",
      detail: "BUTLER_V5_IMAGE_MAX_INPUT_BYTES 必须是正整数",
    }
  }
  // 视觉工具必须用真正支持图片输入的模型；不能因为 plan 是 DeepSeek 就复用 v4-pro。
  if (
    visionProvider !== undefined &&
    visionKey !== "" &&
    !modelSupportsImageInput(visionProvider, visionModel)
  ) {
    const hint =
      visionProvider === "deepseek"
        ? "DEEPSEEK_VISION_MODEL=deepseek-flash"
        : "MINIMAX_VISION_MODEL=MiniMax-M3.1-Flash"
    return {
      id: "media",
      status: "fail",
      detail: `视觉模型 ${visionProvider}/${visionModel} 不支持图片输入；请设置 ${hint} 或调整 BUTLER_V5_VISION_PROVIDER`,
    }
  }
  if (!mediaConfigured && visionProvider === undefined) {
    if (plan !== undefined && !planVision) {
      return {
        id: "media",
        status: "warn",
        detail: `图片输入不可用：主模型 ${plan.provider}/${plan.model} 不支持视觉，且未配置视觉 provider；${planVisionDetail}`,
      }
    }
    return { id: "media", status: "ok", detail: `未启用（可选）；${planVisionDetail}` }
  }
  const vision = visionProvider === undefined ? "未配置" : `${visionProvider}/${visionModel}`
  const image = minimaxKey === "" ? "未配置" : `${imageModel} (${imageEndpoint})`
  return {
    id: "media",
    status: "ok",
    detail: `vision=${vision}; image=${image}; ${planVisionDetail}`,
  }
}

function wechatCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  if (!truthy(env["BUTLER_V5_ILINK_ENABLED"])) {
    return { id: "wechat", status: "ok", detail: "未启用（可选）" }
  }
  const token = envValue(env, "WECHAT_TOKEN")
  const policy = (envValue(env, "WECHAT_DM_POLICY") || "allowlist").toLowerCase()
  const allowedUsers = envValue(env, "WECHAT_ALLOWED_USERS")
  const owner = envValue(env, "BUTLER_OWNER_WECHAT_ID")
  const problems: string[] = []
  if (token === "") problems.push("WECHAT_TOKEN 为空（运行 wfxm wechat-login）")
  else if (token === "butler-dev-token") problems.push("WECHAT_TOKEN 仍是开发默认值")
  if (policy === "allowlist" && allowedUsers === "" && owner === "") {
    problems.push("allowlist 策略需要 WECHAT_ALLOWED_USERS 或 BUTLER_OWNER_WECHAT_ID")
  }
  if (problems.length > 0) {
    return { id: "wechat", status: "fail", detail: problems.join("；") }
  }
  if (policy === "open") {
    return {
      id: "wechat",
      status: "warn",
      detail: "iLink 已启用，但 DM 策略为 open；建议改回 allowlist",
    }
  }
  return { id: "wechat", status: "ok", detail: `iLink 已启用（DM 策略 ${policy}）` }
}

function pathsCheck(env: NodeJS.ProcessEnv, cwd: string): DoctorCheck {
  const targets: readonly [string, string][] = [
    ["memory", resolveMemoryPath(env, cwd)],
    ["attachments", resolveAttachmentsDir(env, cwd)],
    ["ilink", resolveIlinkSyncPath(env, cwd)],
  ]
  const problems: string[] = []
  const details: string[] = []
  for (const [name, path] of targets) {
    const base = existsSync(path) ? path : nearestExistingPath(dirname(path))
    if (isWritable(base)) details.push(`${name}=${path}`)
    else problems.push(`${name}: ${path} 不可写`)
  }
  return problems.length > 0
    ? { id: "paths", status: "fail", detail: problems.join("；") }
    : { id: "paths", status: "ok", detail: details.join(", ") }
}

function inboundSecretCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const secret = envValue(env, "BUTLER_V5_INBOUND_SHARED_SECRET")
  if (secret === "") {
    return {
      id: "inbound-secret",
      status: "warn",
      detail: "未设置 BUTLER_V5_INBOUND_SHARED_SECRET，将使用 demo 默认值；生产请显式设置",
    }
  }
  if (secret === "test-inbound-secret-9c2f") {
    return {
      id: "inbound-secret",
      status: "warn",
      detail: "BUTLER_V5_INBOUND_SHARED_SECRET 仍是 demo 默认值；生产请更换",
    }
  }
  return { id: "inbound-secret", status: "ok", detail: "已配置" }
}

export interface DoctorOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly envFile?: string
  readonly apiUrl?: string
  readonly checkModelApi?: boolean
  /** 安装器使用：缺少 LLM key 或模型角色时直接失败，而不是仅告警。 */
  readonly requireLLM?: boolean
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
  checks.push(versionCheck())

  const envFile = options.envFile ?? resolveEnvFilePath(env, cwd)
  if (!existsSync(envFile)) {
    checks.push({
      id: "env-file",
      status: "warn",
      detail: `${envFile} not found (run: wfxm init)`,
    })
  } else {
    let mode = 0o600
    try {
      mode = statSync(envFile).mode & 0o777
    } catch {
      // 读取权限失败时只报告路径，不阻断。
    }
    const tooOpen = (mode & 0o077) !== 0
    checks.push({
      id: "env-file",
      status: tooOpen ? "warn" : "ok",
      detail: tooOpen ? `${envFile} (permissions ${mode.toString(8)}; expected 600)` : envFile,
    })
  }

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

  // 图片能力可以单独配置 MiniMax key；llm 检查只统计模型角色实际使用的
  // provider，避免把仅用于图片的 key 误报成 LLM key。
  const keyProviders: ReadonlyArray<readonly [string, string]> = [
    ["DEEPSEEK_API_KEY", "deepseek"],
    ["ANTHROPIC_API_KEY", "anthropic"],
    ["MINIMAX_CN_API_KEY", "minimax"],
    ["MINIMAX_API_KEY", "minimax"],
    ["DASHSCOPE_API_KEY", "dashscope"],
  ]
  const configured = keyProviders.filter(([name]) => (env[name] ?? "").trim() !== "")
  const roleProviders = new Set<string>()
  for (const role of ["plan", "exec", "intake"] as const) {
    const provider = resolveLLMModel(env, role)?.provider
    if (provider !== undefined) roleProviders.add(provider)
  }
  const roleKeys = configured
    .filter(([, provider]) => roleProviders.size === 0 || roleProviders.has(provider))
    .map(([name]) => name)
  const mediaOnlyKeys = configured
    .filter(([, provider]) => roleProviders.size > 0 && !roleProviders.has(provider))
    .map(([name]) => name)
  if (roleKeys.length > 0) {
    checks.push({
      id: "llm",
      status: "ok",
      detail:
        mediaOnlyKeys.length > 0
          ? `LLM key configured: ${roleKeys.join(", ")}；仅图片能力: ${mediaOnlyKeys.join(", ")}`
          : `LLM key configured: ${roleKeys.join(", ")}`,
    })
  } else if (configured.length > 0) {
    checks.push({
      id: "llm",
      status: "warn",
      detail: `configured keys are not used by model roles: ${configured.map(([name]) => name).join(", ")}`,
    })
  } else {
    checks.push({
      id: "llm",
      status: "warn",
      detail: "no LLM API key found; server can start but model calls will fail",
    })
  }
  checks.push(modelRolesCheck(env))
  checks.push(mediaCheck(env))
  checks.push(wechatCheck(env))
  checks.push(pathsCheck(env, cwd))
  checks.push(inboundSecretCheck(env))

  const portValue = (env["PORT"] ?? "").trim()
  const wsPortValue = (env["WS_PORT"] ?? "").trim()
  const samePort = portValue !== "" && portValue === wsPortValue
  checks.push({
    id: "port",
    status: validPort(env["PORT"]) && validPort(env["WS_PORT"]) && !samePort ? "ok" : "fail",
    detail: samePort
      ? "PORT 与 WS_PORT 不能相同"
      : validPort(env["PORT"]) && validPort(env["WS_PORT"])
        ? `PORT=${env["PORT"] ?? "3000"}, WS_PORT=${env["WS_PORT"] ?? "3001"}`
        : "PORT / WS_PORT must be integers between 1 and 65535",
  })

  if (options.checkModelApi === true) {
    const probe = options.modelProbe ?? (() => checkModelApi(env))
    checks.push(await probe())
  }

  const apiCheck = await checkApi(options.apiUrl)
  if (apiCheck) checks.push(apiCheck)

  const finalChecks =
    options.requireLLM === true
      ? checks.map((check) =>
          (check.id === "llm" || check.id === "model-roles") && check.status === "warn"
            ? {
                ...check,
                status: "fail" as const,
                detail: `${check.detail}（安装要求至少配置一个可用模型）`,
              }
            : check,
        )
      : checks

  return {
    ok: finalChecks.every((check) => check.status !== "fail"),
    checks: finalChecks,
    version: effectiveVersion(),
    installMethod: detectInstallMethod(),
  }
}

export interface InitOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly envPath?: string
  readonly force?: boolean
  readonly preferences?: InitPreferences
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

  const merged = { ...env }
  const dataDir = resolveDataDir(merged)
  const port = (merged["PORT"] ?? "").trim() || "3000"
  const wsPort = (merged["WS_PORT"] ?? "").trim() || "3001"
  const inboundSecret =
    (merged["BUTLER_V5_INBOUND_SHARED_SECRET"] ?? "").trim() ||
    randomBytes(24).toString("base64url")
  const template = renderEnvTemplate({
    dataDir,
    port,
    wsPort,
    inboundSecret,
    ...(options.preferences === undefined ? {} : { preferences: options.preferences }),
  })
  writeFileSync(envPath, template, { mode: 0o600 })
  chmodSync(envPath, 0o600)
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

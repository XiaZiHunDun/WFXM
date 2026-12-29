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
import { listWorkspaceFilesForGlob } from "@butler/api/project/knowledge-glob.js"
import {
  listManifestProjectIds,
  listProjectKnowledgeInboundTargets,
  memoryDoctorWorstSeverity,
  parseProjectKnowledgeSourcesJson,
  projectKnowledgeAlignmentWarnings,
  projectKnowledgeManifestGlobWarnings,
  summarizeMemoryDoctor,
  type ProjectKnowledgeSourcesManifest,
} from "@butler/domain"
import {
  collectMemoryDoctorStats,
  isSqliteNativeAvailable,
  migratePgliteToSqlite,
  openButlerDatabase,
  resolveButlerDbKind,
  resolveButlerSessionStoreKind,
  resolveSqlitePath,
  type MigratePgliteToSqliteResult,
} from "@butler/persistence"
import { parseModelRuntime } from "@butler/ports/core/model-runtime.js"
import {
  CREDENTIALS_FILE_NAME,
  LOCAL_CONFIG_FILE_NAME,
  loadConfig,
  migrateLegacyEnv,
  projectConfig,
  renderConfigYaml,
  renderCredentialsYaml,
  resolveConfigLocation,
  type Credentials,
  type WfxmConfig,
} from "./config/index.js"
import {
  applyPersonalInitRuntimeDefaults,
  buildInitConfig,
  type InitSelection,
} from "./onboarding/prompt.js"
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
  const roleProviderEnv = {
    plan: "BUTLER_V5_MODEL_PLAN_PROVIDER",
    exec: "BUTLER_V5_MODEL_EXEC_PROVIDER",
    intake: "BUTLER_V5_MODEL_INTAKE_PROVIDER",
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
    const providerOverride = envValue(env, roleProviderEnv[role])
    // 显式 provider 优先于模型名前缀（如 MiniMax 上的 deepseek-flash）。
    const expectedProvider =
      providerOverride !== ""
        ? providerOverride
        : explicit === ""
          ? undefined
          : explicitProviderOf(explicit)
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
  const runtime = parseModelRuntime(env)
  const plan = resolveLLMModel(env, "plan")
  const planVision = planModelSupportsImages(env)
  const planVisionDetail = `plan-vision=${planVision ? "on" : "off"} (${planVisionInputMode(env)})`
  const maxBytes = envValue(env, "BUTLER_V5_IMAGE_MAX_INPUT_BYTES")
  if (maxBytes !== "" && (!/^\d+$/.test(maxBytes) || Number(maxBytes) <= 0)) {
    return {
      id: "media",
      status: "fail",
      detail: "BUTLER_V5_IMAGE_MAX_INPUT_BYTES 必须是正整数",
    }
  }

  // 新配置：vision / image 显式指定 provider + model。
  if (runtime !== undefined && (runtime.vision !== undefined || runtime.image !== undefined)) {
    const problems: string[] = []
    const details: string[] = []
    if (runtime.vision !== undefined) {
      const spec = runtime.providers[runtime.vision.provider]
      details.push(`vision=${runtime.vision.provider}/${runtime.vision.model}`)
      if (spec === undefined || spec.apiKey === "") {
        problems.push(`视觉 provider「${runtime.vision.provider}」缺少 apiKey`)
      } else if (!modelSupportsImageInput(runtime.vision.provider, runtime.vision.model, env)) {
        problems.push(
          `视觉模型 ${runtime.vision.provider}/${runtime.vision.model} 未声明图片输入能力（在 providers.models[].input 加 image）`,
        )
      }
    }
    if (runtime.image !== undefined) {
      const spec = runtime.providers[runtime.image.provider]
      details.push(`image=${runtime.image.provider}/${runtime.image.model}`)
      if (spec === undefined || spec.apiKey === "") {
        problems.push(`图片生成 provider「${runtime.image.provider}」缺少 apiKey`)
      }
    }
    if (problems.length > 0) {
      return { id: "media", status: "fail", detail: problems.join("；") }
    }
    return { id: "media", status: "ok", detail: `${details.join("; ")}; ${planVisionDetail}` }
  }

  // 旧 env 行为（未使用新配置时）。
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
  // 视觉工具必须用真正支持图片输入的模型；不能因为 plan 是 DeepSeek 就复用 v4-pro。
  if (
    visionProvider !== undefined &&
    visionKey !== "" &&
    !modelSupportsImageInput(visionProvider, visionModel, env)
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

function mailCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const disabled = (
    envValue(env, "BUTLER_V5_MAIL_ENABLED") || envValue(env, "DSH_WFXM_MAIL_ENABLED")
  ).toLowerCase()
  if (["0", "false", "no", "off"].includes(disabled)) {
    return { id: "mail", status: "ok", detail: "已关闭（BUTLER_V5_MAIL_ENABLED）" }
  }
  const read = (key: string): string =>
    envValue(env, `BUTLER_V5_MAIL_${key}`) || envValue(env, `DSH_WFXM_MAIL_${key}`)
  const host = read("HOST")
  const user = read("USER")
  const password = read("PASSWORD")
  if (host === "" && user === "" && password === "") {
    return {
      id: "mail",
      status: "warn",
      detail: "未配置邮箱（可选；终端运行 wfxm mail setup 配置）",
    }
  }
  if (host === "" || user === "" || password === "") {
    const missing = [
      host === "" ? "host" : "",
      user === "" ? "user" : "",
      password === "" ? "授权码" : "",
    ].filter((item) => item !== "")
    return {
      id: "mail",
      status: "warn",
      detail: `邮箱配置不完整（缺少 ${missing.join("/")}）；运行 wfxm mail setup 重新配置`,
    }
  }
  const smtpHost = read("SMTP_HOST")
  const smtpPort = read("SMTP_PORT")
  const smtpSecure = read("SMTP_SECURE")
  const smtpDetail =
    smtpHost === "" && smtpPort === "" && smtpSecure === ""
      ? "自动派生"
      : `${smtpHost === "" ? "自动派生" : smtpHost}${smtpPort === "" ? "" : `:${smtpPort}`}${
          smtpSecure === "" ? "" : `（${smtpSecure === "0" ? "STARTTLS" : "SSL/TLS"}）`
        }`
  return { id: "mail", status: "ok", detail: `${user} @ ${host}；SMTP ${smtpDetail}` }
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
  /** 显式 config.yaml 路径。 */
  readonly configPath?: string
  readonly apiUrl?: string
  readonly checkModelApi?: boolean
  /** 安装器使用：缺少 LLM key 或模型角色时直接失败，而不是仅告警。 */
  readonly requireLLM?: boolean
  readonly modelProbe?: () => Promise<DoctorCheck>
}

function configCheck(loaded: ReturnType<typeof loadConfig>): DoctorCheck {
  const errors = loaded.issues.filter((issue) => issue.level === "error")
  const warnings = loaded.issues.filter((issue) => issue.level === "warning")
  if (errors.length > 0) {
    return {
      id: "config",
      status: "fail",
      detail: errors
        .map((issue) => `${issue.path === "" ? "config" : issue.path}: ${issue.message}`)
        .join("；"),
    }
  }
  if (!loaded.found) {
    return {
      id: "config",
      status: "warn",
      detail: `未找到配置文件（查找位置 ${loaded.location.primaryConfig}）；运行 wfxm init 生成`,
    }
  }
  const files = loaded.configFiles.join(", ")
  if (warnings.length > 0) {
    return {
      id: "config",
      status: "warn",
      detail: `${files}；${warnings.map((issue) => issue.message).join("；")}`,
    }
  }
  return { id: "config", status: "ok", detail: files }
}

function credentialsCheck(loaded: ReturnType<typeof loadConfig>): DoctorCheck {
  if (loaded.credentialsFiles.length === 0) {
    return {
      id: "credentials",
      status: "warn",
      detail: `未找到 ${CREDENTIALS_FILE_NAME}；密钥可写在环境变量或 config.yaml（不推荐）`,
    }
  }
  const problems: string[] = []
  for (const file of loaded.credentialsFiles) {
    let mode = 0o600
    try {
      mode = statSync(file).mode & 0o777
    } catch {
      // 读取失败只报告路径。
    }
    if ((mode & 0o077) !== 0) problems.push(`${file} 权限 ${mode.toString(8)}（应为 600）`)
  }
  return problems.length > 0
    ? { id: "credentials", status: "warn", detail: problems.join("；") }
    : { id: "credentials", status: "ok", detail: loaded.credentialsFiles.join(", ") }
}

function safeProjectRootIds(env: NodeJS.ProcessEnv): string[] | { readonly error: string } {
  const raw = (env["BUTLER_V5_PROJECT_ROOTS"] ?? "").trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "must be a JSON object of projectId -> root path" }
    }
    return Object.keys(parsed as Record<string, unknown>)
  } catch {
    return { error: "invalid JSON" }
  }
}

function projectKnowledgeSourcesPath(env: NodeJS.ProcessEnv): string {
  const raw = (env["BUTLER_V5_PROJECT_KNOWLEDGE_SOURCES_PATH"] ?? "").trim()
  return raw || "config/project-knowledge-sources.json"
}

type ManifestDoctorLoad =
  | { readonly kind: "none" }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "loaded"; readonly manifest: ProjectKnowledgeSourcesManifest }

function loadManifestForDoctor(env: NodeJS.ProcessEnv, cwd: string): ManifestDoctorLoad {
  const rel = projectKnowledgeSourcesPath(env)
  const abs = isAbsolute(rel) ? rel : resolve(cwd, rel)
  if (!existsSync(abs)) return { kind: "none" }
  try {
    const parsed = parseProjectKnowledgeSourcesJson(readFileSync(abs, "utf8"))
    if (!parsed.ok) return { kind: "error", reason: parsed.reason }
    return { kind: "loaded", manifest: parsed.manifest }
  } catch (err) {
    return { kind: "error", reason: err instanceof Error ? err.message : String(err) }
  }
}

function safeProjectRootsMap(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Readonly<Record<string, string>> | { readonly error: string } {
  const raw = (env["BUTLER_V5_PROJECT_ROOTS"] ?? "").trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "must be a JSON object of projectId -> root path" }
    }
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string" || !value.trim()) {
        return { error: `BUTLER_V5_PROJECT_ROOTS.${key} must be a non-empty path string` }
      }
      const path = value.trim()
      out[key] = isAbsolute(path) ? path : resolve(cwd, path)
    }
    return out
  } catch {
    return { error: "invalid JSON" }
  }
}

function expandHomePath(path: string): string {
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

function projectKnowledgeConfigCheck(env: NodeJS.ProcessEnv, cwd: string): DoctorCheck {
  const roots = safeProjectRootIds(env)
  if ("error" in roots) {
    return {
      id: "project-knowledge",
      status: "warn",
      detail: `BUTLER_V5_PROJECT_ROOTS: ${roots.error}`,
    }
  }
  const rootIds = roots
  const manifestLoad = loadManifestForDoctor(env, cwd)
  if (manifestLoad.kind === "error") {
    return {
      id: "project-knowledge",
      status: "warn",
      detail: `project-knowledge-sources: ${manifestLoad.reason}`,
    }
  }
  const manifestIds =
    manifestLoad.kind === "loaded" ? listManifestProjectIds(manifestLoad.manifest) : []
  const warnings = [
    ...projectKnowledgeAlignmentWarnings({
      manifestProjectIds: manifestIds,
      inboundTargets: listProjectKnowledgeInboundTargets(env),
      projectRootIds: rootIds,
    }),
  ]
  if (manifestLoad.kind === "loaded" && rootIds.length > 0) {
    const rootMap = safeProjectRootsMap(env, cwd)
    if (!("error" in rootMap)) {
      const ws = (env["BUTLER_V5_WORKSPACE_ROOT"] ?? "").trim()
      const workspaceRoot = ws ? expandHomePath(isAbsolute(ws) ? ws : resolve(cwd, ws)) : cwd
      warnings.push(
        ...projectKnowledgeManifestGlobWarnings({
          manifest: manifestLoad.manifest,
          listFilesForProject: (projectId, glob) => {
            const root = rootMap[projectId] ?? workspaceRoot
            return listWorkspaceFilesForGlob(root, glob, 80)
          },
        }),
      )
    }
  }
  if (warnings.length === 0) {
    const parts: string[] = []
    if (rootIds.length > 0) parts.push(`roots=${rootIds.join(",")}`)
    if (manifestIds.length > 0) parts.push(`manifest=${manifestIds.join(",")}`)
    return {
      id: "project-knowledge",
      status: "ok",
      detail:
        parts.length > 0
          ? parts.join("; ")
          : "no BUTLER_V5_PROJECT_ROOTS or manifest (inbound map not cross-checked)",
    }
  }
  return {
    id: "project-knowledge",
    status: "warn",
    detail: warnings.join("; "),
  }
}

function sqliteMigrationHintCheck(env: NodeJS.ProcessEnv): DoctorCheck | undefined {
  if (resolveButlerDbKind(env) !== "pglite") return undefined
  if (resolveButlerSessionStoreKind(env) !== "sqlite") return undefined
  return {
    id: "sqlite-migration",
    status: "warn",
    detail:
      "混合模式（pglite + 会话 SQLite）：建议 wfxm migrate-pglite-to-sqlite --write-config 合并为单文件库",
  }
}

function sqliteSessionStoreCheck(env: NodeJS.ProcessEnv): DoctorCheck | undefined {
  if (resolveButlerSessionStoreKind(env) !== "sqlite") return undefined
  const notes: string[] = []
  let status: DoctorCheck["status"] = "ok"
  if (!isSqliteNativeAvailable()) {
    status = "warn"
    notes.push("better-sqlite3 不可用（请 pnpm rebuild better-sqlite3）")
  }
  const sqlitePath = resolveSqlitePath(env)
  if (sqlitePath === ":memory:") {
    notes.push("BUTLER_V5_SQLITE_PATH=:memory:")
  } else {
    const parent = dirname(sqlitePath)
    const parentExists = existsSync(parent)
    const writable = parentExists ? isWritable(parent) : isWritable(nearestExistingPath(parent))
    if (!writable) {
      status = "fail"
      notes.push(`SQLite 目录不可写: ${parent}`)
    } else {
      notes.push(`session sqlite ${sqlitePath}`)
    }
  }
  return { id: "butler-session-sqlite", status, detail: notes.join("; ") }
}

export function resolveMemoryOwnerSubject(env: NodeJS.ProcessEnv, fallback = "owner"): string {
  const explicit = (env["BUTLER_V5_OWNER_ID"] ?? "").trim()
  if (explicit.length > 0) return explicit
  const ownerWechatId = (env["BUTLER_OWNER_WECHAT_ID"] ?? "")
    .trim()
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  return ownerWechatId ?? fallback
}

async function memoryHealthCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const opened = await openButlerDatabase(env)
  if (!opened.ok) {
    return {
      id: "memory",
      status: "warn",
      detail: `memory metrics skipped: ${opened.reason}`,
    }
  }
  try {
    const subject = resolveMemoryOwnerSubject(env)
    const stats = await collectMemoryDoctorStats(opened.value.db, subject)
    return {
      id: "memory",
      status: memoryDoctorWorstSeverity(stats),
      detail: summarizeMemoryDoctor(stats),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { id: "memory", status: "warn", detail: `memory metrics failed: ${msg}` }
  } finally {
    await opened.value.close()
  }
}

function providersCheck(loaded: ReturnType<typeof loadConfig>): DoctorCheck {
  const entries = Object.entries(loaded.config.providers)
  if (entries.length === 0) {
    return { id: "providers", status: "warn", detail: "未声明任何 provider" }
  }
  const details: string[] = []
  const missing: string[] = []
  for (const [id, spec] of entries) {
    const hasKey = (spec.apiKey ?? "").trim() !== ""
    details.push(`${id}${hasKey ? "" : "（缺 key）"}`)
    if (!hasKey) missing.push(id)
  }
  return missing.length > 0
    ? {
        id: "providers",
        status: "warn",
        detail: `${details.join(", ")}；缺少 key 的 provider 不会被使用`,
      }
    : { id: "providers", status: "ok", detail: details.join(", ") }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const cwd = options.cwd ?? process.cwd()
  const baseEnv = options.env ?? process.env
  const loaded = loadConfig({
    env: baseEnv,
    cwd,
    ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
  })
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  // 新配置是唯一用户入口：这里把 YAML 投影进 env（只填空值），
  // 后续检查与运行时使用完全一致的视图。
  if (loaded.found) {
    applyEnvFile(env, projectConfig(loaded.config, { env }).values)
  }
  const checks: DoctorCheck[] = []

  const major = Number(process.versions.node.split(".")[0] ?? 0)
  const supported = major === 22
  checks.push({
    id: "node",
    status: supported ? "ok" : "fail",
    detail: `Node.js ${process.versions.node}${supported ? "" : " (RC1 requires 22.x)"}`,
  })
  checks.push(versionCheck())
  checks.push(configCheck(loaded))
  if (loaded.found) {
    checks.push(credentialsCheck(loaded))
    checks.push(providersCheck(loaded))
  } else {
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
  }

  const kind = resolveButlerDbKind(env)
  if (kind === "postgres") {
    const url = (env["DATABASE_URL"] ?? "").trim()
    checks.push({
      id: "database",
      status: url ? "ok" : "fail",
      detail: url ? "BUTLER_V5_DB=postgres, DATABASE_URL is set" : "postgres requires DATABASE_URL",
    })
  } else if (kind === "sqlite") {
    const sqlitePath = resolveSqlitePath(env)
    if (sqlitePath === ":memory:") {
      checks.push({
        id: "database",
        status: "warn",
        detail: "SQLite memory mode: data is lost on restart",
      })
    } else {
      const parent = dirname(sqlitePath)
      const writable = isWritable(existsSync(parent) ? parent : nearestExistingPath(parent))
      checks.push({
        id: "database",
        status: writable ? "ok" : "fail",
        detail: writable
          ? `SQLite file ${sqlitePath}`
          : `SQLite parent dir not writable: ${parent}`,
      })
    }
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

  checks.push(await memoryHealthCheck(env))
  const migrationHint = sqliteMigrationHintCheck(env)
  if (migrationHint !== undefined) checks.push(migrationHint)
  const sessionSqlite = sqliteSessionStoreCheck(env)
  if (sessionSqlite !== undefined) checks.push(sessionSqlite)
  checks.push(projectKnowledgeConfigCheck(env, cwd))

  // 图片能力可以单独配置 MiniMax key；llm 检查只统计模型角色实际使用的
  // provider，避免把仅用于图片的 key 误报成 LLM key。
  const runtime = parseModelRuntime(env)
  const runtimeRoles = runtime === undefined ? [] : Object.entries(runtime.roles)
  if (runtime !== undefined && runtimeRoles.length > 0) {
    const missing = runtimeRoles
      .filter(([, ref]) => (runtime.providers[ref.provider]?.apiKey ?? "").trim() === "")
      .map(([role, ref]) => `${role}=${ref.provider}/${ref.model}`)
    checks.push(
      missing.length > 0
        ? {
            id: "llm",
            status: "fail",
            detail: `以下角色缺少 provider key：${missing.join("；")}`,
          }
        : {
            id: "llm",
            status: "ok",
            detail: runtimeRoles
              .map(([role, ref]) => `${role}=${ref.provider}/${ref.model}`)
              .join(", "),
          },
    )
  } else {
    const keyProviders: ReadonlyArray<readonly [string, string]> = [
      ["DEEPSEEK_API_KEY", "deepseek"],
      ["ANTHROPIC_API_KEY", "anthropic"],
      ["MINIMAX_CN_API_KEY", "minimax"],
      ["MINIMAX_API_KEY", "minimax"],
      ["DASHSCOPE_API_KEY", "dashscope"],
      ["OPENAI_API_KEY", "openai"],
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
  }
  checks.push(modelRolesCheck(env))
  checks.push(mediaCheck(env))
  checks.push(wechatCheck(env))
  checks.push(mailCheck(env))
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
  /** 目标 config.yaml；缺省为用户级 ~/.config/wfxm/config.yaml。 */
  readonly configPath?: string
  readonly credentialsPath?: string
  /** 是否写到当前目录（./wfxm.yaml）。 */
  readonly local?: boolean
  readonly force?: boolean
  /** 交互向导的答案；缺省从 env 迁移。 */
  readonly selection?: InitSelection
}

export interface InitResult {
  readonly configPath: string
  readonly credentialsPath: string
  /** 兼容旧调用方：等价于 configPath。 */
  readonly envPath: string
  readonly created: boolean
  readonly dataDir: string
}

/** 数据目录旁的固定路径，避免服务与 doctor 因工作目录不同而读写不同位置。 */
function withDerivedPaths(config: WfxmConfig, dataDir: string): WfxmConfig {
  if (dataDir === ":memory:") return config
  const base = dirname(dataDir)
  return {
    ...config,
    paths: {
      memory: config.paths.memory ?? join(base, "memory", "memory.json"),
      attachments: config.paths.attachments ?? join(base, "attachments"),
      ilinkSync: config.paths.ilinkSync ?? join(base, "ilink", "ilink-sync.json"),
    },
  }
}

function writeSecretFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** 从已合并的配置里回收凭据（用于 setup/migrate 重写 credentials.yaml）。 */
export function credentialsFromConfig(config: WfxmConfig): Credentials {
  const providers: Record<string, { apiKey: string }> = {}
  for (const [id, spec] of Object.entries(config.providers)) {
    if ((spec.apiKey ?? "").trim() !== "") providers[id] = { apiKey: spec.apiKey as string }
  }
  return {
    providers,
    ...(config.wechat.token === undefined || config.wechat.token === ""
      ? {}
      : { wechat: { token: config.wechat.token } }),
    ...(config.server.inboundSecret === undefined || config.server.inboundSecret === ""
      ? {}
      : { server: { inboundSecret: config.server.inboundSecret } }),
    ...(config.mail?.password === undefined || config.mail.password === ""
      ? {}
      : { mail: { password: config.mail.password } }),
  }
}

/** 写回 config.yaml + credentials.yaml（供 setup / migrate / config set 使用）。 */
export function saveConfig(options: {
  readonly config: WfxmConfig
  readonly credentials: Credentials
  readonly configPath: string
  readonly credentialsPath: string
}): { readonly configPath: string; readonly credentialsPath: string } {
  writeSecretFile(options.configPath, renderConfigYaml(options.config))
  writeSecretFile(options.credentialsPath, renderCredentialsYaml(options.credentials))
  return { configPath: options.configPath, credentialsPath: options.credentialsPath }
}

export interface AppliedConfig {
  readonly loaded: ReturnType<typeof loadConfig>
  /** 是否读到了配置文件（决定是否投影）。 */
  readonly applied: boolean
  readonly issues: readonly {
    readonly level: "error" | "warning"
    readonly path: string
    readonly message: string
  }[]
}

/**
 * CLI 通用入口：加载 config.yaml 并投影到 process.env（只填空值）。
 * 没有配置文件时保持旧 env 行为，返回 applied=false。
 */
export function loadAndApplyConfig(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly configPath?: string
  /** true = 用配置值覆盖现有 env（配置刚被改写时使用）。 */
  readonly override?: boolean
}): AppliedConfig {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const loaded = loadConfig({
    env,
    cwd,
    ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
  })
  if (loaded.found) {
    const projected = projectConfig(loaded.config, { env }).values
    if (options.override === true) Object.assign(env, projected)
    else applyEnvFile(env, projected)
  }
  return { loaded, applied: loaded.found, issues: loaded.issues }
}

/**
 * 生成 config.yaml + credentials.yaml。
 *
 * - 有 `selection`（交互向导）→ 按答案生成；
 * - 没有 → 从当前 env 迁移（等价 `wfxm migrate`，便于 CI / 升级）。
 */
export function runInit(options: InitOptions = {}): InitResult {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const explicit =
    options.configPath ?? (options.local === true ? join(cwd, LOCAL_CONFIG_FILE_NAME) : undefined)
  const location = resolveConfigLocation(env, cwd, explicit)
  const configPath = location.primaryConfig
  const credentialsPath = options.credentialsPath
    ? resolve(cwd, expandHome(options.credentialsPath))
    : location.primaryCredentials
  const dataDir = resolveDataDir(env)

  if (existsSync(configPath) && options.force !== true) {
    return { configPath, credentialsPath, envPath: configPath, created: false, dataDir }
  }

  const port = Number((env["PORT"] ?? "").trim() || 3000)
  const wsPort = Number((env["WS_PORT"] ?? "").trim() || 3001)
  const inboundSecret =
    (env["BUTLER_V5_INBOUND_SHARED_SECRET"] ?? "").trim() || randomBytes(24).toString("base64url")

  let config: WfxmConfig
  let credentials: Credentials
  if (options.selection !== undefined) {
    const built = buildInitConfig(options.selection, {
      dataDir,
      port: Number.isFinite(port) ? port : 3000,
      wsPort: Number.isFinite(wsPort) ? wsPort : 3001,
      inboundSecret,
    })
    config = built.config
    credentials = built.credentials
  } else {
    const migrated = migrateLegacyEnv(env)
    config = migrated.config
    credentials = {
      ...migrated.credentials,
      server: {
        inboundSecret: migrated.credentials.server?.inboundSecret ?? inboundSecret,
      },
    }
  }

  config = applyPersonalInitRuntimeDefaults(config, env)
  config = withDerivedPaths(config, dataDir)
  writeSecretFile(configPath, renderConfigYaml(config))
  writeSecretFile(credentialsPath, renderCredentialsYaml(credentials))
  if (dataDir !== ":memory:") mkdirSync(dataDir, { recursive: true, mode: 0o700 })

  return { configPath, credentialsPath, envPath: configPath, created: true, dataDir }
}

/** `wfxm init` 成功后向 stdout 输出的 Phase S 迁移提示（默认仍为 PGlite 时）。 */
export function postInitStorageMigrationHintLines(env: NodeJS.ProcessEnv): readonly string[] {
  if (resolveButlerDbKind(env) !== "pglite") return []
  return [
    "",
    "提示（Phase S，可选）：单文件 SQLite 为 personal 嵌入式终局存储。",
    "  停服后试跑：wfxm migrate-pglite-to-sqlite --dry-run",
    "  确认后：  wfxm migrate-pglite-to-sqlite --write-config",
    "  详见 docs/ENV.md 与 wfxm doctor",
  ]
}

export function printPostInitStorageMigrationHint(env: NodeJS.ProcessEnv): void {
  for (const line of postInitStorageMigrationHintLines(env)) {
    console.log(line)
  }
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

export type MigratePgliteToSqliteOptions = {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly configPath?: string
  readonly pgliteDataDir?: string
  readonly sqlitePath?: string
  readonly sessionSqlitePath?: string
  readonly mergeSessionSidecar?: boolean
  readonly force?: boolean
  readonly dryRun?: boolean
  readonly writeConfig?: boolean
  readonly apiUrl?: string
}

export type MigratePgliteToSqliteRunResult = MigratePgliteToSqliteResult & {
  readonly configPath?: string
}

function shortenHomePath(absPath: string, home: string): string {
  if (home && absPath.startsWith(home)) return `~${absPath.slice(home.length)}`
  return absPath
}

/** 迁移完成后将 config.yaml 切到 `database: sqlite` 并回写侧车与会话 store 设置。 */
export function wfxmConfigForSqliteDatabase(
  config: WfxmConfig,
  sqliteAbsPath: string,
  home: string = homedir(),
): WfxmConfig {
  const sqlitePath = shortenHomePath(sqliteAbsPath, home)
  const runtimeEnv = { ...config.runtime.env }
  return {
    ...config,
    server: {
      ...config.server,
      database: "sqlite",
      sqlitePath,
    },
    runtime: {
      env: {
        ...runtimeEnv,
        BUTLER_V5_BUTLER_SESSION_STORE: "drizzle",
      },
    },
  }
}

export async function runMigratePgliteToSqlite(
  options: MigratePgliteToSqliteOptions = {},
): Promise<MigratePgliteToSqliteRunResult> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  if (options.dryRun !== true) {
    const apiUrl = options.apiUrl ?? `http://127.0.0.1:${env["PORT"] ?? "3000"}`
    await ensureStopped(apiUrl, options.force === true)
  }
  const result = await migratePgliteToSqlite({
    env,
    ...(options.pgliteDataDir === undefined ? {} : { pgliteDataDir: options.pgliteDataDir }),
    ...(options.sqlitePath === undefined ? {} : { sqlitePath: options.sqlitePath }),
    ...(options.sessionSqlitePath === undefined
      ? {}
      : { sessionSqlitePath: options.sessionSqlitePath }),
    ...(options.mergeSessionSidecar === undefined
      ? {}
      : { mergeSessionSidecar: options.mergeSessionSidecar }),
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
  })
  if (!result.ok || result.dryRun || options.writeConfig !== true) return result

  const loaded = loadConfig({
    env,
    cwd,
    ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
  })
  if (!loaded.found) return result

  const location = resolveConfigLocation(env, cwd, options.configPath)
  const nextConfig = wfxmConfigForSqliteDatabase(loaded.config, result.targetSqlitePath)
  saveConfig({
    config: nextConfig,
    credentials: credentialsFromConfig(loaded.config),
    configPath: location.primaryConfig,
    credentialsPath: location.primaryCredentials,
  })
  return { ...result, configPath: location.primaryConfig }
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
  } else if (kind === "sqlite") {
    const sqlitePath = resolveSqlitePath(env)
    if (sqlitePath === ":memory:")
      throw new Error("SQLite memory mode has no persistent data to back up")
    if (!existsSync(sqlitePath))
      throw new Error(`SQLite database file does not exist: ${sqlitePath}`)
    if (isPathInside(sqlitePath, backupDir)) {
      throw new Error("backup output must not be inside the SQLite database path")
    }
    copyFileSync(sqlitePath, join(backupDir, "v5.sqlite"))
    manifest["sqliteSource"] = sqlitePath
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

  if (manifest.kind === "sqlite") {
    if (resolveButlerDbKind(env) !== "sqlite") {
      throw new Error(
        "backup is SQLite but current BUTLER_V5_DB is not sqlite; switching backends is not automatic",
      )
    }
    const sourceFile = join(source, "v5.sqlite")
    if (!existsSync(sourceFile)) throw new Error(`backup is missing v5.sqlite: ${source}`)
    const target = resolveSqlitePath(env)
    if (target === ":memory:") throw new Error("cannot restore into SQLite memory mode")
    let previousPath: string | undefined
    if (existsSync(target)) {
      previousPath = `${target}.pre-restore-${stamp}`
      renameSync(target, previousPath)
    }
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(sourceFile, target)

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

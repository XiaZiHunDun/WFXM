/**
 * 部署契约 v1 —— 部署/升级/回滚相关脚本的唯一事实源。
 *
 * 背景：以前这些期望值分散在各 shell 冒烟脚本的 `grep` 里（配置里要有
 * `deepseek`、`/health` 里要有 version、credentials 必须 0600、systemd
 * 占位符不能残留）。改一处忘一处，且失败信息只有「grep 没命中」。
 *
 * 这里把「部署成功后必须成立的事实」收敛成纯函数校验器：入参是已经读出来
 * 的数据（JSON / 文本 / 权限位），返回违规列表。读文件与起进程留在
 * `scripts/deploy/contract.mjs`（CLI）与冒烟脚本里。
 *
 * 与渠道消息协议的关系：两者都是「封闭契约 + 违规列表」结构；部署契约
 * 覆盖 4 类正向场景：install / upgrade / rollback / service-template。
 */
export const DEPLOY_CONTRACT_VERSION = "v1"

/* ---------- 1. 健康检查 ---------- */

/** `/health` 的必填字段。增删字段必须同步 apps/api/src/http/routes/health.ts。 */
export const HEALTH_REQUIRED_FIELDS = [
  "status",
  "version",
  "uptime_seconds",
  "timestamp",
  "checks",
] as const

export const HEALTH_STATUS_VALUES = ["ok", "degraded"] as const

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function verifyHealthPayload(payload: unknown): readonly string[] {
  const violations: string[] = []
  const body = asRecord(payload)
  if (!body) return ["health payload must be a JSON object"]
  for (const field of HEALTH_REQUIRED_FIELDS) {
    if (!(field in body)) violations.push(`health payload missing field: ${field}`)
  }
  if (!HEALTH_STATUS_VALUES.includes(body["status"] as (typeof HEALTH_STATUS_VALUES)[number])) {
    violations.push(`health status must be one of ${HEALTH_STATUS_VALUES.join("/")}`)
  }
  if (!isNonBlank(body["version"])) violations.push("health version must not be blank")
  if (typeof body["uptime_seconds"] !== "number") {
    violations.push("health uptime_seconds must be a number")
  }
  const checks = asRecord(body["checks"])
  const db = asRecord(checks?.["db"])
  if (!db) {
    violations.push("health checks.db must be an object")
  } else if (db["status"] !== "up" && db["status"] !== "down") {
    violations.push("health checks.db.status must be up/down")
  }
  return violations
}

/** `/health/live` 只承诺存活，不带数据库状态。 */
export function verifyLivenessPayload(payload: unknown): readonly string[] {
  const body = asRecord(payload)
  if (!body) return ["liveness payload must be a JSON object"]
  const violations: string[] = []
  if (body["status"] !== "ok") violations.push("liveness status must be ok")
  if (!isNonBlank(body["timestamp"])) violations.push("liveness timestamp must not be blank")
  return violations
}

/* ---------- 2. config.yaml 与 credentials.yaml ---------- */

/** config.yaml 必须存在的顶层段（version 由原文检查，见 verifyConfigText）。 */
export const CONFIG_REQUIRED_SECTIONS = ["server", "model"] as const

/** 这些键只允许出现在 credentials.yaml；出现在 config.yaml 就是泄漏。 */
export const CONFIG_FORBIDDEN_SECRET_KEYS = [
  "apiKey",
  "api_key",
  "token",
  "secret",
  "password",
] as const

/** credentials.yaml 允许的顶层段（只放密钥，不放运行配置）。 */
export const CREDENTIALS_ALLOWED_SECTIONS = ["providers", "wechat", "server"] as const

const ENV_REF_RE = /^\$\{[A-Z0-9_]+\}$/

function forbiddenKeyOf(key: string): boolean {
  const normalized = key.toLowerCase()
  return CONFIG_FORBIDDEN_SECRET_KEYS.some((candidate) => candidate.toLowerCase() === normalized)
}

/**
 * 逐行扫描 config.yaml 原文：
 *  - 必须有 `version: 1`（配置文件自身版本，迁移与拒绝旧格式的依据）；
 *  - 不允许明文密钥。值写成 `${VAR}` 的引用是允许的（那只是指向 env /
 *    credentials 的占位符）。
 *
 * 注意：`config show --json` 是「解析并合并凭据后」的有效配置，不能用它判断
 * 泄漏；泄漏判定只认磁盘上的 config.yaml 原文。
 */
export function verifyConfigText(rawText: string): readonly string[] {
  const violations: string[] = []
  let hasVersion = false
  for (const line of rawText.split("\n")) {
    if (/^version:\s*1\s*$/.test(line)) hasVersion = true
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*?)\s*$/.exec(line)
    if (!match) continue
    const [, key = "", value = ""] = match
    if (!forbiddenKeyOf(key)) continue
    const cleaned = value.replace(/^["']|["']$/g, "").trim()
    if (cleaned === "" || ENV_REF_RE.test(cleaned)) continue
    violations.push(`config.yaml must not contain plaintext secret: ${key}`)
  }
  if (!hasVersion) violations.push("config.yaml must declare version: 1")
  return violations
}

export function verifyConfigObject(
  config: unknown,
  options: { readonly requireProvider?: string; readonly requireModel?: string } = {},
): readonly string[] {
  const violations: string[] = []
  const body = asRecord(config)
  if (!body) return ["config.yaml must be a YAML mapping"]
  for (const section of CONFIG_REQUIRED_SECTIONS) {
    if (!(section in body)) violations.push(`config.yaml missing section: ${section}`)
  }
  if ("version" in body && body["version"] !== 1) {
    violations.push("config.yaml version must be 1")
  }
  const server = asRecord(body["server"])
  if ("server" in body && !server) violations.push("config.yaml server must be a mapping")
  if (server && typeof server["port"] !== "number") {
    violations.push("config.yaml server.port must be a number")
  }
  const model = asRecord(body["model"])
  if ("model" in body && !model) violations.push("config.yaml model must be a mapping")
  if (model) {
    for (const role of ["plan", "exec"]) {
      const ref = model[role]
      if (ref === undefined) continue
      const refObj = asRecord(ref)
      const text = typeof ref === "string" ? ref : ""
      if (typeof ref !== "string" && !refObj) {
        violations.push(`config.yaml model.${role} must be provider/model or a mapping`)
      }
      if (refObj && (!isNonBlank(refObj["provider"]) || !isNonBlank(refObj["model"]))) {
        violations.push(`config.yaml model.${role} mapping needs provider and model`)
      }
      if (text !== "" && !text.includes("/")) {
        violations.push(`config.yaml model.${role} shorthand must be provider/model`)
      }
    }
  }
  const expected = options.requireProvider?.trim()
  if (expected) {
    const providers = asRecord(body["providers"])
    if (!providers || !(expected in providers)) {
      violations.push(`config.yaml providers must include: ${expected}`)
    }
  }
  return violations
}

/**
 * credentials.yaml 的顶层段白名单。CLI 只抽取顶层 key（`^key:`），不引入
 * YAML 依赖；值层面交给 `butler doctor` 校验。
 */
export function verifyCredentialsSections(topLevelKeys: readonly string[]): readonly string[] {
  const violations: string[] = []
  const allowed = new Set<string>(CREDENTIALS_ALLOWED_SECTIONS)
  if (topLevelKeys.length === 0) {
    violations.push("credentials.yaml has no sections")
    return violations
  }
  for (const key of topLevelKeys) {
    if (!allowed.has(key)) {
      violations.push(`credentials.yaml must not carry runtime config: ${key}`)
    }
  }
  return violations
}

/* ---------- 3. 安装目录与权限 ---------- */

/** 安装产物 + 权限契约（相对 APP_DIR，或绝对路径）。 */
export const INSTALL_ARTIFACT_MODES: readonly {
  readonly name: string
  readonly requiredMode: string
}[] = [
  { name: "config.yaml", requiredMode: "600" },
  { name: "credentials.yaml", requiredMode: "600" },
]

export function verifyArtifactPermissions(
  entries: readonly {
    readonly name: string
    readonly exists: boolean
    readonly mode?: string
  }[],
): readonly string[] {
  const violations: string[] = []
  for (const spec of INSTALL_ARTIFACT_MODES) {
    const entry = entries.find((candidate) => candidate.name === spec.name)
    if (!entry || !entry.exists) {
      violations.push(`install layout missing ${spec.name}`)
      continue
    }
    if (entry.mode !== undefined && entry.mode !== spec.requiredMode) {
      violations.push(`${spec.name} must be ${spec.requiredMode}, got ${entry.mode}`)
    }
  }
  return violations
}

/* ---------- 4. service 模板 ---------- */

export const PLACEHOLDER_RE = /__[A-Z][A-Z0-9_]*__/

export function verifyServiceUnit(
  unitText: string,
  expected: { readonly binDir: string; readonly envFile: string },
): readonly string[] {
  const violations: string[] = []
  if (unitText.trim().length === 0) return ["service unit is empty"]
  const leftover = PLACEHOLDER_RE.exec(unitText)?.[0]
  if (leftover) violations.push(`service unit has unresolved placeholder: ${leftover}`)
  const execLine = unitText
    .split("\n")
    .find((line) => line.trimStart().startsWith("ExecStart="))
    ?.trim()
  if (!execLine) {
    violations.push("service unit has no ExecStart")
    return violations
  }
  if (!execLine.includes(`${expected.binDir}/butler`)) {
    violations.push(`ExecStart must call ${expected.binDir}/butler`)
  }
  if (!/ start\b/.test(execLine)) violations.push("ExecStart must run the start command")
  if (!execLine.includes(`--env ${expected.envFile}`)) {
    violations.push("ExecStart must pass --env with the env file path")
  }
  return violations
}

/* ---------- 5. 备份 manifest ---------- */

export const BACKUP_MANIFEST_FORMAT = 1
export const BACKUP_KINDS = ["pglite", "postgres"] as const

export function verifyBackupManifest(manifest: unknown): readonly string[] {
  const violations: string[] = []
  const body = asRecord(manifest)
  if (!body) return ["backup manifest must be a JSON object"]
  if (body["format"] !== BACKUP_MANIFEST_FORMAT) {
    violations.push(`backup manifest format must be ${BACKUP_MANIFEST_FORMAT}`)
  }
  if (!BACKUP_KINDS.includes(body["kind"] as (typeof BACKUP_KINDS)[number])) {
    violations.push(`backup manifest kind must be one of ${BACKUP_KINDS.join("/")}`)
  }
  if (!isNonBlank(body["createdAt"])) violations.push("backup manifest createdAt must not be blank")
  if (!isNonBlank(body["butlerVersion"])) {
    violations.push("backup manifest butlerVersion must not be blank")
  }
  return violations
}

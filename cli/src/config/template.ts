/**
 * 生成 config.yaml / credentials.yaml 文本。
 *
 * 只输出「用户需要看懂并修改」的字段；空字段直接省略，避免出现一片注释掉的
 * 厂商变量。密钥一律写到 credentials.yaml（0600），不进 config.yaml。
 */
import { stringify } from "yaml"
import type { Credentials, WfxmConfig } from "@butler/adapters/config.js"

const CONFIG_HEADER = `# WFXM 配置（wfxm init 生成；也可手工编辑）
#
# 密钥不写在这里：统一放在同目录的 credentials.yaml（权限 0600）。
# 任意 OpenAI / Anthropic 兼容网关都能接：在 providers 下新增一项即可。
# 环境变量仅用于 CI / 临时覆盖，支持 WFXM_MODEL_PLAN、WFXM_PROVIDER_<ID>_API_KEY 等。
`

const CREDENTIALS_HEADER = `# WFXM 凭据（wfxm init 生成）
#
# 本文件只放密钥，权限必须是 0600；不要提交到版本库。
# 也可用环境变量提供：providers.<id>.apiKey 支持 \${ENV_NAME} 引用。
`

function compact<T extends Record<string, unknown>>(value: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    if (Array.isArray(item) && item.length === 0) continue
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const nested = compact(item as Record<string, unknown>)
      if (Object.keys(nested).length === 0) continue
      result[key] = nested
      continue
    }
    result[key] = item
  }
  return result as T
}

function modelRefs(config: WfxmConfig): Record<string, unknown> {
  const refs: Record<string, unknown> = {}
  for (const role of ["plan", "exec", "intake", "vision", "image"] as const) {
    const ref = config.model[role]
    if (ref !== undefined) refs[role] = { provider: ref.provider, model: ref.model }
  }
  return refs
}

/** 渲染 config.yaml；server.inboundSecret 与 wechat.token 不写入。 */
export function renderConfigYaml(config: WfxmConfig): string {
  const providers: Record<string, unknown> = {}
  for (const [id, spec] of Object.entries(config.providers)) {
    providers[id] = compact({
      api: spec.api,
      baseUrl: spec.baseUrl,
      models:
        spec.models === undefined
          ? undefined
          : spec.models.map((model) =>
              model.input === undefined
                ? { id: model.id }
                : { id: model.id, input: [...model.input] },
            ),
    })
  }

  const document = compact({
    version: 1,
    server: {
      host: config.server.host,
      port: config.server.port,
      wsPort: config.server.wsPort,
      dataDir: config.server.dataDir,
      database: config.server.database,
      sqlitePath: config.server.sqlitePath,
      databaseUrl: config.server.databaseUrl,
    },
    providers,
    model: {
      ...modelRefs(config),
      planVisionInput: config.model.planVisionInput,
    },
    wechat: {
      enabled: config.wechat.enabled,
      accountId: config.wechat.accountId,
      baseUrl: config.wechat.baseUrl,
      dmPolicy: config.wechat.dmPolicy,
      groupPolicy: config.wechat.groupPolicy,
      ownerId: config.wechat.ownerId,
      allowedUsers:
        config.wechat.allowedUsers.length === 0 ? undefined : config.wechat.allowedUsers,
    },
    paths: compact({
      memory: config.paths.memory,
      attachments: config.paths.attachments,
      ilinkSync: config.paths.ilinkSync,
    }),
    mail:
      config.mail === undefined
        ? undefined
        : compact({
            host: config.mail.host,
            port: config.mail.port,
            secure: config.mail.secure,
            user: config.mail.user,
            draftFolder: config.mail.draftFolder,
            smtpHost: config.mail.smtpHost,
            smtpPort: config.mail.smtpPort,
            smtpSecure: config.mail.smtpSecure,
          }),
    runtime:
      Object.keys(config.runtime.env).length === 0 ? undefined : { env: { ...config.runtime.env } },
  })

  return `${CONFIG_HEADER}\n${stringify(document)}`
}

/** 渲染 credentials.yaml。 */
export function renderCredentialsYaml(credentials: Credentials): string {
  const providers: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(credentials.providers)) {
    providers[id] = { apiKey: entry.apiKey }
  }
  const document = compact({
    providers: Object.keys(providers).length === 0 ? undefined : providers,
    wechat:
      credentials.wechat?.token === undefined ? undefined : { token: credentials.wechat.token },
    server:
      credentials.server?.inboundSecret === undefined
        ? undefined
        : { inboundSecret: credentials.server.inboundSecret },
    mail:
      credentials.mail?.password === undefined
        ? undefined
        : { password: credentials.mail.password },
  })
  return `${CREDENTIALS_HEADER}\n${stringify(document)}`
}

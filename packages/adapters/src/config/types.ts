/**
 * 用户配置的类型定义（config.yaml / credentials.yaml）。
 *
 * 设计原则：配置里出现的是「角色 + provider id + 模型 id」，不出现厂商专属
 * 变量名。provider 的具体协议/地址/模型能力由 `providers.<id>` 描述，内置
 * 常见厂商放在 `@butler/ports` 的 model-presets，任意 OpenAI/Anthropic 兼容
 * 网关都能直接新增。
 *
 * 模型引用的共享形态（ModelRef / ModelInput / ProviderModelSpec）定义在
 * ports，避免 config 与 adapters 各建一套类型。
 */
import type {
  ModelInput,
  ModelRef,
  PlanVisionInputMode,
  ProviderApi,
  ProviderModelSpec,
} from "@butler/ports/core/model-runtime.js"

export type { ModelInput, ModelRef, PlanVisionInputMode, ProviderApi, ProviderModelSpec }

export interface ProviderSpec {
  /** 协议；缺省取内置预设，未知 provider 默认 openai。 */
  readonly api?: ProviderApi
  /** 服务地址（可带 /v1，也可不带）；缺省取内置预设。 */
  readonly baseUrl?: string
  /** 直接写在配置文件里的 key；推荐改放 credentials.yaml。 */
  readonly apiKey?: string
  /** 该 provider 可用的模型及其能力；缺省时交给内置目录/名称推断。 */
  readonly models?: readonly ProviderModelSpec[]
}

export interface ModelConfig {
  readonly plan?: ModelRef
  readonly exec?: ModelRef
  readonly intake?: ModelRef
  /** 图片理解（image_understand 工具）使用的模型。 */
  readonly vision?: ModelRef
  /** 图片生成使用的模型。 */
  readonly image?: ModelRef
  /** 管家层是否把图片直传给主模型：auto 按模型能力判定。 */
  readonly planVisionInput: PlanVisionInputMode
}

export type DatabaseKind = "pglite" | "postgres" | "sqlite"

export interface ServerConfig {
  readonly host: string
  readonly port: number
  readonly wsHost: string
  readonly wsPort: number
  /** PGlite 数据目录；`:memory:` 表示内存模式。 */
  readonly dataDir: string
  readonly database: DatabaseKind
  /** Phase S 嵌入式 SQLite 文件路径（`database: sqlite` 时）。 */
  readonly sqlitePath?: string
  readonly databaseUrl?: string
  /** 入站/WS 共享 secret；推荐放 credentials.yaml。 */
  readonly inboundSecret?: string
}

export type WechatDmPolicy = "allowlist" | "open" | "disabled"

export interface WechatConfig {
  readonly enabled: boolean
  readonly token?: string
  readonly accountId?: string
  readonly baseUrl: string
  readonly dmPolicy: WechatDmPolicy
  readonly groupPolicy: "disabled" | "enabled"
  readonly ownerId?: string
  readonly allowedUsers: readonly string[]
}

export interface PathsConfig {
  readonly memory?: string
  readonly attachments?: string
  readonly ilinkSync?: string
}

/** 邮箱账号（IMAP 收信 + SMTP 发信）；授权码放 credentials.yaml 的 mail.password。 */
export interface MailConfig {
  readonly host?: string
  readonly port?: number
  /** 默认 true（IMAPS）；false 时走明文 + STARTTLS。 */
  readonly secure?: boolean
  readonly user?: string
  /** 163 等邮箱使用授权码；由 credentials.yaml 合并而来。 */
  readonly password?: string
  /** 草稿夹覆盖名；留空时按 Drafts / 草稿 / 草稿箱 自动发现。 */
  readonly draftFolder?: string
  /** 可选 SMTP 覆盖；留空按 IMAP host 自动派生（imap.* → smtp.*）。 */
  readonly smtpHost?: string
  readonly smtpPort?: number
  readonly smtpSecure?: boolean
}

/** 高级运行时开关：仍以中性 key 透传给进程环境，供现有实现读取。 */
export interface RuntimeConfig {
  readonly env: Readonly<Record<string, string>>
}

export interface WfxmConfig {
  readonly version: 1
  readonly server: ServerConfig
  readonly providers: Readonly<Record<string, ProviderSpec>>
  readonly model: ModelConfig
  readonly wechat: WechatConfig
  readonly paths: PathsConfig
  readonly mail?: MailConfig
  readonly runtime: RuntimeConfig
}

/** credentials.yaml：只放密钥，权限 0600，不随仓库分发。 */
export interface Credentials {
  readonly providers: Readonly<Record<string, { readonly apiKey: string }>>
  readonly wechat?: { readonly token?: string }
  readonly server?: { readonly inboundSecret?: string }
  readonly mail?: { readonly password?: string }
}

export interface ConfigIssue {
  readonly level: "error" | "warning"
  readonly path: string
  readonly message: string
}

export interface LoadedConfig {
  readonly config: WfxmConfig
  /** 实际参与合并的文件，按优先级从低到高。 */
  readonly configFiles: readonly string[]
  readonly credentialsFiles: readonly string[]
  readonly issues: readonly ConfigIssue[]
}

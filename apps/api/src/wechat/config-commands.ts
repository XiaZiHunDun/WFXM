/**
 * owner-only 微信配置命令：`/config` 查看、`/set model` 切模型。
 *
 * 为什么放在频道层而不是管家规则：改配置要写 `config.yaml`（配置层在
 * `@butler/config`），并且要热生效（写盘 → 重投影 env → 配置版本 +1 → 下一轮
 * 重建装配）。这些都发生在模型调用之前，属于频道层命令的职责。
 *
 * 只支持模型切换：端口 / 微信开关这类「改了必须重启」的项不在这里改——
 * 重启会断线，微信连回复都发不出去，提示用户去改文件。
 */
import { existsSync, readFileSync } from "node:fs"
import { resolveLLMModel } from "@butler/adapters"
import {
  blockingIssues,
  formatConfigIssue,
  loadConfig,
  projectConfig,
  resolveConfigLocation,
  setModelRoleValue,
  writeConfigText,
  type ModelRoleName,
} from "@butler/adapters/config.js"
import { bumpConfigVersion } from "../butler/config-version.js"
import type { ButlerLoopResult } from "./loop-result.js"
import { isWechatObservabilityOwner } from "./observability-commands.js"

const ROLE_LABEL: Readonly<Record<ModelRoleName, string>> = {
  plan: "管家层",
  exec: "任务层",
  intake: "接入层",
  vision: "图片理解",
  image: "图片生成",
}

export type WechatConfigCommand =
  | { readonly kind: "show" }
  | { readonly kind: "usage" }
  | {
      readonly kind: "set-model"
      readonly role: ModelRoleName
      readonly ref: { readonly provider: string; readonly model: string }
    }
  | { readonly kind: "unsupported"; readonly key: string }

const MODEL_REF = /^([^/\s]+)\/([^/\s]+)$/

function toModelRef(raw: string): { provider: string; model: string } | null {
  const match = MODEL_REF.exec(raw.trim())
  if (!match?.[1] || !match?.[2]) return null
  return { provider: match[1], model: match[2] }
}

function isRole(value: string | undefined): value is ModelRoleName {
  return (
    value === "plan" ||
    value === "exec" ||
    value === "intake" ||
    value === "vision" ||
    value === "image"
  )
}

function buildSetModel(first: string | undefined, second: string | undefined): WechatConfigCommand {
  if (second === undefined) {
    const ref = first === undefined ? null : toModelRef(first)
    return ref === null
      ? { kind: "unsupported", key: "model" }
      : { kind: "set-model", role: "plan", ref }
  }
  const ref = toModelRef(second)
  if (!isRole(first) || ref === null) return { kind: "unsupported", key: "model" }
  return { kind: "set-model", role: first, ref }
}

/**
 * `/config`、`/set`、`/set model [角色] <provider>/<model>`、`换模型 ...`。
 * 不认识的消息返回 null，照常进模型。
 */
export function parseWechatConfigCommand(content: string): WechatConfigCommand | null {
  const text = content.trim()
  if (text === "/config" || text === "/配置") return { kind: "show" }
  if (text === "/set") return { kind: "usage" }
  const setModel = /^\/set\s+model(?:\s+(\S+?))?(?:\s+(\S+))?$/i.exec(text)
  if (setModel) return buildSetModel(setModel[1], setModel[2])
  const spoken = /^(?:换模型|切模型)(?:\s+(\S+?))?(?:\s+(\S+))?$/.exec(text)
  if (spoken) return buildSetModel(spoken[1], spoken[2])
  const generic = /^\/set\s+(\S+)/.exec(text)
  if (generic?.[1] !== undefined) return { kind: "unsupported", key: generic[1] }
  return null
}

function done(reply: string): ButlerLoopResult {
  return {
    reply,
    iterations: 0,
    toolCalls: 0,
    finalDecision: "Respond",
    traces: ["command:config"],
  }
}

/** `/config` 与 `/set` 的共同内容：当前各角色模型与只读项。 */
export function formatConfigOverview(env: NodeJS.ProcessEnv): string {
  const loaded = loadConfig({ env, cwd: process.cwd() })
  // 用与运行时同一套解析（resolveLLMModel）算生效值：config 没写的角色会回退，
  // 直接显示「未配置」会让用户以为没生效。
  const projected: NodeJS.ProcessEnv = {
    ...env,
    ...projectConfig(loaded.config, { env }).values,
  }
  const lines = ["【当前配置】"]
  for (const role of ["plan", "exec", "intake", "vision", "image"] as const) {
    const explicit = loaded.config.model[role]
    const resolved =
      role === "vision" || role === "image" ? undefined : resolveLLMModel(projected, role)
    lines.push(`${ROLE_LABEL[role]}（${role}）：${describeRoleModel(role, explicit, resolved)}`)
  }
  lines.push(
    `图片直传管家层：${loaded.config.model.planVisionInput}`,
    `端口：${loaded.config.server.port}（ws ${loaded.config.server.wsPort}）`,
    `微信：${loaded.config.wechat.enabled ? "启用" : "未启用"}（改端口/微信开关需要重启，请改 config.yaml 后 bin/butler restart）`,
    `邮箱：${describeMailConfig(loaded.config.mail, projected)}`,
  )
  return lines.join("\n")
}

function describeMailConfig(
  mail: ReturnType<typeof loadConfig>["config"]["mail"],
  env: NodeJS.ProcessEnv,
): string {
  const host = (mail?.host ?? env["BUTLER_V5_MAIL_HOST"] ?? env["DSH_WFXM_MAIL_HOST"] ?? "").trim()
  const user = (mail?.user ?? env["BUTLER_V5_MAIL_USER"] ?? env["DSH_WFXM_MAIL_USER"] ?? "").trim()
  const password = (
    mail?.password ??
    env["BUTLER_V5_MAIL_PASSWORD"] ??
    env["DSH_WFXM_MAIL_PASSWORD"] ??
    ""
  ).trim()
  if (host === "" && user === "" && password === "") {
    return "未配置（在终端运行 wfxm mail setup 配置）"
  }
  const missing = [
    host === "" ? "host" : "",
    user === "" ? "user" : "",
    password === "" ? "授权码" : "",
  ].filter((item) => item !== "")
  if (missing.length > 0) {
    return `配置不完整（缺少 ${missing.join("/")}；运行 wfxm mail setup 重新配置）`
  }
  return `已配置（${user} @ ${host}）`
}

/** 显式配置照写；没写但运行时能解析到的，标出它跟随谁。 */
function describeRoleModel(
  role: ModelRoleName,
  explicit: { provider: string; model: string } | undefined,
  resolved: { provider: string; model: string } | undefined,
): string {
  if (explicit !== undefined) return `${explicit.provider}/${explicit.model}`
  if (resolved === undefined) return "未配置"
  const shown = `${resolved.provider}/${resolved.model}`
  const follows = role === "intake" ? "沿用任务层" : role === "exec" ? "默认跟随管家层" : "默认"
  return `${shown}（${follows}）`
}

export const CONFIG_USAGE_TEXT = [
  "用法：",
  "· /config 查看当前模型与端口",
  "· /set model <provider>/<model> 切换管家层模型",
  "· /set model exec <provider>/<model> 切换任务层模型",
  "· 换模型 deepseek/deepseek-flash 也可以（默认管家层）",
  "角色：plan（管家层）、exec（任务层）、vision（图片理解）、image（图片生成）、intake（接入层）。",
  "· 邮箱请在服务器终端运行 wfxm mail setup 配置（授权码不要发在微信里）。",
  "想看有哪些模型：/set model 后面直接写服务商名会提示候选，或运行 bin/butler model list <provider>。",
].join("\n")

const ROLE_ENV: Readonly<Record<ModelRoleName, readonly [string, string]>> = {
  plan: ["BUTLER_V5_MODEL_PLAN", "BUTLER_V5_MODEL_PLAN_PROVIDER"],
  exec: ["BUTLER_V5_MODEL_EXEC", "BUTLER_V5_MODEL_EXEC_PROVIDER"],
  intake: ["BUTLER_V5_MODEL_INTAKE", "BUTLER_V5_MODEL_INTAKE_PROVIDER"],
  vision: ["BUTLER_V5_VISION_MODEL", "BUTLER_V5_VISION_PROVIDER"],
  image: ["BUTLER_V5_IMAGE_MODEL", "BUTLER_V5_IMAGE_PROVIDER"],
}

export interface ApplyModelChangeResult {
  readonly ok: boolean
  readonly reply: string
}

/**
 * 写盘 + 热生效：改 `model.<role>`、重投影进程 env、配置版本 +1。
 * 校验不通过时什么都不改。
 */
export function applyWechatModelChange(args: {
  readonly role: ModelRoleName
  readonly ref: { readonly provider: string; readonly model: string }
  readonly env: NodeJS.ProcessEnv
}): ApplyModelChangeResult {
  const location = resolveConfigLocation(args.env, process.cwd())
  if (!existsSync(location.primaryConfig)) {
    return {
      ok: false,
      reply: `没有找到配置文件（${location.primaryConfig}），请先运行 bin/butler init`,
    }
  }
  // 投影前先摘掉进程里已有的角色 env：启动器会把 config 投影进来，
  // 留着它们会让 legacy 覆盖把这次改动吃掉。
  const base: NodeJS.ProcessEnv = { ...args.env }
  for (const keys of Object.values(ROLE_ENV)) {
    for (const key of keys) delete base[key]
  }
  const reloaded = loadConfig({ env: base, cwd: process.cwd() })
  const pinned = describePinnedModel(args.role, reloaded.config, args.env)
  if (pinned !== undefined) return { ok: false, reply: pinned }
  const applied = setModelRoleValue(
    readFileSync(location.primaryConfig, "utf8"),
    args.role,
    args.ref,
    { env: base },
  )
  if (!applied.ok) return { ok: false, reply: applied.reason }
  const blocking = blockingIssues(applied.issues)
  if (blocking.length > 0) {
    return { ok: false, reply: blocking.map(formatConfigIssue).join("\n") }
  }
  writeConfigText(location.primaryConfig, applied.text)
  // 落盘后按新配置重投影：管家层/任务层读的就是这些 env。
  const after = loadConfig({ env: base, cwd: process.cwd() })
  for (const [key, value] of Object.entries(projectConfig(after.config, { env: base }).values)) {
    args.env[key] = value
  }
  bumpConfigVersion()
  const lines = [
    `${ROLE_LABEL[args.role]}模型：${applied.before} -> ${args.ref.provider}/${args.ref.model}`,
    "已写入 config.yaml，下一轮消息立即生效（不用重启）。",
  ]
  for (const warning of applied.warnings) lines.push(`提示：${warning}`)
  return { ok: true, reply: lines.join("\n") }
}

/**
 * 判断 env 是否「钉死」了该角色模型：启动器投影值等于 config 当前值，
 * 只有真正不一致才是用户在 env 文件里手动指定的。
 */
function describePinnedModel(
  role: ModelRoleName,
  config: ReturnType<typeof loadConfig>["config"],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const [modelKey, providerKey] = ROLE_ENV[role]
  const envModel = (env[modelKey] ?? "").trim()
  if (envModel === "") return undefined
  const envProvider = (env[providerKey] ?? "").trim()
  const current = config.model[role]
  const same =
    current !== undefined &&
    envModel === current.model &&
    (envProvider === "" || envProvider === current.provider)
  if (same) return undefined
  const shown = envProvider === "" ? envModel : `${envProvider}/${envModel}`
  return (
    `env 里用 ${modelKey} 指定了 ${shown}，与 config.yaml 不一致；` +
    "改 config.yaml 不会生效，先去掉这个环境变量（或改 env 文件后重启）再切。"
  )
}

/** 频道层入口：非 owner 返回 null，与其它 owner 命令一致（不泄漏命令存在）。 */
export async function tryWechatConfigCommand(args: {
  readonly fromUserId: string
  readonly content: string
  readonly env?: NodeJS.ProcessEnv
}): Promise<ButlerLoopResult | null> {
  const command = parseWechatConfigCommand(args.content)
  if (command === null) return null
  const env = args.env ?? process.env
  if (!isWechatObservabilityOwner(args.fromUserId, env)) return null
  if (command.kind === "show") return done(formatConfigOverview(env))
  if (command.kind === "usage") return done(CONFIG_USAGE_TEXT)
  if (command.kind === "unsupported") {
    if (command.key === "mail") {
      return done(
        [
          "邮箱配置包含授权码，请不要在微信里发送。",
          "请在服务器终端运行 wfxm mail setup（授权码输入不回显，写入 credentials.yaml）。",
        ].join("\n"),
      )
    }
    return done(
      [
        `暂不支持在微信里改「${command.key}」。`,
        "可以改的：/set model [plan|exec|vision|image] <provider>/<model>",
        "端口、微信开关、邮箱这类改完要重启或含授权的项，请在终端配置后执行 bin/butler restart。",
      ].join("\n"),
    )
  }
  const result = applyWechatModelChange({ role: command.role, ref: command.ref, env })
  return done(result.reply)
}

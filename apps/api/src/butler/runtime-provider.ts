/**
 * Shared Butler Runtime provider for every channel entry point.
 *
 * Owns the one assembly per process (lazy, failure not cached) and the
 * conversationId -> owner mapping used by detached task notifications.
 */
import { createMediaAdapters, createSpeechAdapters, createVideoAdapters } from "@butler/adapters"
import type { ButlerMemoryPort } from "@butler/ports/core/butler-memory.js"
import type { ChannelKind } from "@butler/ports/core/channel.js"
import type { TaskMemoryPort } from "@butler/ports/core/task-memory.js"
import type {
  ButlerExtraTool,
  ButlerTurnInput,
  ButlerTurnResult,
} from "@butler/runtime/butler/butler-runtime.js"
import { matchButlerRule } from "@butler/runtime/butler/rule-router.js"
import { createButlerAssembly, type ButlerAssembly } from "./assembly.js"
import { getConfigVersion } from "./config-version.js"
import { appendTaskSettledEvent } from "../task/run-background.js"
import { advanceProcedureAfterApproval, reconcileProcedureTasks } from "../task/run.js"
import { formatTaskSettledNotice } from "./inbound.js"
import { tryCapabilityCommand } from "../project/capability-commands.js"
import { createButlerExtraTools } from "./extra-tools.js"
import { createImageTools } from "../media/image-tools.js"
import { createSpeechTools } from "../media/speech-tools.js"
import { createVideoTools } from "../media/video-tools.js"
import { createMediaBudget } from "../media/media-budget.js"
import { createCacheCleanTools } from "../project/cache-tools.js"
import { DrizzlePiTaskSessionStore } from "@butler/persistence"
import { createTaskSettledNotifier, type TaskSettledPushResult } from "./inbound.js"
import { createTaskFailureRecorder } from "./task-failure.js"
import { parseProjectRoots } from "./projects.js"
import {
  deliverSlackChannelReply,
  deliverTelegramChannelReply,
  slackBotToken,
  telegramBotToken,
} from "../wechat/channel-outbound.js"
import { parseBooleanFlag } from "../bootstrap/env-util.js"
import { resolveWechatProjectAlias } from "../wechat/active-project.js"
import { tryWechatInboundCommand } from "../wechat/inbound-commands.js"
import { resolveWechatShortcut } from "../wechat/intake.js"
import { sendWechatProactiveNotify } from "../wechat/run-notify.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import type { Wiring } from "../bootstrap/wiring.js"

/** Where a conversation's owner lives, used for proactive pushes. */
export interface ButlerOwnerRef {
  readonly channelKind: ChannelKind
  readonly address: string
  readonly threadTs?: string
}

export interface ButlerRuntimeProvider {
  /** One assembly per provider; a failed build is not cached. */
  assembly(): Promise<ButlerAssembly>
  /** Refreshed on every inbound turn so notifications follow the latest address. */
  rememberOwner(conversationId: string, owner: ButlerOwnerRef): void
}

export interface ButlerRuntimeProviderOptions {
  readonly env?: NodeJS.ProcessEnv
  /** agent-rag adapters; omitted when memory is not configured. */
  readonly memory?: {
    readonly butler?: ButlerMemoryPort
    readonly task?: TaskMemoryPort
  }
  /** Test seam: bypass env/model construction. */
  readonly createAssembly?: (
    wiring: Wiring,
    env: NodeJS.ProcessEnv,
  ) => ButlerAssembly | Promise<ButlerAssembly>
  /** Test seam / alternate transports for detached task notices. */
  readonly push?: (input: {
    readonly owner: ButlerOwnerRef
    readonly text: string
  }) => Promise<TaskSettledPushResult>
  /** Per-turn extra tools (read-only MCP allowlist + send_wechat_file). */
  readonly extraTools?: (input: {
    readonly conversationId: string
    readonly userId: string
    readonly projectId?: string
    readonly content: string
  }) => readonly ButlerExtraTool[]
  /** Test seam / alternate channel commands and shortcuts. */
  readonly preTurn?: (input: ButlerTurnInput) => Promise<ButlerTurnResult | null>
}

/** Default proactive transport per channel kind. */
async function defaultProactivePush(
  owner: ButlerOwnerRef,
  text: string,
  env: NodeJS.ProcessEnv,
): Promise<TaskSettledPushResult> {
  switch (owner.channelKind) {
    case "wechat":
      return sendWechatProactiveNotify({ to: owner.address, text, env })
    case "slack": {
      // D74 T4: unwrap at the fetch call site so token flow stays reviewable.
      const token = slackBotToken(env).unwrap()
      if (!token) return { ok: false, reason: "BUTLER_V5_SLACK_BOT_TOKEN 未配置" }
      const result = await deliverSlackChannelReply({
        token,
        channel: owner.address,
        reply: text,
        ...(owner.threadTs === undefined ? {} : { threadTs: owner.threadTs }),
        env,
      })
      return result.delivered
        ? { ok: true }
        : { ok: false, reason: result.deliveryReason ?? "slack delivery failed" }
    }
    case "telegram": {
      const token = telegramBotToken(env).unwrap()
      if (!token) return { ok: false, reason: "BUTLER_V5_TELEGRAM_BOT_TOKEN 未配置" }
      const result = await deliverTelegramChannelReply({
        token,
        chatId: owner.address,
        reply: text,
        env,
      })
      return result.delivered
        ? { ok: true }
        : { ok: false, reason: result.deliveryReason ?? "telegram delivery failed" }
    }
    case "generic":
      return { ok: false, reason: "generic channel has no proactive transport" }
  }
}

function loopToTurn(
  loop: { readonly reply: string; readonly traces: readonly string[] },
  rule: string,
): ButlerTurnResult {
  return {
    reply: loop.reply,
    route: "rule",
    rule,
    traces: loop.traces,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
}

/**
 * 记忆命令必须由渠道处理器接管（写 durable candidate，支持 /确认记忆）。
 * 若被 butler rule 的 remember 抢先，会写入另一套长期记忆，导致 /记住 与
 * /记忆 不同源。
 */
const CHANNEL_MEMORY_COMMAND =
  /^(?:\/(?:记住|纠错|确认记忆|记忆候选|记忆)(?:$|\s)|(?:请?帮我记住|记住|记一下)\s*[:：,，])/

export function createButlerRuntimeProvider(
  wiring: Wiring,
  options: ButlerRuntimeProviderOptions = {},
): ButlerRuntimeProvider {
  const env = options.env ?? process.env
  const owners = new Map<string, ButlerOwnerRef>()
  // Phase 11: long tasks run detached by default so one project's task does
  // not block the next request; `BUTLER_V5_DETACHED_TASKS=0` restores waiting.
  const detached = parseBooleanFlag(env["BUTLER_V5_DETACHED_TASKS"], true)
  const push =
    options.push ??
    ((input: { owner: ButlerOwnerRef; text: string }) =>
      defaultProactivePush(input.owner, input.text, env))
  // M3：C 路径的 delegate 走 ButlerTaskPort.start；子代理旧链已删除。
  const workspaceRoot = (env["BUTLER_V5_WORKSPACE_ROOT"] ?? process.cwd()).trim() || process.cwd()
  const projects: Readonly<Record<string, string>> = {
    // 微信入站缺省 projectId 是 "wechat"（见 active-project.ts）。默认部署
    // 不配 BUTLER_V5_PROJECT_ROOTS 时也必须映射到工作区，否则图片、文件外发
    // 和 Skill 等按项目注入的工具会静默缺席。
    wechat: workspaceRoot,
    ...parseProjectRoots(env),
    // M2：legacy /任务 的 projectId 固定为 "task"，映射到工作区根目录。
    task: workspaceRoot,
  }
  const media = createMediaAdapters({ env })
  const mediaBudget = createMediaBudget({ env })
  const imageTools = createImageTools({
    env,
    media,
    projects,
    attachmentService: wiring.attachmentService,
    artifactService: wiring.artifactService,
    budget: mediaBudget,
  })
  const speech = createSpeechAdapters({ env })
  const speechTools = createSpeechTools({
    env,
    speech,
    projects,
    attachmentService: wiring.attachmentService,
    artifactService: wiring.artifactService,
    budget: mediaBudget,
  })
  const { video } = createVideoAdapters({ env })
  const videoTools =
    video === undefined
      ? null
      : createVideoTools({
          env,
          video,
          attachmentService: wiring.attachmentService,
          artifactService: wiring.artifactService,
          budget: mediaBudget,
        })
  const cacheCleanTools = createCacheCleanTools({ env })
  const extraTools =
    options.extraTools ??
    createButlerExtraTools({
      wiring,
      env,
      projects,
      imageTools: imageTools.butlerTools,
      speechTools: speechTools.butlerTools,
    })
  // Channel commands and shortcuts run inside the butler turn, so the HTTP
  // entry stays protocol-only.
  const preTurn =
    options.preTurn ??
    (async (input: ButlerTurnInput): Promise<ButlerTurnResult | null> => {
      // Phase 15：能力管理命令优先，安装类操作只创建请求。
      const capability = await tryCapabilityCommand({
        wiring,
        content: input.content,
        userId: input.userId,
        conversationId: input.conversationId,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      })
      if (capability) return loopToTurn(capability, "command")
      // Butler rules win: commands that are now routed (e.g. /验) must not be
      // intercepted by the legacy channel command handler. 记忆命令例外：
      // 它们必须落到 wechat-memory-commands，才能走 candidate → /确认记忆。
      if (
        !CHANNEL_MEMORY_COMMAND.test(input.content.trim()) &&
        matchButlerRule({ content: input.content }) !== null
      ) {
        return null
      }
      const command = await tryWechatInboundCommand({
        wiring,
        fromUserId: input.userId,
        content: input.content,
        conversationId: input.conversationId,
        env,
        mcpBundle: wiring.mcp,
      })
      if (command) return loopToTurn(command, "command")
      const shortcut = await resolveWechatShortcut({
        wiring,
        content: input.content,
        fromUserId: input.userId,
        env,
        mcpBundle: wiring.mcp,
      })
      return shortcut ? loopToTurn(shortcut, "shortcut") : null
    })
  let cached: Promise<ButlerAssembly> | null = null
  let cachedVersion: string | null = null

  async function assembly(): Promise<ButlerAssembly> {
    // Phase 15：能力变更（安装/启停/卸载）后必须重建装配。
    // 微信 /set 写盘后配置版本 +1，同样触发重建：模型无需重启即生效。
    // 兼容测试中的部分 Wiring：能力中心缺失时退化为不重建。
    const currentVersion = `${wiring.capabilities?.version ?? 0}:${getConfigVersion()}`
    if (cached === null || cachedVersion !== currentVersion) {
      // 重建（不是进程首启）时跳过中断任务回收，避免误伤在跑的任务。
      const rebuilding = cached !== null
      cachedVersion = currentVersion
      const promise = Promise.resolve()
        .then(() =>
          options.createAssembly
            ? options.createAssembly(wiring, env)
            : createButlerAssembly({
                db: wiring.db,
                projects,
                // M2：pi 任务会话落库，/确认 与重启后恢复才能找回同一任务。
                taskSessionStore: new DrizzlePiTaskSessionStore(wiring.db),
                env,
                detachedTasks: detached,
                ...(rebuilding ? { skipTaskRecovery: true } : {}),
                resolveProjectName: (raw) => resolveWechatProjectAlias(raw, env),
                // M3：子任务完成/暂停都要通知；非 detached 的 track(..., false)
                // 不会触发 onSettled，所以这里始终注入。
                onTaskSettled: notifier,
                // 审批恢复后任务结束：补一次主动推送 + WS 事件。
                onApprovalSettled: async (ref) => {
                  await notifier(ref)
                  await appendTaskSettledEvent(
                    wiring,
                    ref.conversationId ?? null,
                    formatTaskSettledNotice(ref),
                  )
                },
                onProcedureSettled: async (ref) => {
                  await advanceProcedureAfterApproval({ wiring, ref })
                },
                ...(options.memory?.butler === undefined
                  ? {}
                  : { butlerMemory: options.memory.butler }),
                ...(options.memory?.task === undefined ? {} : { taskMemory: options.memory.task }),
                extraTools,
                extraTaskTools: (input) => [
                  ...imageTools.taskTools(input),
                  ...speechTools.taskTools(input),
                  ...(videoTools?.taskTools(input) ?? []),
                  ...cacheCleanTools.taskTools(input),
                ],
                preTurn,
                // Phase 1：工具 / 模型失败交给频道层生成问题编号并落库。
                onIncident: async (input) => {
                  const recorded = await wiring.incidentService?.record({
                    stage: input.stage,
                    errorCode: input.errorCode,
                    messageId: input.messageId ?? null,
                    conversationId: input.conversationId,
                    subject: resolveOwnerSubject(env, input.userId),
                    projectId: input.projectId ?? null,
                    ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
                    summary: input.summary,
                    detail: {
                      ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
                      ...(input.parameterKeys === undefined
                        ? {}
                        : { parameterKeys: input.parameterKeys }),
                      reasonCode: input.errorCode,
                    },
                  })
                  return recorded?.incidentId ?? null
                },
                ...(wiring.capabilities === undefined ? {} : { capabilities: wiring.capabilities }),
              }),
        )
        .then(async (assembly) => {
          // Recover the narrow crash window between an idle session save and
          // the relational procedure update. No model/tool turn is replayed.
          // Test seams may build a partial assembly without a runner.
          const stored =
            typeof assembly.runner?.listStored === "function"
              ? await assembly.runner.listStored()
              : []
          await reconcileProcedureTasks({ wiring, records: stored })
          return assembly
        })
        .catch((error: unknown) => {
          // Do not cache failures: a config fix + retry should work.
          if (cached === promise) {
            cached = null
            cachedVersion = null
          }
          throw error
        })
      cached = promise
    }
    return cached
  }

  const recordTaskFailure = createTaskFailureRecorder({
    incidentService: wiring.incidentService,
    resolveSubject: (userId) => resolveOwnerSubject(env, userId ?? ""),
  })

  const notifier = createTaskSettledNotifier<ButlerOwnerRef>({
    approvalNotice: async (taskId) => (await assembly()).butler.approvalNotice(taskId),
    resolveOwner: (conversationId) => owners.get(conversationId),
    push: (input) => push({ owner: input.owner, text: input.text }),
    runtimeStore: wiring.runtimeStore,
    recordFailure: ({ ref, owner }) =>
      recordTaskFailure({ ref, userId: ref.userId ?? owner.address }),
  })

  return {
    assembly,
    rememberOwner(conversationId, owner) {
      owners.set(conversationId, owner)
    },
  }
}

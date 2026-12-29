/**
 * Shared Butler Runtime provider for every channel entry point.
 *
 * Owns the one assembly per process (lazy, failure not cached) and the
 * conversationId -> owner mapping used by detached task notifications.
 */
import { randomUUID } from "node:crypto"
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
import type { PiTaskRunner } from "@butler/runtime/execution/pi-task-runner.js"
import type { KeylessWebSearcher } from "@butler/runtime/web/index.js"
import { createButlerAssembly, type ButlerAssembly } from "./assembly.js"
import { getConfigVersion } from "./config-version.js"
import { appendTaskSettledEvent } from "../task/run-background.js"
import { advanceProcedureAfterApproval, reconcileProcedureTasks } from "../task/run.js"
import { formatTaskSettledNotice } from "./inbound.js"
import { tryCapabilityCommand } from "../project/capability-commands.js"
import { tryMcpCommand } from "../project/mcp-commands.js"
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
import { parseBooleanFlag, resolveOwnerMemorySubject } from "../bootstrap/env-util.js"
import { resolveWechatProjectAlias } from "../wechat/active-project.js"
import { tryWechatInboundCommand } from "../wechat/inbound-commands.js"
import { composeButlerHelp } from "../wechat/command-help.js"
import { resolveWechatShortcut } from "../wechat/intake.js"
import { sendWechatProactiveNotify } from "../wechat/run-notify.js"
import { resolveOwnerSubject } from "../project/tool-boundary-helpers.js"
import { createButlerHooks } from "./butler-hooks.js"
import {
  createMailConfirmHook,
  createMailSendCoordinator,
  type MailSendAuditEvent,
} from "./mail-send.js"
import {
  createDurableMemoryRecord,
  rejectDurableMemory,
} from "@butler/domain/knowledge/durable-memory.js"
import { applyMemoryConfirm } from "../memory/apply-memory-confirm.js"
import { makeDedupChecker } from "../http/owner-routes/memory-dedup.js"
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
  /**
   * Test seam：注入确定性任务层 runner（脚本化 streamFn + 真实 store）。
   * 不传时按 env 构造真实模型与 Drizzle 会话存储。
   */
  readonly taskRunner?: PiTaskRunner
  /** Test seam：替换默认的无 key 浏览器检索（本地 stub smoke 用）。 */
  readonly keylessWebSearch?: KeylessWebSearcher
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
  loop: {
    readonly reply: string
    readonly traces: readonly string[]
    readonly memoryRedaction?: ButlerTurnResult["memoryRedaction"]
  },
  rule: string,
): ButlerTurnResult {
  return {
    reply: loop.reply,
    route: "rule",
    rule,
    traces: loop.traces,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...(loop.memoryRedaction === undefined ? {} : { memoryRedaction: loop.memoryRedaction }),
  }
}

/**
 * 记忆命令必须由渠道处理器接管（写 durable candidate，支持 /确认记忆）。
 * 若被 butler rule 的 remember 抢先，会写入另一套长期记忆，导致 /记住 与
 * /记忆 不同源。
 */
const CHANNEL_MEMORY_COMMAND =
  /^(?:\/(?:记住|纠错|确认记忆|记忆候选|记忆)(?:$|\s)|(?:请?帮我记住|记住)\s*[:：,，])/

/** 记忆命令即使在 rule 命中时也必须落到渠道处理器。 */
function isChannelMemoryCommand(content: string): boolean {
  return CHANNEL_MEMORY_COMMAND.test(content.trim())
}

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
    // M2b：定时任务的 projectId 固定为 "schedule"，只读工具需要工作区。
    schedule: workspaceRoot,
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
  // P20 P2：邮件发送两阶段确认；工具只暂存预览，用户回复「确认发送」由 hook 确定性发送并写审计。
  const mailSendCoordinator = createMailSendCoordinator({
    env,
    ...(wiring.runtimeStore === undefined
      ? {}
      : {
          audit: async (event: MailSendAuditEvent) => {
            await wiring.runtimeStore.appendAuditEvent({
              auditId: randomUUID(),
              runId: null,
              conversationId: event.conversationId,
              action: "mail.send",
              actor: "owner",
              subject: "email_send",
              detail: {
                outcome: event.outcome,
                to: event.to,
                ...(event.cc === undefined ? {} : { cc: event.cc }),
                subject: event.subject,
                ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
                ...(event.reason === undefined ? {} : { reason: event.reason }),
              },
              createdAt: new Date(),
              correlationId: event.conversationId,
            })
          },
        }),
  })
  // P19-C：垃圾检测与审批疲劳作为渠道 hook 注入，runtime 不再写死。
  const hooks = [
    ...createButlerHooks({
      env,
      ...(wiring.runtimeStore === undefined ? {} : { runtimeStore: wiring.runtimeStore }),
    }),
    createMailConfirmHook({ coordinator: mailSendCoordinator }),
  ]
  // P19-E3：`记住：…` 写候选而不是直写长期记忆，回执编号交给 `/确认记忆`。
  const dedup = makeDedupChecker()
  const stageMemory = async (input: {
    readonly userId: string
    readonly text: string
    readonly projectId?: string
    readonly corrects?: boolean
    readonly supersedesId?: string
  }): Promise<
    | { readonly id: string; readonly supersedesId?: string | null }
    | { readonly duplicate: string }
    | { readonly error: string }
    | null
  > => {
    const store = wiring.durableMemoryStore
    if (!store) return null
    const subject = resolveOwnerMemorySubject(env, input.userId)
    let supersedesTarget: string | null = null
    const explicitTarget = input.supersedesId?.trim()
    if (explicitTarget) {
      const rows = await store.listBySubject({ subject, limit: 1000 })
      const target = rows.find(
        (row) =>
          (row.id === explicitTarget || row.id.slice(0, 8) === explicitTarget) &&
          (row.status === "confirmed" || row.status === "candidate"),
      )
      if (!target) return { error: "没有找到要取代的旧记忆，请确认编号是否正确。" }
      if (target.status !== "confirmed") {
        return { error: "只能取代已确认的记忆；候选记忆请直接确认或丢弃。" }
      }
      supersedesTarget = target.id
    }
    const projectNote = input.projectId === undefined ? "wechat" : `project:${input.projectId}`
    const note = input.corrects
      ? `intake:correction;${projectNote.startsWith("project:") ? projectNote : `project:${projectNote}`}`
      : projectNote
    const created = createDurableMemoryRecord({
      subject,
      content: input.text,
      sourceKind: "owner",
      status: "candidate",
      ...(input.corrects ? { memoryKind: "fact" as const } : {}),
      ...(supersedesTarget ? { supersedesMemoryId: supersedesTarget } : {}),
      provenance: { note },
    })
    if (!created.ok) return { error: created.reason }
    const hit = await dedup({
      store,
      subject: created.value.subject,
      content: created.value.content,
      force: undefined,
    })
    if (hit !== null && !(input.corrects === true && hit.status === "confirmed")) {
      return {
        duplicate: `已有相似记忆（${hit.existingMemoryId.slice(0, 8)}，相似度 ${Math.round(
          hit.similarity * 100,
        )}%）`,
      }
    }
    const saved = await store.create(created.value)
    return {
      id: saved.id,
      ...(supersedesTarget ? { supersedesId: supersedesTarget } : {}),
    }
  }
  const reviewMemory = async (input: {
    readonly userId: string
    readonly id: string
    readonly projectId?: string
    readonly action: "confirm" | "reject"
  }) => {
    const store = wiring.durableMemoryStore
    if (!store) return null
    try {
      const subject = resolveOwnerMemorySubject(env, input.userId)
      const token = input.id.trim()
      if (token.length === 0)
        return { ok: false as const, reason: "请提供候选记忆的短编号或完整 id。" }
      const rows = await store.listBySubject({ subject, limit: 1000 })
      const record = rows.find((row) => {
        if (row.id !== token && row.id.slice(0, 8) !== token) return false
        if (input.projectId !== undefined) {
          const note = row.provenance.note ?? ""
          if (note.length > 0 && !note.includes(input.projectId)) return false
        }
        return true
      })
      if (!record) return { ok: false as const, reason: "没有找到对应的待审记忆。" }
      if (input.action === "reject") {
        if (record.status === "rejected" || record.status === "superseded") {
          return { ok: true as const, id: record.id, content: record.content }
        }
        if (record.status !== "candidate") {
          return {
            ok: false as const,
            reason: "已确认记忆不能按候选丢弃，请使用「/忘记 <编号>」。",
          }
        }
        await store.update(rejectDurableMemory(record, Date.now()))
        return { ok: true as const, id: record.id, content: record.content }
      }
      if (record.status !== "candidate") {
        return { ok: false as const, reason: "该记忆不是待确认候选。" }
      }
      const confirmed = await applyMemoryConfirm(store, record)
      if (!confirmed.ok) return { ok: false as const, reason: confirmed.reason }
      return {
        ok: true as const,
        id: confirmed.confirmed.id,
        supersededId: confirmed.supersededId,
      }
    } catch (error) {
      // eslint-disable-next-line no-console -- memory failures must reach operators
      console.error("[butler-memory] review memory failed:", error)
      return null
    }
  }
  const extraTools =
    options.extraTools ??
    createButlerExtraTools({
      wiring,
      env,
      projects,
      imageTools: imageTools.butlerTools,
      speechTools: speechTools.butlerTools,
      stageMemory,
      reviewMemory,
      mailSendCoordinator,
      ...(options.keylessWebSearch === undefined
        ? {}
        : { keylessWebSearch: options.keylessWebSearch }),
    })
  /**
   * A4：preTurn 的判定顺序显式化。
   *
   * handled = 本阶段直接出站（不再进 rule / agent）；
   * stop    = 本阶段判定“该由 ButlerRuntime 的 rule 层处理”，直接返回 null；
   * null    = 本阶段不命中，继续下一阶段。
   */
  type PreTurnOutcome =
    { readonly kind: "handled"; readonly result: ButlerTurnResult } | { readonly kind: "stop" }

  interface PreTurnStage {
    readonly id: string
    run(input: ButlerTurnInput): Promise<PreTurnOutcome | null>
  }

  const preTurnStages: readonly PreTurnStage[] = [
    {
      // A5：/help 由 rule 命令表 + 渠道命令表合成；rule 层保留兜底文案，
      // 直接调用 ButlerRuntime（无 preTurn）时仍可命中。
      id: "help-command",
      async run(input) {
        const rule = matchButlerRule({ content: input.content })
        if (rule?.kind !== "reply" || rule.name !== "help") return null
        return {
          kind: "handled",
          result: loopToTurn({ reply: composeButlerHelp(), traces: ["help:composed"] }, "help"),
        }
      },
    },
    {
      id: "capability-command",
      async run(input) {
        // Phase 15：能力管理命令优先，安装类操作只创建请求。
        const capability = await tryCapabilityCommand({
          wiring,
          content: input.content,
          userId: input.userId,
          conversationId: input.conversationId,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        })
        return capability === null
          ? null
          : { kind: "handled", result: loopToTurn(capability, "command") }
      },
    },
    {
      id: "mcp-command",
      async run(input) {
        // 通用 MCP 配置：/mcp 命令与 /能力 共用能力中心，写操作只创建待确认请求。
        const mcp = await tryMcpCommand({
          wiring,
          content: input.content,
          userId: input.userId,
          conversationId: input.conversationId,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        })
        return mcp === null ? null : { kind: "handled", result: loopToTurn(mcp, "command") }
      },
    },
    {
      // Butler rules win: commands that are now routed (e.g. /验) must not be
      // intercepted by the legacy channel command handler. 记忆命令例外：
      // 它们必须落到 wechat-memory-commands，才能走 candidate → /确认记忆。
      id: "butler-rule",
      async run(input) {
        if (isChannelMemoryCommand(input.content)) return null
        return matchButlerRule({ content: input.content }) === null ? null : { kind: "stop" }
      },
    },
    {
      id: "channel-command",
      async run(input) {
        const command = await tryWechatInboundCommand({
          wiring,
          fromUserId: input.userId,
          content: input.content,
          conversationId: input.conversationId,
          env,
          mcpBundle: wiring.mcp,
        })
        return command === null ? null : { kind: "handled", result: loopToTurn(command, "command") }
      },
    },
    {
      id: "wechat-shortcut",
      async run(input) {
        const shortcut = await resolveWechatShortcut({
          wiring,
          content: input.content,
          fromUserId: input.userId,
          env,
          mcpBundle: wiring.mcp,
        })
        return shortcut === null
          ? null
          : { kind: "handled", result: loopToTurn(shortcut, "shortcut") }
      },
    },
  ]

  const preTurn =
    options.preTurn ??
    (async (input: ButlerTurnInput): Promise<ButlerTurnResult | null> => {
      for (const stage of preTurnStages) {
        const outcome = await stage.run(input)
        if (outcome === null) continue
        return outcome.kind === "handled" ? outcome.result : null
      }
      return null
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
                ...(wiring.butlerSessionStore === undefined
                  ? {}
                  : { sessionStore: wiring.butlerSessionStore }),
                projects,
                // M2：pi 任务会话落库，/确认 与重启后恢复才能找回同一任务。
                taskSessionStore: new DrizzlePiTaskSessionStore(wiring.db),
                env,
                detachedTasks: detached,
                ...(options.taskRunner === undefined ? {} : { taskRunner: options.taskRunner }),
                ...(rebuilding ? { skipTaskRecovery: true } : {}),
                resolveProjectName: (raw) => resolveWechatProjectAlias(raw, env),
                // M3：子任务完成/暂停都要通知；非 detached 的 track(..., false)
                // 不会触发 onSettled，所以这里始终注入。
                onTaskSettled: notifier,
                // 审批恢复后任务结束：只补 WS 事件；用户回复本身已带完整结果，
                // 不再额外主动推送，避免重复通知与「已精简 + 全文」双发。
                onApprovalSettled: async (ref) => {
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
                hooks,
                stageMemory,
                // E3：同一会话 10 分钟内不重复投影记忆。
                summaryMinIntervalMs: 600_000,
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

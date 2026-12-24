/**
 * ButlerTaskPort -> PiTaskRunner adapter.
 *
 * The butler runtime only sees `ButlerTaskPort`. This adapter owns the
 * pi-specific details: task ids, project cwd resolution, turn/session status
 * and approval forwarding.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  ButlerTaskAdmissionError,
  DEFAULT_MAX_CONCURRENT_TASKS,
  type ButlerTaskApprovalOutcome,
  type ButlerTaskOutcome,
  type ButlerTaskPort,
  type ButlerTaskRef,
} from "@butler/ports/core/butler-task.js"
import type { PiTaskSessionRecord } from "@butler/ports/core/pi-task-session.js"
import type { PiTaskRunner } from "../execution/pi-task-runner.js"
import { buildRepoMap } from "../execution/repo-map.js"
import { DEFAULT_PI_TASK_SYSTEM_PROMPT } from "../execution/pi-task-prompt.js"
import { buildApprovalPreview } from "./approval-preview.js"

export interface PiTaskPortAdapterOptions {
  /** Project id -> workspace directory. */
  readonly resolveCwd: (projectId: string) => string | Promise<string>
  readonly newTaskId?: (projectId: string) => string
  readonly timeoutMs?: number
  /**
   * Injects a compact repository outline (paths + a few symbols) into the task
   * system prompt. Default on; set false to save tokens on huge repos.
   */
  readonly repoMap?: boolean
  readonly repoMapMaxChars?: number
  /** Base system prompt used when a repo map is injected. */
  readonly systemPrompt?: string
  /**
   * `false` (default) waits for the first turn, so the butler can report the
   * outcome. `true` returns as soon as the turn is running; the owner polls
   * `/status` for the result.
   */
  readonly detached?: boolean
  /**
   * Detached-only: called once per settled turn with the latest ref, so the
   * composition root can push an approval prompt or completion notice.
   */
  readonly onSettled?: (ref: ButlerTaskRef) => void | Promise<void>
  /**
   * Cross-project concurrency budget for admitted tasks. Defaults to 2; a
   * start beyond it is rejected with `ButlerTaskAdmissionError`.
   */
  readonly maxConcurrentTasks?: number
  readonly logger?: { warn(message: string, extra?: unknown): void }
}

export interface PiTaskPortAdapter extends ButlerTaskPort {
  /** Resolves once every detached/inline turn started by this adapter settles. */
  idle(): Promise<void>
}

/** P21 G3：每个父任务最多委派的子任务数（含已完成/在跑），先硬编码。 */
const MAX_SUBAGENTS_PER_PARENT = 3

function defaultTaskId(): string {
  return `task-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
}

/** Stable task id for one inbound message: retries land on the same task. */
export function idempotentTaskId(idempotencyKey: string): string {
  const digest = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 20)
  return `task-${digest}`
}

/** Owner constraints belong to every turn of the task, not just the first. */
function composePrompt(goal: string, constraints: readonly string[] | undefined): string {
  const items = constraints?.map((item) => item.trim()).filter((item) => item.length > 0) ?? []
  if (items.length === 0) return goal
  return `${goal}\n\n约束：\n${items.map((item) => `- ${item}`).join("\n")}`
}

/**
 * P20 执行模式 → 任务层能力白名单。
 *
 * `plan` / `read_only` 只给只读能力（read/grep/find/ls），任务层工具集按
 * `capabilities` 过滤，写文件与 bash 都不会出现；`execute` 返回 undefined
 * 表示沿用默认全量工具。
 */
const MODE_CAPABILITIES: Readonly<Record<string, readonly string[] | undefined>> = {
  plan: ["general", "read_file"],
  read_only: ["general", "read_file"],
}

const MODE_CONSTRAINTS: Readonly<Record<string, string | undefined>> = {
  plan: "计划模式：只做只读分析并给出方案或清单，不要修改文件、不要运行写命令；等主人确认后再执行。",
  read_only: "只读模式：只允许读取与分析，禁止写入、编辑和运行命令。",
}

function modeConstraints(
  mode: string | undefined,
  constraints: readonly string[] | undefined,
): readonly string[] | undefined {
  const extra = mode === undefined ? undefined : MODE_CONSTRAINTS[mode]
  if (extra === undefined) return constraints
  return [...(constraints ?? []), extra]
}

function outcomeOf(record: PiTaskSessionRecord): ButlerTaskOutcome {
  if (record.status === "running") return "progress"
  if (record.status === "paused") return "blocked"
  if (record.status === "failed") return "failed"
  if (record.status === "closed") return "dropped"
  // P21 G4：取消回 idle，用 lastTurn 标记区分普通完成，仍映射 dropped。
  if (record.snapshot.lastTurn === "cancelled") return "dropped"
  return record.snapshot.lastReply?.trim() ? "ready" : "waiting"
}

function redactWorkspacePath(text: string | undefined, cwd: string): string | undefined {
  if (text === undefined || cwd.length === 0) return text
  return text.split(cwd).join("项目目录")
}

/** Owner-facing paths stay relative to the project root. */
function relativeChangedFiles(
  files: readonly string[] | undefined,
  cwd: string,
): readonly string[] {
  if (files === undefined || files.length === 0) return []
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`
  const relative = files.map((file) => (file.startsWith(prefix) ? file.slice(prefix.length) : file))
  return [...new Set(relative.filter((file) => file.length > 0))]
}

function toRef(record: PiTaskSessionRecord): ButlerTaskRef {
  const pending = record.pendingStep
  const lastReply = redactWorkspacePath(record.snapshot.lastReply, record.cwd)
  const lastError = redactWorkspacePath(record.snapshot.lastError, record.cwd)
  const changedFiles = relativeChangedFiles(record.snapshot.changedFiles, record.cwd)
  const preview =
    pending === null
      ? undefined
      : buildApprovalPreview({
          toolName: pending.toolName,
          args: pending.args,
          cwd: record.cwd,
        })
  return {
    taskId: record.taskId,
    projectId: record.projectId,
    status: record.status,
    outcome: outcomeOf(record),
    ...(record.snapshot.summary === undefined ? {} : { summary: record.snapshot.summary }),
    ...(record.snapshot.conversationId === undefined
      ? {}
      : { conversationId: record.snapshot.conversationId }),
    ...(record.snapshot.userId === undefined ? {} : { userId: record.snapshot.userId }),
    ...(record.snapshot.procedureAdvance === undefined
      ? {}
      : { procedureAdvance: record.snapshot.procedureAdvance }),
    ...(lastReply === undefined ? {} : { lastReply }),
    ...(lastError === undefined ? {} : { error: lastError }),
    ...(changedFiles.length === 0 ? {} : { changedFiles }),
    ...(record.snapshot.lastTrace === undefined || record.snapshot.lastTrace.length === 0
      ? {}
      : { lastTrace: record.snapshot.lastTrace }),
    ...(record.snapshot.tests === undefined ? {} : { tests: record.snapshot.tests }),
    ...(pending === null
      ? {}
      : {
          pending: {
            toolName: pending.toolName,
            reason: pending.reason,
            requestedAt: pending.requestedAt,
            ...(preview === undefined ? {} : { preview }),
          },
        }),
  }
}

export function createPiTaskPortAdapter(
  runner: PiTaskRunner,
  options: PiTaskPortAdapterOptions,
): PiTaskPortAdapter {
  const newTaskId = options.newTaskId ?? defaultTaskId
  const inFlight = new Set<string>()
  const pending = new Set<Promise<unknown>>()
  const logger = options.logger ?? {
    warn: (message, extra) => {
      // eslint-disable-next-line no-console -- operator-facing warning
      console.warn(message, extra ?? "")
    },
  }
  const maxConcurrent = Math.max(1, options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS)
  /** projectId -> task holding the project's single turn slot. */
  const activeProjects = new Map<string, string>()
  /** taskId -> projectId for tasks that reserved a slot; drives release. */
  const reservations = new Map<string, string>()

  /**
   * Synchronous admission: the checks and writes happen in one turn of the
   * event loop, so two near-simultaneous starts cannot both pass. Returns
   * false when this task already holds a reservation (duplicate start).
   */
  const admit = (projectId: string, taskId: string): boolean => {
    if (reservations.has(taskId)) return false
    const holder = activeProjects.get(projectId)
    if (holder !== undefined) {
      throw new ButlerTaskAdmissionError("project-busy", projectId, holder)
    }
    if (reservations.size >= maxConcurrent) {
      throw new ButlerTaskAdmissionError("global-limit", projectId)
    }
    activeProjects.set(projectId, taskId)
    reservations.set(taskId, projectId)
    return true
  }

  const release = (taskId: string): void => {
    const projectId = reservations.get(taskId)
    if (projectId === undefined) return
    reservations.delete(taskId)
    if (activeProjects.get(projectId) === taskId) activeProjects.delete(projectId)
  }

  const track = (taskId: string, run: Promise<unknown>, notify: boolean): Promise<unknown> => {
    inFlight.add(taskId)
    const settled = run
      .catch((error) => {
        logger.warn(`[butler-task] ${taskId} turn failed`, error)
      })
      .finally(() => {
        inFlight.delete(taskId)
        release(taskId)
        pending.delete(settled)
      })
    pending.add(settled)

    const onSettled = options.onSettled
    if (notify && onSettled) {
      // Notifications must not delay or break the run; idle() still waits.
      const notified = settled
        .then(async () => {
          const record = await runner.load(taskId)
          if (record) await onSettled(toRef(record))
        })
        .catch((error) => {
          logger.warn(`[butler-task] ${taskId} settle hook failed`, error)
        })
        .finally(() => {
          pending.delete(notified)
        })
      pending.add(notified)
    }
    return settled
  }

  const turnOptions = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }
  const repoMaps = new Map<string, { text: string; expiresAt: number }>()
  const REPO_MAP_TTL_MS = 300_000

  const repoMapFor = async (cwd: string): Promise<string> => {
    if (options.repoMap === false) return ""
    const cached = repoMaps.get(cwd)
    if (cached && cached.expiresAt > Date.now()) return cached.text
    try {
      const text = await buildRepoMap(cwd, {
        ...(options.repoMapMaxChars === undefined ? {} : { maxChars: options.repoMapMaxChars }),
      })
      repoMaps.set(cwd, { text, expiresAt: Date.now() + REPO_MAP_TTL_MS })
      return text
    } catch (error) {
      logger.warn(`[butler-task] repo map failed for ${cwd}`, error)
      return ""
    }
  }

  const statusOf = async (taskId: string): Promise<ButlerTaskRef | null> => {
    const record = await runner.load(taskId)
    if (!record) return null
    return inFlight.has(taskId) ? { ...toRef(record), status: "running" } : toRef(record)
  }

  // M3：子代理归任务层。子任务作为独立 pi 会话异步执行，完成后经 onSettled
  // 走统一呈现出口；管家层不再创建 child run / outbox。
  runner.setDelegationHandler?.(async ({ parent, task, capabilities }) => {
    if (parent.snapshot.parentTaskId !== undefined) {
      throw new Error("子任务不能再委派子任务")
    }
    const children = (await runner.listStored()).filter(
      (record) => record.snapshot.parentTaskId === parent.taskId,
    )
    if (children.length >= MAX_SUBAGENTS_PER_PARENT) {
      throw new Error(`子任务数量已达上限（最多 ${MAX_SUBAGENTS_PER_PARENT} 个）`)
    }
    const childId = `${parent.taskId}-sub-${randomUUID().slice(0, 8)}`
    const repoMap = await repoMapFor(parent.cwd)
    const basePrompt = options.systemPrompt ?? DEFAULT_PI_TASK_SYSTEM_PROMPT
    const systemPrompt = `${basePrompt}\n\n你是任务层子代理，只完成父任务委派的子任务；完成后给出结论。${
      repoMap.length === 0 ? "" : `\n\n${repoMap}`
    }`
    const record = await runner.open({
      taskId: childId,
      projectId: parent.projectId,
      cwd: parent.cwd,
      summary: task,
      ...(parent.snapshot.conversationId === undefined
        ? {}
        : { conversationId: parent.snapshot.conversationId }),
      ...(parent.snapshot.userId === undefined ? {} : { userId: parent.snapshot.userId }),
      parentTaskId: parent.taskId,
      ...(capabilities === undefined ? {} : { capabilities }),
      systemPrompt,
    })
    const run = runner.start(childId, task, turnOptions)
    // 子任务排队等父轮次释放全局锁后再跑，不阻塞父任务的工具返回。
    void track(childId, run, true)
    return { taskId: record.taskId, output: `已委派子任务 ${record.taskId}，完成后会通知你。` }
  })

  return {
    async start(input): Promise<ButlerTaskRef> {
      const detached = input.detached ?? options.detached === true
      const notify = input.notify ?? true
      const taskId =
        input.taskId ??
        (input.idempotencyKey === undefined
          ? newTaskId(input.projectId)
          : idempotentTaskId(input.idempotencyKey))

      // Duplicate / near-simultaneous start of a task already admitted: report
      // the in-progress task instead of running it twice.
      if (reservations.has(taskId)) {
        return (
          (await statusOf(taskId)) ?? {
            taskId,
            projectId: input.projectId,
            status: "running",
            outcome: "progress",
            summary: input.goal,
            ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
            ...(input.userId === undefined ? {} : { userId: input.userId }),
          }
        )
      }

      const existing = await runner.load(taskId)
      if (existing) {
        // Same inbound message: return the existing task instead of re-running.
        if (input.idempotencyKey !== undefined && input.taskId === undefined) {
          return (await statusOf(taskId)) ?? toRef(existing)
        }
        if (inFlight.has(taskId)) {
          return (await statusOf(taskId)) ?? { ...toRef(existing), status: "running" }
        }
        // 已暂停的任务不能被 start 覆盖：审批必须显式走 approve()。
        if (existing.status === "paused" && existing.pendingStep !== null) {
          return (await statusOf(taskId)) ?? toRef(existing)
        }
        if (existing.status === "closed") {
          return (await statusOf(taskId)) ?? toRef(existing)
        }
        if (!admit(existing.projectId, taskId)) {
          return (await statusOf(taskId)) ?? { ...toRef(existing), status: "running" }
        }
        try {
          await runner.updateHostBinding(taskId, {
            ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
            ...(input.userId === undefined ? {} : { userId: input.userId }),
            ...(input.procedureAdvance === undefined
              ? {}
              : { procedureAdvance: input.procedureAdvance }),
          })
          const run = runner.start(
            taskId,
            composePrompt(
              input.goal,
              modeConstraints(input.mode, input.constraints ?? existing.snapshot.constraints),
            ),
            turnOptions,
          )
          if (detached) {
            void track(taskId, run, notify)
            return { ...((await statusOf(taskId)) ?? toRef(existing)), status: "running" }
          }
          await track(taskId, run, false)
          return (await statusOf(taskId)) ?? { ...toRef(existing), status: "failed" }
        } catch (error) {
          release(taskId)
          throw error
        }
      }

      const cwd = await options.resolveCwd(input.projectId)
      const repoMap = await repoMapFor(cwd)
      // Admit before opening the session, so a rejected start leaves no task.
      if (!admit(input.projectId, taskId)) {
        return (
          (await statusOf(taskId)) ?? {
            taskId,
            projectId: input.projectId,
            status: "running",
            outcome: "progress",
            summary: input.goal,
            ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
            ...(input.userId === undefined ? {} : { userId: input.userId }),
          }
        )
      }
      try {
        const modeCapabilities =
          input.mode === undefined ? undefined : MODE_CAPABILITIES[input.mode]
        const constraints = modeConstraints(input.mode, input.constraints)
        const record = await runner.open({
          taskId,
          projectId: input.projectId,
          cwd,
          summary: input.goal,
          ...(constraints === undefined ? {} : { constraints }),
          ...(modeCapabilities === undefined ? {} : { capabilities: modeCapabilities }),
          ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
          ...(input.userId === undefined ? {} : { userId: input.userId }),
          ...(input.procedureAdvance === undefined
            ? {}
            : { procedureAdvance: input.procedureAdvance }),
          ...(repoMap.length === 0
            ? {}
            : {
                systemPrompt: `${options.systemPrompt ?? DEFAULT_PI_TASK_SYSTEM_PROMPT}\n\n${repoMap}`,
              }),
        })

        const run = runner.start(taskId, composePrompt(input.goal, constraints), turnOptions)
        if (detached) {
          void track(taskId, run, notify)
          return { ...toRef(record), status: "running" }
        }

        await track(taskId, run, false)
        return (await statusOf(taskId)) ?? { ...toRef(record), status: "failed" }
      } catch (error) {
        release(taskId)
        throw error
      }
    },

    status: statusOf,

    async list(projectId): Promise<readonly ButlerTaskRef[]> {
      const refs = (await runner.listStored()).map((record) => {
        const ref = toRef(record)
        return inFlight.has(ref.taskId) ? { ...ref, status: "running" as const } : ref
      })
      return projectId === undefined ? refs : refs.filter((ref) => ref.projectId === projectId)
    },

    async approve(taskId, approved): Promise<ButlerTaskRef | null> {
      const record = await runner.load(taskId)
      if (!record) return null
      if (record.status !== "paused" || record.pendingStep === null) {
        // Already handled, soft-paused (no pending approval step), or not
        // awaiting approval: report explicitly so the butler does not claim a
        // second execution. Callers tell soft pause by status + absent pending.
        return { ...toRef(record), approvalOutcome: "duplicate" }
      }
      if (!admit(record.projectId, taskId)) {
        return { ...((await statusOf(taskId)) ?? toRef(record)), approvalOutcome: "duplicate" }
      }
      let approvalOutcome: ButlerTaskApprovalOutcome = approved ? "approved" : "denied"
      try {
        const run = runner.resume(taskId, { approved }).then((result) => {
          if (result.traces.includes("approval:expired")) approvalOutcome = "expired"
          else if (result.traces.includes("approval:duplicate")) approvalOutcome = "duplicate"
        })
        // detached 模式下「确认」改走后台续跑（与 start / continue / retry 一致）：
        // 避免最后一步跑 build/test 超过渠道 HTTP 超时导致丢回复；后续暂停或终态由
        // onSettled 主动推送。「拒绝」不调模型、瞬间落 closed，保持同步返回。
        if (options.detached === true && approved) {
          void track(taskId, run, true)
          const { pending: _pending, ...rest } = toRef(record)
          return { ...rest, status: "running", approvalOutcome: "approved" }
        }
        await track(taskId, run, false)
        const ref = (await statusOf(taskId)) ?? toRef(record)
        return { ...ref, approvalOutcome }
      } catch (error) {
        release(taskId)
        throw error
      }
    },

    async continue(taskId, goal, constraints): Promise<ButlerTaskRef | null> {
      const record = await runner.load(taskId)
      if (!record) return null
      if (inFlight.has(taskId)) return statusOf(taskId)
      // Paused tasks must be approved/retried explicitly; a follow-up must not
      // bypass the pending approval gate.
      if (record.status === "paused" || record.status === "closed") return toRef(record)
      if (!admit(record.projectId, taskId)) return statusOf(taskId) ?? toRef(record)
      const merged = [...(record.snapshot.constraints ?? []), ...(constraints ?? [])]
      const effective = merged.length === 0 ? undefined : merged
      try {
        const run = runner.start(taskId, composePrompt(goal, effective), turnOptions)
        if (options.detached === true) {
          void track(taskId, run, true)
          return { ...((await statusOf(taskId)) ?? toRef(record)), status: "running" }
        }
        await track(taskId, run, false)
        return (await statusOf(taskId)) ?? toRef(record)
      } catch (error) {
        release(taskId)
        throw error
      }
    },

    /**
     * Re-runs a stopped task. A task paused on a step is reported as-is:
     * retry must not silently approve a pending write.
     */
    async retry(taskId): Promise<ButlerTaskRef | null> {
      const record = await runner.load(taskId)
      if (!record) return null
      if (inFlight.has(taskId)) return statusOf(taskId)
      if (record.status === "paused" && record.pendingStep !== null) return statusOf(taskId)
      if (!admit(record.projectId, taskId)) return statusOf(taskId) ?? toRef(record)

      try {
        let run: Promise<unknown>
        if (record.status === "paused") {
          run = runner.resume(taskId, { approved: true })
        } else {
          const goal = record.snapshot.summary?.trim()
          if (!goal) {
            release(taskId)
            return null
          }
          run = runner.start(taskId, composePrompt(goal, record.snapshot.constraints), turnOptions)
        }
        if (options.detached === true) {
          void track(taskId, run, true)
          return { ...((await statusOf(taskId)) ?? toRef(record)), status: "running" }
        }
        await track(taskId, run, false)
        return (await statusOf(taskId)) ?? toRef(record)
      } catch (error) {
        release(taskId)
        throw error
      }
    },

    /**
     * P21 G4：取消任务。中止当前轮次回 `idle`（outcome `dropped`），保留转录，
     * 可 /continue 或 /retry。`close` 仍是管理性删除，二者语义分开。
     */
    async cancel(taskId): Promise<ButlerTaskRef | null> {
      const record = await runner.load(taskId)
      if (!record) return null
      if (record.status === "closed") return toRef(record)
      await runner.cancel(taskId, "用户取消任务")
      return (await statusOf(taskId)) ?? toRef(record)
    },

    async idle(): Promise<void> {
      await Promise.allSettled([...pending])
    },
  }
}

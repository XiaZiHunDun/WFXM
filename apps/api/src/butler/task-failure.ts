import { ERROR_CODES, resolveErrorCode } from "@butler/domain/observability/error-codes.js"
import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"
import type { IncidentService } from "../observability/incident-service.js"
import type { TaskFailureNotice } from "./inbound.js"

/**
 * 任务层失败统一入口：落一条 `stage=task` 的 incident，并返回 owner-safe
 * 原因与编号。原始异常只用于推导错误码，绝不进入通知或数据库 detail。
 */
export function createTaskFailureRecorder(args: {
  readonly incidentService?: IncidentService | null
  readonly resolveSubject: (userId: string | undefined) => string
  readonly logger?: { warn(message: string, extra?: unknown): void }
}): (input: {
  readonly ref: ButlerTaskRef
  readonly userId?: string
}) => Promise<TaskFailureNotice | null> {
  const logger = args.logger ?? {
    warn: (message: string, extra?: unknown) => {
      // eslint-disable-next-line no-console -- operator-facing warning
      console.warn(message, extra ?? "")
    },
  }

  return async ({ ref, userId }) => {
    const errorCode = resolveErrorCode(ref.error)
    const title = ERROR_CODES[errorCode].title
    const fallback: TaskFailureNotice = { reason: `${title}，请稍后重试` }

    if (args.incidentService === undefined || args.incidentService === null) {
      return fallback
    }

    try {
      const statusMatch = /\b([45]\d{2})\b/.exec(ref.error ?? "")
      const recorded = await args.incidentService.record({
        stage: "task",
        errorCode,
        taskId: ref.taskId,
        projectId: ref.projectId,
        conversationId: ref.conversationId ?? null,
        subject: args.resolveSubject(userId),
        summary: `任务执行失败：${title}`,
        detail: {
          reasonCode: errorCode,
          ...(statusMatch === null ? {} : { statusCode: Number(statusMatch[1]) }),
        },
      })
      return {
        incidentId: recorded.incidentId,
        reason: `${title}，可凭问题编号定位`,
      }
    } catch (error) {
      logger.warn(`[incident] ${ref.taskId} task-failure record failed`, error)
      return fallback
    }
  }
}

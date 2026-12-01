import type { ButlerTaskRef } from "@butler/ports/core/butler-task.js"

/**
 * P13-C：管家转发任务审批后的统一结果。
 * 卡片按钮与文字「确认/拒绝」都必须映射到同一组状态。
 */
export type ButlerApprovalResultKind =
  "approved" | "denied" | "expired" | "duplicate" | "not-found" | "forbidden" | "error"

export interface ButlerApprovalResult {
  readonly kind: ButlerApprovalResultKind
  readonly task?: ButlerTaskRef
  readonly reply: string
}

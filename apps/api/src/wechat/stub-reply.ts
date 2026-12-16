/**
 * 审批恢复等旧路径使用的占位文案。
 *
 * 生产对话入口已收敛到 `ButlerRuntime`，这里只为「没有模型输出但必须回一句」
 * 的场景提供稳定的中文答复。
 */

/**
 * 没拿到模型输出时的兜底回复，保证调用方总能拿到 `reply`。
 */
export function stubReply(_content: string, _fromUserId: string, _projectId: string): string {
  // D60 T2.1 (audit #3 F-02): 不回显原始 fromUserId / projectId，也不使用
  // 「MVP stub reply」这类内部说法；主人只需要知道消息已收到。
  return "已收到，正在处理中。"
}

export const ERROR_FALLBACK =
  /模型调用失败|模型暂时不可用|服务暂时不可用|AI 服务.*失败|处理失败.*模型|请求超时.*请重试/

export function cleanText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

export function isErrorFallback(value) {
  return ERROR_FALLBACK.test(String(value ?? ""))
}

export function replyIsUsable(reply) {
  return (
    reply !== null &&
    reply !== undefined &&
    reply.timedOut !== true &&
    String(reply.text ?? "").trim().length > 0 &&
    !isErrorFallback(reply.text)
  )
}

export function includesAll(text, needles) {
  const haystack = String(text ?? "")
  return needles.every((needle) => haystack.includes(needle))
}

/**
 * 判断回复是否明确表示“已无剩余提醒”。
 * 允许出现“交房租”等实体词，只要语境是已取消/已删除，而不是仍在列出待提醒项。
 */
export function noRemainingReminderReply(value) {
  const text = String(value ?? "")
  const noLeft = /(?:没有|暂无|无)[^。\n]{0,8}提醒|0\s*条|已经?没有提醒/.test(text)
  const activeReminder =
    /(?:还有|仍有|还剩)[^。\n]{0,12}(?:提醒|交房租)/.test(text) ||
    /^\s*(?:[-*•]|\d+[.、)])\s*[^\n]*(?:交房租|提醒)/m.test(text) ||
    /(?:^|[^0-9])[1-9]\s*条/.test(text)
  const mentionedInCanceledContext =
    !text.includes("交房租") ||
    /(?:交房租[^。\n]{0,20}(?:已?取消|已?删|没有了))|(?:(?:已?取消|已?删)[^。\n]{0,20}交房租)/.test(
      text,
    )
  return noLeft && !activeReminder && mentionedInCanceledContext
}

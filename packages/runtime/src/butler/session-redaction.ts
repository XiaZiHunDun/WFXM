/** 会话历史脱敏匹配辅助：用于 `/忘记` 时定位并移除相关轮次。 */
export function normalizeSessionMatchText(text: string): string {
  return text.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase()
}

const SESSION_MATCH_SEGMENT_CHARS = 6

/** 消息与记忆内容共享足够长的连续片段即可判定为同一事实（覆盖复述/改写）。 */
export function sharesDistinctiveSessionSegment(message: string, content: string): boolean {
  if (message.length < 4 || content.length < 4) return false
  const width = Math.min(SESSION_MATCH_SEGMENT_CHARS, content.length)
  if (message.length < width) return false
  for (let index = 0; index + width <= content.length; index += 1) {
    if (message.includes(content.slice(index, index + width))) return true
  }
  return false
}

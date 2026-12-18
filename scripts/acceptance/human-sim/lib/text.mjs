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

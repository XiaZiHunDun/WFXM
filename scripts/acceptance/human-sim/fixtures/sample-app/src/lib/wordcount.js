export function countWords(text) {
  if (typeof text !== "string" || text.length === 0) return 0
  const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []
  const rest = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ")
  const latin = rest.match(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g) ?? []
  return cjk.length + latin.length
}

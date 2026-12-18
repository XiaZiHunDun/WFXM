import { appendFileSync } from "node:fs"
import { sleep } from "./process.mjs"

export function parseJudgeContent(content) {
  const trimmed = String(content ?? "").trim()
  if (trimmed === "") return null
  const match = trimmed.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0])
    if (typeof parsed?.pass !== "boolean") return null
    return { pass: parsed.pass === true, reason: String(parsed.reason ?? "") }
  } catch {
    return null
  }
}

export function createJudge({ url, model, apiKey, logFile, log, onCall }) {
  async function judge(input, actual, rubric) {
    const body = {
      model,
      temperature: 0,
      max_tokens: 1500,
      messages: [
        {
          role: "system",
          content:
            '你是严格但公允的验收评审。只输出一个 JSON 对象，格式 {"pass": true/false, "reason": "简要中文理由"}，不要输出其他文字。按 rubric 判定，允许同义改写，不要求逐字匹配。',
        },
        {
          role: "user",
          content: `任务输入：\n${input}\n\n被评审回答：\n${actual}\n\n判定标准（rubric）：\n${rubric}`,
        },
      ],
    }
    let lastError = ""
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const startedAt = Date.now()
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        })
        const raw = await response.text()
        if (!response.ok) throw new Error(`judge http ${response.status}: ${raw.slice(0, 160)}`)
        const parsed = JSON.parse(raw)
        const choice = parsed?.choices?.[0]
        const content = String(choice?.message?.content ?? "").trim()
        if (content === "") {
          throw new Error(`empty content finish=${choice?.finish_reason} rawLen=${raw.length}`)
        }
        const verdict = parseJudgeContent(content)
        if (!verdict) throw new Error(`invalid judge json: ${content.slice(0, 120)}`)
        const out = { ...verdict, ms: Date.now() - startedAt, attempt }
        appendFileSync(
          logFile,
          `${JSON.stringify({
            ts: new Date().toISOString(),
            input: String(input).slice(0, 120),
            actual: String(actual).slice(0, 500),
            rubric: String(rubric).slice(0, 200),
            ...out,
          })}\n`,
        )
        onCall?.()
        return out
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        if (attempt < 3) await sleep(800)
      }
    }
    log?.(`judge error after 3 attempts: ${lastError}`)
    appendFileSync(
      logFile,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        input: String(input).slice(0, 120),
        pass: false,
        reason: `judge error: ${lastError}`,
        ms: 0,
        attempt: 3,
      })}\n`,
    )
    return { pass: false, reason: `judge error: ${lastError}`, ms: 0, attempt: 3 }
  }
  return { judge }
}

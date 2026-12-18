import { join } from "node:path"
import { countTurnTraceLines, readTurnTraceTokens, saveRegressionDescriptor } from "./adaptive.mjs"
import { sleep, getJson, postJson, runCommand } from "./process.mjs"
import { replyIsUsable } from "./text.mjs"
import { extractToolNames } from "./tool-score.mjs"
import { fileHashMap, manifestHashOfDir, manifestOf, walkFiles } from "./fixture.mjs"

export function createHarness({
  config,
  reporter,
  judgeClient,
  mock,
  log,
  tmpDir,
  workspaceRoot,
  fixtureProjectDir,
}) {
  const sessions = new Map()
  const traceLogPath = join(tmpDir, "gateway.log")

  function createSession(userId) {
    async function push(text, extra = {}) {
      return mock.push(text, { from_user_id: userId, ...extra })
    }

    function readNewTurnTraces(sinceCount) {
      const result = readTurnTraceTokens(traceLogPath, userId, sinceCount)
      const traces = result.lines[result.lines.length - 1] ?? []
      return { traces, count: result.count }
    }

    function saveRegression(descriptor) {
      const path = saveRegressionDescriptor(config.outRoot, descriptor)
      log(`REGRESSION-INJECTED ${path}`)
      return path
    }

    async function assistantMessages() {
      return mock.assistantMessages(userId)
    }

    async function askUser(text, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? 180000
      const quietMs = opts.quietMs ?? 1100
      const before = await assistantMessages()
      const beforeIds = new Set(before.map((message) => message.id))
      const confirmed = new Set()
      const seen = new Set()
      const fresh = []
      let firstResponseMs = null
      let taskStarted = false
      const startedAt = Date.now()
      const traceCountBefore = countTurnTraceLines(traceLogPath, userId)
      await push(text, opts.pushExtra ?? {})
      const deadline = startedAt + timeoutMs
      let lastChange = Date.now()
      while (Date.now() < deadline) {
        let all
        try {
          all = await assistantMessages()
        } catch {
          await sleep(300)
          continue
        }
        const newMessages = all.filter(
          (message) => !beforeIds.has(message.id) && !seen.has(message.id),
        )
        for (const message of newMessages) {
          seen.add(message.id)
          fresh.push(message.text ?? "")
          if (firstResponseMs === null) firstResponseMs = Date.now() - startedAt
          lastChange = Date.now()
        }
        const combined = fresh.join("\n")
        if (/已交给任务层|已创建任务|已在后台运行|正在运行|正在跑|任务 task-/.test(combined)) {
          taskStarted = true
        }
        for (const message of newMessages) {
          const content = message.text ?? ""
          const isApproval =
            /【待办待确认】|回复「确认」继续，或「拒绝」取消|任务需要确认：/.test(content) &&
            !/当前没有待确认|没有需要确认|无需确认|已拒绝|已停止/.test(content)
          if (isApproval && !confirmed.has(message.id)) {
            confirmed.add(message.id)
            log(`AUTO-CONFIRM for ${message.id} (user=${userId})`)
            await push("确认")
            await sleep(400)
          }
        }
        if (taskStarted) {
          if (/【任务完成】|【待办完成】|任务完成|已拒绝|已停止|任务失败/.test(combined)) {
            await sleep(600)
            const more = (await assistantMessages()).filter(
              (message) => !beforeIds.has(message.id) && !seen.has(message.id),
            )
            for (const message of more) {
              seen.add(message.id)
              fresh.push(message.text ?? "")
            }
            break
          }
        } else if (fresh.length > 0 && Date.now() - lastChange >= quietMs) {
          break
        }
        await sleep(200)
      }
      const elapsedMs = Date.now() - startedAt
      reporter.addTiming({
        user: userId,
        text: text.slice(0, 60),
        elapsedMs,
        firstResponseMs,
        taskStarted,
      })
      const turnTraces = readNewTurnTraces(traceCountBefore)
      return {
        text: fresh.join("\n"),
        texts: fresh,
        elapsedMs,
        firstResponseMs,
        taskStarted,
        confirms: confirmed.size,
        timedOut: Date.now() >= deadline,
        traces: turnTraces.traces,
        toolNames: extractToolNames(turnTraces.traces),
      }
    }

    async function chat(label, prompt, check, expected, opts = {}) {
      const reply = await askUser(prompt, opts)
      const baseOk = replyIsUsable(reply)
      let checkedOk = true
      let checkError = null
      if (check) {
        try {
          checkedOk = Boolean(check(reply.text))
        } catch (err) {
          checkedOk = false
          checkError = err instanceof Error ? err.message : String(err)
        }
      }
      const ok = baseOk && checkedOk
      const actual = `${reply.text}\n[elapsed=${reply.elapsedMs}ms first=${reply.firstResponseMs}ms confirms=${reply.confirms} timedOut=${reply.timedOut}${checkError ? ` checkError=${checkError}` : ""}]`
      reporter.record(
        label,
        prompt,
        expected ?? (check ? "非空、无错误降级且满足检查" : "非空、无错误降级"),
        actual,
        ok,
        opts.kind ?? "deterministic",
      )
      return reply
    }

    async function recordSemantic(id, input, expected, actual, rubric) {
      reporter.countJudgeCall()
      const verdict = await judgeClient.judge(input, actual, rubric)
      reporter.record(
        id,
        input,
        expected,
        `${actual}\n[语义评审 pass=${verdict.pass} reason=${verdict.reason} ${verdict.ms}ms]`,
        verdict.pass,
        "semantic-judge",
      )
      return verdict
    }

    function conversation() {
      const transcript = []
      async function say(label, prompt, check, expected, opts) {
        const reply = await chat(label, prompt, check, expected, opts)
        transcript.push(`用户：${prompt}\n管家：${reply.text}`)
        return reply
      }
      return { transcript, say }
    }

    return {
      userId,
      push,
      askUser,
      chat,
      recordSemantic,
      conversation,
      record: reporter.record,
      saveRegression,
      log,
      runCmd: runCommand,
      workspaceRoot,
      fixtureProjectDir,
      tmpDir,
      config,
      sendAndCollect: async (text, opts = {}) => {
        const reply = await askUser(text, {
          timeoutMs: opts.timeoutMs ?? 120000,
          quietMs: opts.quietMs ?? 900,
          ...(opts.pushExtra ? { pushExtra: opts.pushExtra } : {}),
        })
        return reply.text ? [reply.text] : []
      },
      getJson: (url, timeoutMs) => getJson(url, timeoutMs),
      postJson: (url, body, timeoutMs) => postJson(url, body, timeoutMs),
      walkFiles,
      fileHashMap,
      manifestHashOfDir,
      manifestOf,
    }
  }

  return {
    session(userId) {
      if (!sessions.has(userId)) sessions.set(userId, createSession(userId))
      return sessions.get(userId)
    },
  }
}

import { join } from "node:path"
import { getJson, postJson, spawnLogged, stopChild, waitFor } from "./process.mjs"

export async function startMock({
  port,
  repoRoot,
  logPath,
  outboxPath,
  activeProjectPath,
  projects,
  defaultUser,
  log,
}) {
  const baseUrl = `http://127.0.0.1:${port}`
  const proc = spawnLogged(
    process.execPath,
    [join(repoRoot, "scripts/cutover/openclaw-mock.mjs")],
    {
      cwd: repoRoot,
      logPath,
      env: {
        ...process.env,
        PORT: String(port),
        OUTBOX_PATH: outboxPath,
        MOCK_FROM_USER: defaultUser,
        MOCK_ACTIVE_PROJECT_FILE: activeProjectPath,
        MOCK_PROJECTS: JSON.stringify(projects),
      },
    },
  )
  const up = await waitFor(async () => (await getJson(`${baseUrl}/health`, 1500)).ok, {
    timeoutMs: 10000,
  })
  if (!up) {
    await stopChild(proc)
    throw new Error(`mock 未启动：\n${proc.tail()}`)
  }

  async function push(text, extra = {}) {
    const response = await postJson(`${baseUrl}/admin/push`, {
      from_user_id: defaultUser,
      content: text,
      ...extra,
    })
    if (!response.ok) {
      throw new Error(`mock push failed ${response.status}: ${JSON.stringify(response.body)}`)
    }
    log(`PUSH ${JSON.stringify(text).slice(0, 180)}`)
    return response.body
  }

  async function timeline() {
    const response = await getJson(`${baseUrl}/admin/timeline`)
    return Array.isArray(response.body?.messages) ? response.body.messages : []
  }

  async function assistantMessages(userId) {
    const messages = await timeline()
    return messages.filter(
      (message) => message.role === "assistant" && (userId === undefined || message.to === userId),
    )
  }

  return {
    port,
    baseUrl,
    proc,
    push,
    timeline,
    assistantMessages,
    stop: () => stopChild(proc),
  }
}

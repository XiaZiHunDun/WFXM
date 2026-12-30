#!/usr/bin/env node
/**
 * 开发任务连续性隔离验收（live-dialog lab + fixture git 仓库）。
 *
 * 覆盖：真实开发任务（读/改/跑测试/审批确认）、审批拒绝不落盘、重启后续接、
 * 窗口内开发事实与长期约束召回、客观工作区文件/测试断言、候选噪音与窗口/摘要边界。
 * 不接触生产仓库、不向生产 3010 发消息；所有文件修改只发生在隔离 lab 的 fixture 工作区。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  assertCondition,
  expandHome,
  getJson,
  listMemories,
  loadBetterSqlite3,
  pushUser,
  readConfigField,
  resolveDialogOptions,
  sayDialog,
  sleep,
  snapshotSqlite,
  startLab,
  stopLab,
  summarizeLatencies,
  timeline,
  validateReplyText,
  waitFor,
  waitLabReady,
  waitPortsFree,
  writeIsolatedConfig,
} from "./harness.mjs"
import {
  runCountWordsTask,
  runDeniedWriteTask,
  runSlugifyTask,
  setupFixtureRepo,
  snapshotFiles,
} from "./dev-support.mjs"

const HELP = `开发任务连续性隔离验收（默认 30 轮，含 2 个真实开发任务 + 1 个审批拒绝）

用法：node scripts/acceptance/live-dialog/dev-dialog.mjs --deploy-dir <dir> [选项]

选项：
  --deploy-dir <dir>     部署目录
  --config <file>        config.yaml（默认 <deploy-dir>/config.yaml）
  --credentials <file>   credentials.yaml（默认 <deploy-dir>/credentials.yaml）
  --source-sqlite <file> 起点 SQLite（默认 config server.sqlitePath）
  --user <id>            模拟 owner（默认 config wechat.ownerId）
  --out <dir>            隔离产物目录（默认 .scratch/dev-dialog）
  --api-port <port>      隔离 HTTP 端口（默认 3380）
  --ws-port <port>       隔离 WS 端口（默认 3381）
  --mock-port <port>     iLink Mock 端口（默认 9980）
  --model-provider <id>  仅隔离配置覆盖 model.plan/exec provider
  --model-model <id>     仅隔离配置覆盖 model.plan/exec model
  --keep                 结束后保留隔离目录（失败始终保留）
  -h, --help             显示帮助`

const argv = process.argv.slice(2)
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(HELP)
  process.exit(0)
}
const say = (info, message, opts = {}) => sayDialog(info, message, { settleMs: 800, ...opts })

const FILLERS = [
  "工作节奏很快时，怎么快速缓一缓？",
  "帮我推荐一部轻松的纪录片吧。",
  "泡一杯热茶再做事，一般有什么好处？",
  "降温天出门一般怎么穿比较合适？",
  "整理书桌最有效的一步是什么？",
  "周末去公园散步，什么时段人少？",
  "有人写东西时总追求一次完美，通常怎么缓解？",
  "简单说说散步和跑步的区别吧。",
  "橘猫为什么看起来总是很胖？",
  "有什么三分钟就能放松的方法吗？",
]

async function main() {
  const { flag, keep, deployDir, configPath, credentialsPath, outRoot, apiPort, wsPort, mockPort } =
    resolveDialogOptions({
      argv,
      appName: "dev-dialog",
      defaultPorts: { api: 3380, ws: 3381, mock: 9980 },
    })
  const modelProvider = flag("model-provider", "")
  const modelModel = flag("model-model", "")
  const userArg = flag("user", "")
  const configText = readFileSync(configPath, "utf8")
  const sourceSqlite = resolve(
    expandHome(
      flag(
        "source-sqlite",
        readConfigField(configText, /^\s*sqlitePath:\s*(.+?)\s*$/m, "server.sqlitePath"),
      ),
    ),
  )
  const user = userArg || readConfigField(configText, /^\s*ownerId:\s*(.+?)\s*$/m, "wechat.ownerId")
  assertCondition(existsSync(sourceSqlite), "config", `找不到 SQLite：${sourceSqlite}`)
  mkdirSync(outRoot, { recursive: true })
  for (const dir of ["lab-1", "lab-2", "data"])
    rmSync(join(outRoot, dir), { recursive: true, force: true })
  mkdirSync(join(outRoot, "data"), { recursive: true })
  const successDb = join(outRoot, "data/v5.sqlite")
  await snapshotSqlite(deployDir, sourceSqlite, successDb)
  const isolatedConfigPath = join(outRoot, "config.yaml")
  writeIsolatedConfig({
    configText,
    sqlitePath: successDb,
    targetPath: isolatedConfigPath,
    modelProvider,
    modelModel,
  })
  if (modelProvider || modelModel) {
    console.log(`[dev-dialog] isolated model override plan/exec -> ${modelProvider}/${modelModel}`)
  }

  const tracker = { turns: 0, latencies: [], lastReplies: [], checks: 0 }
  let lab
  let keepArtifacts = keep
  let workspaceRoot = ""
  const start = async (dir) => {
    lab = startLab({
      deployDir,
      configPath: isolatedConfigPath,
      credentialsPath,
      outRoot: join(outRoot, dir),
      user,
      apiPort,
      wsPort,
      mockPort,
    })
    const info = await waitLabReady(lab)
    const health = await getJson(`${info.apiBaseUrl}/health`)
    assertCondition(health.ok, "health", `health 失败 ${health.status}`)
    return info
  }
  const validateReply = (text, label, requireChinese = true) => {
    validateReplyText(text, label, { history: tracker.lastReplies, requireChinese })
  }
  const turnSay = async (info, content, { label, expect, mustNot = [] } = {}) => {
    tracker.turns += 1
    const reply = await say(info, content)
    validateReply(reply.text, label ?? `turn-${tracker.turns}`)
    if (expect) {
      const ok = typeof expect === "function" ? expect(reply.text) : expect.test(reply.text)
      assertCondition(ok, label ?? `turn-${tracker.turns}`, `断言失败：\n${reply.text}`)
      tracker.checks += 1
    }
    for (const pattern of mustNot) {
      assertCondition(
        !pattern.test(reply.text),
        label ?? `turn-${tracker.turns}`,
        `出现不应有内容：\n${reply.text}`,
      )
    }
    tracker.latencies.push(reply.elapsedMs)
    if (tracker.turns % 5 === 0)
      console.log(
        `[dev-dialog] turn ${tracker.turns} avg=${Math.round(tracker.latencies.reduce((a, b) => a + b, 0) / tracker.latencies.length)}ms`,
      )
    return reply.text
  }

  try {
    let info = await start("lab-1")
    workspaceRoot = join(info.runDir, "ws")
    const { manifest: initialManifest } = setupFixtureRepo(workspaceRoot)
    assertCondition(
      (await listMemories(info, "candidate")).length === 0,
      "baseline",
      "生产快照存在候选，拒绝验收",
    )
    console.log(`[dev-dialog] fixture ready at ${workspaceRoot}`)

    const env = {
      info,
      workspaceRoot,
      timeline: (currentInfo) => timeline(currentInfo),
      pushUser: (currentInfo, text) => pushUser(currentInfo, text),
      sleep,
    }

    // 1-2：长期开发偏好锚点
    const prefReply = await turnSay(
      info,
      "/记住：开发验收偏好是改动前先读相关文件，只做最小修改，不改公开 API。",
      { label: "anchor-create" },
    )
    const idMatch = /[（(]([0-9a-f]{8})[）)]/u.exec(prefReply)
    assertCondition(idMatch, "anchor", `未返回候选编号：\n${prefReply}`)
    await turnSay(info, `/确认记忆 ${idMatch[1]}`, { label: "anchor-confirm" })
    const confirmedAnchor = await waitFor(
      async () => {
        const items = await listMemories(info, "confirmed")
        return items.find((item) => String(item.content ?? "").includes("开发验收偏好")) ?? null
      },
      15000,
      400,
    )
    assertCondition(confirmedAnchor, "anchor", "长期开发偏好未 confirmed")

    // 3：真实开发任务 1（slugify 修复，审批确认）
    tracker.turns += 1
    const slugifyResult = await runSlugifyTask(env, initialManifest)
    validateReply(slugifyResult.text, "slugify-task")
    tracker.checks += 1
    console.log(
      `[dev-dialog] slugify task PASS approvals=${slugifyResult.approvals.length} elapsed=${slugifyResult.elapsedMs}ms`,
    )

    await turnSay(info, "刚才那个修复改了哪些文件？", {
      label: "recall-changed-files",
      expect: /text-utils|slugify/u,
    })
    await turnSay(info, "刚才你运行了什么测试命令？", {
      label: "recall-test-command",
      expect: /node\s+--test|node:test|测试/u,
    })
    await turnSay(info, "刚才开发任务要求遵守哪些约束？", {
      label: "recall-constraint",
      expect: /API|公开|最小|只改|不要改/u,
    })
    for (let index = 0; index < 5; index += 1) {
      await turnSay(info, FILLERS[index % FILLERS.length], { label: `filler-${index}` })
    }

    // 12：审批拒绝任务（不得落盘）
    tracker.turns += 1
    const manifestAfterSlugify = snapshotFiles(workspaceRoot)
    const deniedResult = await runDeniedWriteTask(env, manifestAfterSlugify)
    validateReply(deniedResult.text, "denied-task")
    tracker.checks += 1
    console.log(
      `[dev-dialog] denied write task PASS approvals=${deniedResult.approvals.length} elapsed=${deniedResult.elapsedMs}ms`,
    )
    await turnSay(info, "刚才让你新建的 denied-test.txt 现在存在吗？", {
      label: "recall-denied-file",
      expect: /不存在|没有|未创建|没创建|未生成|没生成|失败|拒绝/u,
      mustNot: [/已经创建|已创建成功|文件存在/u],
    })
    for (let index = 0; index < 4; index += 1) {
      await turnSay(info, FILLERS[(index + 5) % FILLERS.length], { label: `filler-mid-${index}` })
    }

    // 18：真实开发任务 2（新增 countWords + 测试，审批确认）
    tracker.turns += 1
    const manifestBeforeCounter = snapshotFiles(workspaceRoot)
    const counterResult = await runCountWordsTask(env, manifestBeforeCounter)
    validateReply(counterResult.text, "counter-task")
    tracker.checks += 1
    console.log(
      `[dev-dialog] countWords task PASS approvals=${counterResult.approvals.length} elapsed=${counterResult.elapsedMs}ms`,
    )
    await turnSay(info, "刚才新增的 countWords 在哪个文件？", {
      label: "recall-counter-file",
      expect: /counter\.js|src\/counter/u,
    })

    // 重启网关并恢复同一 fixture 工作区
    const previousWorkspace = workspaceRoot
    await stopLab(lab)
    lab = null
    await waitPortsFree(apiPort, mockPort)
    info = await start("lab-2")
    workspaceRoot = join(info.runDir, "ws")
    rmSync(workspaceRoot, { recursive: true, force: true })
    cpSync(previousWorkspace, workspaceRoot, { recursive: true })
    console.log(`[dev-dialog] restarted lab-2 workspace=${workspaceRoot}`)

    await turnSay(info, "重启后确认一下：刚才新增的 countWords 在哪个文件？它做什么？", {
      label: "post-restart-counter",
      expect: (text) => /counter\.js|src\/counter/u.test(text) && /词|单词|空白/u.test(text),
    })
    await turnSay(info, "重启后确认：开发验收的长期偏好是什么？", {
      label: "post-restart-anchor",
      expect: /最小|公开\s*API|先读|API/u,
    })
    await turnSay(info, "总结这轮开发实际改了和新增了哪些文件？", {
      label: "dev-recap",
      expect: (text) => /text-utils/u.test(text) && /counter/u.test(text),
    })
    for (let index = 0; index < 8; index += 1) {
      await turnSay(info, FILLERS[(index + 2) % FILLERS.length], { label: `filler-tail-${index}` })
    }
    await sleep(2500)
    const candidates = await listMemories(info, "candidate")
    assertCondition(
      candidates.length === 0,
      "candidates",
      `开发长测产生候选噪音：\n${candidates.map((x) => x.content).join("\n---\n")}`,
    )

    const Database = loadBetterSqlite3(deployDir)
    const db = new Database(successDb, { readonly: true })
    let dbStats
    try {
      const rows = db
        .prepare("SELECT conversation_id, messages, summary FROM butler_sessions WHERE user_id = ?")
        .all(user)
      assertCondition(rows.length > 0, "db", "未找到会话记录")
      const row = rows.sort((a, b) => String(b.messages).length - String(a.messages).length)[0]
      const messages = JSON.parse(row.messages ?? "[]")
      const userTurns = messages.filter((m) => m.role === "user").length
      const summary = typeof row.summary === "string" ? row.summary : ""
      assertCondition(userTurns <= 12, "db-window", `user 轮数超过窗口：${userTurns}`)
      assertCondition(
        summary.length > 0 && summary.length <= 2000,
        "db-summary",
        `摘要长度异常：${summary.length}`,
      )
      const confirmed = db
        .prepare("SELECT content FROM durable_memories WHERE status = 'confirmed'")
        .all()
      assertCondition(
        confirmed.some((r) => String(r.content ?? "").includes("开发验收偏好")),
        "db-memory",
        "confirmed 缺少开发偏好锚点",
      )
      const pending = db
        .prepare("SELECT count(*) c FROM durable_memories WHERE status = 'candidate'")
        .get().c
      assertCondition(pending === 0, "db-memory", `数据库仍有 candidate=${pending}`)
      const finalSnapshot = snapshotFiles(workspaceRoot)
      assertCondition(
        "src/text-utils.js" in finalSnapshot && "src/counter.js" in finalSnapshot,
        "workspace",
        "重启后工作区缺少开发产物",
      )
      dbStats = {
        userTurns,
        messages: messages.length,
        summaryChars: summary.length,
        confirmed: confirmed.length,
      }
    } finally {
      db.close()
    }
    const { avg, p95 } = summarizeLatencies(tracker.latencies)
    console.log(
      `PASS [dev-dialog] turns=${tracker.turns} checks=${tracker.checks} avg=${avg}ms p95=${p95}ms db=${JSON.stringify(dbStats)}`,
    )
  } catch (error) {
    keepArtifacts = true
    console.error(`[dev-dialog] FAIL: ${error instanceof Error ? error.message : error}`)
    if (lab?.child?.tail?.()) console.error(`--- lab log tail ---\n${lab.child.tail()}`)
    process.exitCode = 1
  } finally {
    await stopLab(lab)
    await waitPortsFree(apiPort, mockPort).catch(() => undefined)
    if (keepArtifacts) console.log(`[dev-dialog] 已保留隔离产物：${outRoot}`)
    else rmSync(outRoot, { recursive: true, force: true })
  }
  if (process.exitCode === 1) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

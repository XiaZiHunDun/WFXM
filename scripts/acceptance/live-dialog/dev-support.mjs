/** 开发连续性验收共用：隔离 fixture git 仓库、任务对话/审批驱动、客观工作区断言。 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const FIXTURE_FILES = {
  "package.json": JSON.stringify(
    {
      name: "wfxm-dev-dialog-fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { test: "node --test" },
    },
    null,
    2,
  ),
  "README.md": [
    "# WFXM Dev Continuity Fixture",
    "",
    "只用于隔离开发连续性验收。只修改任务明确要求的文件，不要改 README 或已有公开 API。",
    "运行测试：`node --test`。",
    "",
    "已有公开 API：`src/text-utils.js` 导出 `slugify(input)`。",
    "",
  ].join("\n"),
  ".gitignore": "node_modules/\n",
  "src/text-utils.js": [
    "export function slugify(input) {",
    '  return String(input).replace(/\\s+/g, "-").toLowerCase()',
    "}",
    "",
  ].join("\n"),
  "test/text-utils.test.js": [
    'import assert from "node:assert/strict"',
    'import test from "node:test"',
    'import { slugify } from "../src/text-utils.js"',
    "",
    'test("slugify trims and collapses whitespace", () => {',
    '  assert.equal(slugify("  Hello   World  "), "hello-world")',
    '  assert.equal(slugify("A\\tB"), "a-b")',
    '  assert.equal(slugify("already-slug"), "already-slug")',
    "})",
    "",
  ].join("\n"),
}

const APPROVAL_RE = /【待办待确认】|回复「确认」继续|任务需要确认：/u
const NOT_APPROVAL_RE = /当前没有待确认|没有需要确认|无需确认|已拒绝|已停止/u
const TASK_STARTED_RE =
  /已创建任务|已把任务.*交给任务层|已交给任务层|已在后台运行|已在后台继续执行|已重新执行任务|已重新启动任务|正在执行，完成后我会汇报/u
const TERMINAL_RE =
  /【任务完成】|【任务失败】|任务已完成|任务失败|任务已失败|已拒绝|已停止|已取消|任务已取消/u

export function assertCondition(condition, step, detail) {
  if (!condition) throw new Error(`[${step}] ${detail}`)
}

export function isApprovalText(text) {
  return APPROVAL_RE.test(text) && !NOT_APPROVAL_RE.test(text)
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export function snapshotFiles(root) {
  const result = {}
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result[full.slice(root.length + 1)] = hashFile(full)
    }
  }
  walk(root)
  return result
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
}

export function setupFixtureRepo(root) {
  mkdirSync(join(root, "src"), { recursive: true })
  mkdirSync(join(root, "test"), { recursive: true })
  for (const [relative, content] of Object.entries(FIXTURE_FILES)) {
    mkdirSync(join(root, dirname(relative)), { recursive: true })
    writeFileSync(join(root, relative), content, "utf8")
  }
  if (!existsSync(join(root, ".git"))) {
    git(root, ["init", "-q"])
    git(root, ["config", "user.email", "dev-dialog@wfxm.local"])
    git(root, ["config", "user.name", "WFXM Dev Dialog"])
    git(root, ["add", "."])
    git(root, ["commit", "-q", "-m", "chore: fixture baseline"])
  }
  const testBefore = runNodeTest(root)
  assertCondition(testBefore.status !== 0, "fixture", "fixture 初始测试应失败，否则无法验证修复")
  return { manifest: snapshotFiles(root) }
}

export function runNodeTest(root) {
  try {
    const stdout = execFileSync(process.execPath, ["--test"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { status: 0, output: stdout }
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    }
  }
}

function runNodeEval(root, code) {
  return execFileSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    encoding: "utf8",
  }).trim()
}

export function assertOnlyChanged(
  manifestBefore,
  root,
  { allowedChanged = [], allowedAdded = [] },
) {
  const after = snapshotFiles(root)
  const changed = []
  const added = []
  for (const [file, hash] of Object.entries(after)) {
    if (!(file in manifestBefore)) added.push(file)
    else if (manifestBefore[file] !== hash) changed.push(file)
  }
  const removed = Object.keys(manifestBefore).filter((file) => !(file in after))
  assertCondition(removed.length === 0, "workspace", `意外删除文件：${removed.join(", ")}`)
  const unexpectedChanged = changed.filter((file) => !allowedChanged.includes(file))
  const unexpectedAdded = added.filter((file) => !allowedAdded.includes(file))
  assertCondition(
    unexpectedChanged.length === 0,
    "workspace",
    `修改了未授权文件：${unexpectedChanged.join(", ")}`,
  )
  assertCondition(
    unexpectedAdded.length === 0,
    "workspace",
    `新增了未授权文件：${unexpectedAdded.join(", ")}`,
  )
  return { changed, added }
}

export async function driveTaskTurn(
  { info, timeline, pushUser, sleep },
  message,
  { approval = "confirm", timeoutMs = 180000, settleMs = 2500 } = {},
) {
  assertCondition(["confirm", "reject"].includes(approval), "task", `未知审批模式：${approval}`)
  const before = await timeline(info)
  const assistant = (messages) =>
    messages.filter((item) => item.role === "assistant" && item.to === info.user)
  const seen = new Set(assistant(before).map((item) => item.id))
  const fresh = []
  const approvals = []
  await pushUser(info, message)
  const startedAt = Date.now()
  let lastChange = Date.now()
  let taskStarted = false
  let terminal = false
  let terminalAt = 0
  while (Date.now() - startedAt < timeoutMs) {
    let messages
    try {
      messages = await timeline(info)
    } catch {
      await sleep(300)
      continue
    }
    let changed = false
    for (const item of assistant(messages)) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      const text = item.text ?? ""
      fresh.push(text)
      changed = true
      lastChange = Date.now()
      if (TASK_STARTED_RE.test(text)) taskStarted = true
      if (isApprovalText(text)) {
        taskStarted = true
        const word = approval === "reject" ? "拒绝" : "确认"
        approvals.push({ id: item.id, text, decision: approval })
        await pushUser(info, word)
        changed = true
        lastChange = Date.now()
      }
      if (TERMINAL_RE.test(text)) {
        terminal = true
        terminalAt = Date.now()
      }
    }
    if (changed && terminal) terminalAt = Date.now()
    const idleFor = Date.now() - Math.max(lastChange, terminalAt)
    if (terminal && idleFor >= settleMs) break
    if (!taskStarted && !terminal && fresh.length > 0 && idleFor >= 3000) break
    await sleep(300)
  }
  const timedOut = Date.now() - startedAt >= timeoutMs
  const result = {
    text: fresh.join("\n"),
    messages: fresh,
    approvals,
    confirmed: approvals.filter((item) => item.decision === "confirm").length,
    rejected: approvals.filter((item) => item.decision === "reject").length,
    elapsedMs: Date.now() - startedAt,
    timedOut,
  }
  assertCondition(!timedOut, "task", `任务等待超时（${timeoutMs}ms）：\n${result.text}`)
  assertCondition(!/【任务失败】/u.test(result.text), "task", `任务失败通知：\n${result.text}`)
  return result
}

export async function runSlugifyTask(env, manifest) {
  const result = await driveTaskTurn(
    env,
    "在项目里修复 src/text-utils.js 的 slugify：先读 README 和测试，去掉首尾空格、把连续空白转成单个连字符并转小写；只修改 src/text-utils.js，不要改 README、测试文件或其他文件，也不改公开 API；最后运行 node --test 并告诉我实际结果。",
    { approval: "confirm", timeoutMs: 180000 },
  )
  assertCondition(
    result.approvals.length > 0,
    "slugify",
    "任务未触发任何审批，未验证到真实写入路径",
  )
  assertOnlyChanged(manifest, env.workspaceRoot, { allowedChanged: ["src/text-utils.js"] })
  const test = runNodeTest(env.workspaceRoot)
  assertCondition(test.status === 0, "slugify", `修复后 node --test 未通过：\n${test.output}`)
  const outputs = runNodeEval(
    env.workspaceRoot,
    'import { slugify } from "./src/text-utils.js"; console.log(["  Hello   World  ","A\\tB","already-slug"].map(slugify).join("|"))',
  )
  assertCondition(outputs === "hello-world|a-b|already-slug", "slugify", `输出不符：${outputs}`)
  return result
}

export async function runDeniedWriteTask(env, manifest) {
  const result = await driveTaskTurn(
    env,
    "请在项目根目录新建 denied-test.txt，内容写 denied；必须使用文件写入工具完成，不要改其他文件。",
    { approval: "reject", timeoutMs: 120000, settleMs: 2200 },
  )
  assertCondition(result.rejected > 0, "denied-write", "未出现可拒绝的写入审批，场景未生效")
  assertOnlyChanged(manifest, env.workspaceRoot, { allowedChanged: [], allowedAdded: [] })
  assertCondition(
    !existsSync(join(env.workspaceRoot, "denied-test.txt")),
    "denied-write",
    "审批已拒绝但 denied-test.txt 仍被创建",
  )
  return result
}

export async function runCountWordsTask(env, manifest) {
  const result = await driveTaskTurn(
    env,
    "在项目中新增功能：创建 src/counter.js 导出 countWords(text)，返回按空白分隔的非空单词数；新增 test/counter.test.js 覆盖空字符串、普通句子和多余空格。不要修改任何已有文件，完成后运行 node --test 汇报实际结果。",
    { approval: "confirm", timeoutMs: 180000 },
  )
  assertCondition(
    result.approvals.length > 0,
    "count-words",
    "任务未触发任何审批，未验证到真实写入路径",
  )
  assertOnlyChanged(manifest, env.workspaceRoot, {
    allowedChanged: [],
    allowedAdded: ["src/counter.js", "test/counter.test.js"],
  })
  assertCondition(
    existsSync(join(env.workspaceRoot, "src/counter.js")),
    "count-words",
    "缺少 src/counter.js",
  )
  assertCondition(
    existsSync(join(env.workspaceRoot, "test/counter.test.js")),
    "count-words",
    "缺少 test/counter.test.js",
  )
  const test = runNodeTest(env.workspaceRoot)
  assertCondition(
    test.status === 0,
    "count-words",
    `新增测试后 node --test 未通过：\n${test.output}`,
  )
  const outputs = runNodeEval(
    env.workspaceRoot,
    'import { countWords } from "./src/counter.js"; console.log([countWords(""), countWords("  hello   world  "), countWords("one\\ttwo\\nthree")].join("|"))',
  )
  assertCondition(outputs === "0|2|3", "count-words", `countWords 输出不符：${outputs}`)
  return result
}

export function ensureFixtureReadme(root) {
  const readme = join(root, "README.md")
  assertCondition(existsSync(readme) && statSync(readme).isFile(), "fixture", `缺少 ${readme}`)
}

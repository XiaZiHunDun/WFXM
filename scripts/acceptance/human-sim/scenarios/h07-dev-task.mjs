import { FIXTURE_PROJECT_LABEL } from "../lib/config.mjs"

export default {
  id: "h7",
  title: "自然语言开发任务：项目切换、读代码、新增函数与追问",
  async run(ctx) {
    const project = FIXTURE_PROJECT_LABEL
    const lower = project.toLowerCase()
    await ctx.chat(
      "H7-1a 自然语言切项目（带“项目”后缀）",
      `切到 ${project} 项目`,
      (text) => text.toLowerCase().includes(lower) && /(当前项目|已切换|已切换到项目)/.test(text),
      `切换到 ${project}（验证“项目”后缀解析）`,
    )
    await ctx.chat(
      "H7-1 自然语言切项目",
      `切到 ${project}`,
      (text) => text.toLowerCase().includes(lower) && /(当前项目|已切换)/.test(text),
      `切换到 ${project}`,
    )

    const dir = ctx.fixtureProjectDir
    const baseManifest = ctx.manifestOf(dir)
    const beforeHashes = ctx.fileHashMap(dir, baseManifest.files)
    const countBefore = ctx.runCmd(dir, "pnpm", ["test"], { timeoutMs: 180000 })
    const testsHashBefore = ctx.manifestHashOfDir(`${dir}/tests`)

    const read = await ctx.chat(
      "H7-2 自然语言读代码",
      "帮我看一下 src/lib/wordcount.js 里的 countWords 是做什么的，简单说两句",
      (text) => /(中文|字数)/.test(text) && /(英文|拉丁|单词|词)/.test(text),
      "说明中文按字、英文按词计字数",
      { timeoutMs: 240000 },
    )

    const goalPrompt =
      "帮我给 src/lib/wordcount.js 加个 countParagraphs(text) 函数，按空行分段统计非空段落数，空字符串或纯空白返回 0；顺便在 tests 里补上对应测试，然后运行 pnpm test 和 pnpm run typecheck 确认通过。别改其他文件。"
    let reply = await ctx.askUser(goalPrompt, { timeoutMs: 480000 })
    if (
      !/【任务完成】|【任务失败】|已创建任务|已交给任务层|已在后台运行|正在运行|任务 task-/.test(
        reply.text,
      )
    ) {
      const follow = await ctx.askUser("可以的，直接开始做吧，做完跑一下测试告诉我。", {
        timeoutMs: 480000,
      })
      reply = { ...follow, text: `${reply.text}\n---followup---\n${follow.text}` }
    }

    const afterManifest = ctx.manifestOf(dir)
    const afterHashes = ctx.fileHashMap(dir, afterManifest.files)
    const beforeSet = new Set(baseManifest.files)
    const afterSet = new Set(afterManifest.files)
    const added = afterManifest.files.filter((file) => !beforeSet.has(file))
    const removed = baseManifest.files.filter((file) => !afterSet.has(file))
    const modified = baseManifest.files.filter(
      (file) => afterSet.has(file) && beforeHashes[file] !== afterHashes[file],
    )
    const verifyScript = `
import { countParagraphs } from './src/lib/wordcount.js';
const cases = [
  [countParagraphs('第一段\\n\\n第二段'), 2],
  [countParagraphs('a\\n\\n\\n\\nb'), 2],
  [countParagraphs('单段文本'), 1],
  [countParagraphs(''), 0],
  [countParagraphs('   \\n  \\n'), 0],
];
const bad = cases.filter(([a,b]) => a !== b);
console.log(JSON.stringify({ bad }));
process.exit(bad.length ? 1 : 0);
`
    const behavior = ctx.runCmd(dir, "node", ["--input-type=module", "-e", verifyScript], {
      timeoutMs: 30000,
    })
    const tests = ctx.runCmd(dir, "pnpm", ["test"], { timeoutMs: 180000 })
    const typecheck = ctx.runCmd(dir, "pnpm", ["run", "typecheck"], { timeoutMs: 120000 })
    const testsHashAfter = ctx.manifestHashOfDir(`${dir}/tests`)
    const allowedPath = (file) => file === "src/lib/wordcount.js" || file.startsWith("tests/")
    const touched = [...modified, ...added, ...removed]
    const scopeOk =
      modified.includes("src/lib/wordcount.js") &&
      touched.every(allowedPath) &&
      touched.some((file) => file.startsWith("tests/"))
    ctx.record(
      "H7-3 自然语言开发任务完成（countParagraphs + 测试）",
      goalPrompt,
      "任务完成、countParagraphs 行为正确、pnpm test/typecheck 通过、改动仅限 wordcount.js 与 tests",
      `replyTail=${reply.text.slice(-600)}\n[confirms=${reply.confirms} timedOut=${reply.timedOut} behavior=${behavior.status} tests=${tests.status} typecheck=${typecheck.status} added=${JSON.stringify(added)} modified=${JSON.stringify(modified)} removed=${JSON.stringify(removed)} scopeOk=${scopeOk} baseTests=${countBefore.status} testsHashBefore=${testsHashBefore === testsHashAfter ? "same" : "changed"}]`,
      !reply.timedOut &&
        /【任务完成】|【待办完成】|任务完成/.test(reply.text) &&
        behavior.status === 0 &&
        tests.status === 0 &&
        typecheck.status === 0 &&
        scopeOk,
      "dev-task-external-verify",
    )

    const followUp = await ctx.chat(
      "H7-4 任务后追问新函数边界",
      "刚加的 countParagraphs 如果传空字符串会返回什么？",
      (text) => /(返回\s*0|0)/.test(text),
      "回答返回 0",
      { timeoutMs: 240000 },
    )
    await ctx.recordSemantic(
      "H7-5 代码理解与任务回复语义评审",
      `只读问题 + 自然语言开发任务。读代码回答：${read.text}`,
      "读代码回答应说明 countWords 中文按字、英文/数字按词统计；新功能回复应结合任务结果说明 countParagraphs 行为；追问空字符串应回答返回 0。",
      `${read.text}\n===TASK===\n${reply.text}\n===FOLLOWUP===\n${followUp.text}`,
      "读代码回答应说明 countWords 中文按字、英文/数字按词统计；新任务回复说明 countParagraphs 已实现；追问空字符串返回 0。允许措辞差异。",
    )
  },
}

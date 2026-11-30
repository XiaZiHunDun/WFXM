import { describe, expect, it } from "vitest"
import { buildChildSystemPrompt } from "./subagent-worker.js"

describe("buildChildSystemPrompt", () => {
  it("enforces tool-first execution and verification before completion", () => {
    const prompt = buildChildSystemPrompt("developer", [
      { name: "write_file" },
      { name: "list_dir" },
    ])
    expect(prompt).toContain("write_file")
    // F45: the actual workspace tool is `list_dir`; asking for `list_files`
    // made children spend a turn on an unregistered tool.
    expect(prompt).toContain("list_dir")
    expect(prompt).not.toContain("list_files")
    expect(prompt).toContain("原生 tool call")
    expect(prompt).toContain("核对")
    // Phase 7 fix F12: avoid stuck-loop aborts on repeated inspection commands.
    expect(prompt).toContain("不要用 run_command 反复")
    expect(prompt).toContain("不要原样重跑第三次")
    // Phase 7 fix F23: verification tasks must run the gate first; stale .next
    // makes later builds hang, so the child needs a cleanup hint.
    expect(prompt).toContain("先直接跑 pnpm typecheck 与 pnpm build")
    expect(prompt).toContain("rmSync('.next'")
    // F26: self-tests must not leave rows behind in the app's real database.
    expect(prompt).toContain("不要污染仓库数据")
    expect(prompt).toContain("残留 id")
    // F28: do not patch source via inline run_command scripts; the arg guard
    // rejects strings that look like paths (e.g. "/api/...").
    expect(prompt).toContain("不要用 run_command 跑 node -e/sed/perl")
    expect(prompt).toContain("不要重试同类命令")
    // F39: re-read the final serialized payload; re-run the gate after the last
    // change; read package.json scripts instead of guessing ports.
    expect(prompt).toContain("回读最终发送的那段代码")
    expect(prompt).toContain("最后一次修改代码之后必须重新跑门禁")
    expect(prompt).toContain("不要猜端口")
    expect(prompt).toContain("临时脚本、截图、日志放 /tmp")
    // F41: JS 仓库的 JSDoc 返回类型与 TS 调用方保持一致。
    expect(prompt).toContain("同步该函数的 JSDoc @returns")
  })

  it("F41: 前端任务追加检查清单，非前端任务不追加", () => {
    const tools = [{ name: "edit_file" }, { name: "run_command" }]
    const ui = buildChildSystemPrompt("developer", tools, "给 src/app/books/[id]/page.tsx 增加按钮")
    expect(ui).toContain("前端检查清单")
    expect(ui).toContain("旧值可能被自动保存覆盖")
    expect(ui).toContain("未做浏览器验证")

    const api = buildChildSystemPrompt("developer", tools, "修复 API 400 校验")
    expect(api).not.toContain("前端检查清单")
  })

  it("tells a tool-less child to answer in prose only", () => {
    const prompt = buildChildSystemPrompt("general", [])
    expect(prompt).toContain("没有可用工具")
  })
})

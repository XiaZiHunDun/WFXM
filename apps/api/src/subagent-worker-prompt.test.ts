import { describe, expect, it } from "vitest"
import { buildChildSystemPrompt } from "./subagent-worker.js"

describe("buildChildSystemPrompt", () => {
  it("enforces tool-first execution and verification before completion", () => {
    const prompt = buildChildSystemPrompt("developer", [
      { name: "write_file" },
      { name: "list_files" },
    ])
    expect(prompt).toContain("write_file")
    expect(prompt).toContain("list_files")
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
  })

  it("tells a tool-less child to answer in prose only", () => {
    const prompt = buildChildSystemPrompt("general", [])
    expect(prompt).toContain("没有可用工具")
  })
})

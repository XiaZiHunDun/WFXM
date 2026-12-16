// Anchors: Phase 10 layer boundary. The butler routes; the task layer owns
// execution; channel entries do not decide intent.
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = process.cwd()

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8")
}

describe("butler routing boundary", () => {
  it("keeps execution tools out of the butler runtime", () => {
    const src = read("packages/runtime/src/butler/butler-runtime.ts")
    for (const forbidden of [
      "read_file",
      "write_file",
      "edit_file",
      "run_command",
      "qualityGate",
      "delegate_to_subagent",
      "pi-native-tools",
      "runButlerLoop",
    ]) {
      expect(src).not.toContain(forbidden)
    }
    expect(src).not.toMatch(/from\s+["']node:fs["']/)
  })

  it("keeps the decision module free of execution imports", () => {
    const src = read("packages/runtime/src/butler/butler-decision.ts")
    for (const forbidden of ["pi-native-tools", "run_command", "write_file", "sandbox"]) {
      expect(src).not.toContain(forbidden)
    }
  })

  it("does not let the task runner call the butler agent loop", () => {
    const runner = read("packages/runtime/src/execution/pi-task-runner.ts")
    expect(runner).not.toContain("runButlerLoop")
    expect(runner).not.toContain("ButlerRuntime")
  })

  it("keeps the WeChat entry on the shared butler pipeline", () => {
    const src = read("apps/api/src/http/routes/inbound.ts")
    expect(src).toContain("handleButlerInboundHttp")
    // M2b：legacy 夹具路由已删除，入口只剩 C 一条。
    expect(src).not.toContain("BUTLER_V5_LEGACY_INBOUND")
    expect(src).not.toContain("runButlerLoop")
  })
})

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { buildApprovalNotice } from "./approval-notice.js"
import { buildApprovalPreview, isApprovalPreviewEnabled } from "./approval-preview.js"

const prevEnv = { ...process.env }

beforeEach(() => {
  process.env = { ...prevEnv }
  process.env["BUTLER_V5_APPROVAL_PREVIEW"] = "1"
})

afterEach(() => {
  process.env = { ...prevEnv }
})

describe("approval preview", () => {
  it("shows a clipped bash command", () => {
    const preview = buildApprovalPreview({
      toolName: "bash",
      args: { command: `rm -rf build && ${"echo ok && ".repeat(40)}` },
    })
    expect(preview).toBeDefined()
    expect(preview).toContain("rm -rf build")
    expect(preview?.length).toBeLessThanOrEqual(200)
  })

  it("summarizes a multiline heredoc command with line count and target", () => {
    const preview = buildApprovalPreview({
      toolName: "bash",
      args: {
        command: "cat > src/app/page.tsx <<'EOF'\nconst a = 1\nconst b = 2\nEOF",
      },
    })
    expect(preview).toContain("cat > src/app/page.tsx <<'EOF'")
    expect(preview).toContain("共 4 行")
    expect(preview).toContain("涉及 src/app/page.tsx")
    expect(preview?.length).toBeLessThanOrEqual(200)
  })

  it("summarizes a heredoc script without redirection", () => {
    const preview = buildApprovalPreview({
      toolName: "bash",
      args: { command: "python3 - <<'PY'\nprint(1)\nPY" },
    })
    expect(preview).toContain("python3 - <<'PY'")
    expect(preview).toContain("共 3 行")
    expect(preview).not.toContain("涉及")
  })

  it("shows a relative path and line count for write", () => {
    const preview = buildApprovalPreview({
      toolName: "write",
      args: { path: "/repo/src/a.ts", content: "a\nb\nc" },
      cwd: "/repo",
    })
    expect(preview).toBe("src/a.ts（约 3 行）")
  })

  it("shows a relative path for edit and nothing for unknown tools", () => {
    expect(
      buildApprovalPreview({ toolName: "edit", args: { path: "/repo/src/a.ts" }, cwd: "/repo" }),
    ).toBe("src/a.ts")
    expect(buildApprovalPreview({ toolName: "read", args: { path: "/repo/a.ts" } })).toBeUndefined()
  })

  it("shows a line count for edit when newText is provided", () => {
    expect(
      buildApprovalPreview({
        toolName: "edit",
        args: { path: "/repo/src/a.ts", oldText: "a", newText: "a\nb" },
        cwd: "/repo",
      }),
    ).toBe("src/a.ts（约 2 行）")
  })

  it("shows hunk count and total lines for multi-hunk edit", () => {
    expect(
      buildApprovalPreview({
        toolName: "edit",
        args: {
          path: "/repo/src/a.ts",
          edits: [
            { oldText: "a", newText: "a1\na2" },
            { oldText: "b", newText: "b1\nb2\nb3" },
          ],
        },
        cwd: "/repo",
      }),
    ).toBe("src/a.ts（2 处修改，约 5 行）")
    expect(
      buildApprovalPreview({
        toolName: "edit",
        args: {
          path: "/repo/src/a.ts",
          edits: [{ oldText: "a", newText: "a1\na2" }],
        },
        cwd: "/repo",
      }),
    ).toBe("src/a.ts（约 2 行）")
  })

  it("labels temporary patch writes with their target files", () => {
    const preview = buildApprovalPreview({
      toolName: "write",
      args: {
        path: "/repo/tmp-chapter-version.patch",
        content:
          "diff --git a/src/lib/repo.js b/src/lib/repo.js\n--- a/src/lib/repo.js\n+++ b/src/lib/repo.js\n@@ -1 +1 @@\n-old\n+new\n",
      },
      cwd: "/repo",
    })
    expect(preview).toContain("tmp-chapter-version.patch")
    expect(preview).toContain("临时补丁文件")
    expect(preview).toContain("目标：src/lib/repo.js")
  })

  it("is enabled by default and can be disabled by env", () => {
    expect(isApprovalPreviewEnabled({})).toBe(true)
    expect(isApprovalPreviewEnabled({ BUTLER_V5_APPROVAL_PREVIEW: "1" })).toBe(true)
    expect(isApprovalPreviewEnabled({ BUTLER_V5_APPROVAL_PREVIEW: "0" })).toBe(false)
    expect(isApprovalPreviewEnabled({ BUTLER_V5_APPROVAL_PREVIEW: "false" })).toBe(false)
  })

  it("includes a preview without setting the env switch", () => {
    delete process.env["BUTLER_V5_APPROVAL_PREVIEW"]
    expect(
      buildApprovalPreview({ toolName: "bash", args: { command: "pnpm test" }, cwd: "/repo" }),
    ).toBe("pnpm test")
  })

  it("can be disabled by env", () => {
    process.env["BUTLER_V5_APPROVAL_PREVIEW"] = "0"
    expect(isApprovalPreviewEnabled()).toBe(false)
    expect(
      buildApprovalPreview({ toolName: "bash", args: { command: "ls" }, cwd: "/repo" }),
    ).toBeUndefined()
  })

  it("renders the preview in the approval notice", () => {
    const notice = buildApprovalNotice({
      taskId: "t1",
      projectId: "p1",
      status: "paused",
      summary: "修复登录",
      pending: {
        toolName: "bash",
        reason: "执行命令需要确认",
        preview: "pnpm test",
      },
    })
    expect(notice?.text).toContain("预览：pnpm test")
  })
})

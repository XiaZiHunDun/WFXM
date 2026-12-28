import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Wiring } from "../bootstrap/wiring.js"

vi.mock("../project/knowledge-watch-worker.js", () => ({
  triggerProjectKnowledgeWatchOnSwitch: vi.fn(),
}))

import { triggerProjectKnowledgeWatchOnSwitch } from "../project/knowledge-watch-worker.js"
import { resolveWechatShortcut } from "./intake.js"
import { tryWechatProjectCommand } from "./project-surface.js"

const mockedTrigger = vi.mocked(triggerProjectKnowledgeWatchOnSwitch)

describe("project switch triggers project knowledge watch", () => {
  let storeDir = ""
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    storeDir = mkdtempSync(join(tmpdir(), "butler-switch-watch-"))
    env = {
      BUTLER_V5_WECHAT_ACTIVE_PROJECT_STORE: join(storeDir, "active.json"),
      BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP: "wechat:WFXM,LingWen1:LingWen",
      BUTLER_V5_PROJECT_KNOWLEDGE_WATCH: "1",
    }
    mockedTrigger.mockClear()
  })

  afterEach(() => {
    rmSync(storeDir, { recursive: true, force: true })
  })

  it("triggers watch from /切换 command and natural-language switch shortcut", async () => {
    await tryWechatProjectCommand({
      wiring: {} as Wiring,
      fromUserId: "u-switch-watch-surface",
      content: "/切换 LingWen1",
      env,
    })
    expect(mockedTrigger).toHaveBeenCalledTimes(1)
    expect(mockedTrigger.mock.calls[0]?.[0]).toMatchObject({ projectId: "LingWen1", env })

    await resolveWechatShortcut({
      wiring: {} as Wiring,
      fromUserId: "u-switch-watch-intake",
      content: "切换到 LingWen1",
      env,
    })
    expect(mockedTrigger).toHaveBeenCalledTimes(2)
    expect(mockedTrigger.mock.calls[1]?.[0]).toMatchObject({ projectId: "LingWen1", env })
  })
})

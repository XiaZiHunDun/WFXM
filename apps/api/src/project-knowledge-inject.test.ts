import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createProjectKnowledgeRecord } from "@butler/domain/knowledge/project-knowledge.js"
import { createProjectKnowledgeStore, type ProjectKnowledgeStore } from "@butler/persistence"
import { makeTestDb, type TestDb } from "@butler/persistence/testing.js"
import { loadProjectKnowledgeSystemPrefix } from "./project-knowledge-inject.js"

const ENABLED = { BUTLER_V5_PROJECT_KNOWLEDGE: "1" }

describe("project knowledge injection", () => {
  let db: TestDb
  let store: ReturnType<typeof createProjectKnowledgeStore>

  beforeEach(async () => {
    db = await makeTestDb()
    store = createProjectKnowledgeStore(db.db)
  })

  afterEach(async () => {
    await db.close()
  })

  it("stays silent while the switch is off", async () => {
    expect(
      await loadProjectKnowledgeSystemPrefix({
        store,
        projectId: "LingWen",
        env: {},
      }),
    ).toBeNull()
  })

  it("truncates the injected prefix to the configured char budget", async () => {
    for (let i = 0; i < 2; i += 1) {
      const created = createProjectKnowledgeRecord({
        projectId: "LingWen",
        title: `notes-${i}`,
        kind: "manual_note",
        body: `内容-${i}-${"长".repeat(1200)}`,
        nowMs: Date.now() + i,
      })
      if (!created.ok) throw new Error(created.reason)
      await store.create(created.value)
    }

    const prefix = await loadProjectKnowledgeSystemPrefix({
      store,
      projectId: "LingWen",
      env: ENABLED,
      maxChars: 200,
    })
    expect(prefix).not.toBeNull()
    expect(prefix?.length).toBe(200)
    expect(prefix?.endsWith("…")).toBe(true)
  })

  it("returns null instead of throwing when the knowledge store fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const failing = {
        listByProject: async () => {
          throw new Error("db down")
        },
      } as unknown as ProjectKnowledgeStore
      await expect(
        loadProjectKnowledgeSystemPrefix({
          store: failing,
          projectId: "LingWen",
          env: ENABLED,
        }),
      ).resolves.toBeNull()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})

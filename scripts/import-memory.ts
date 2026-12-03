/**
 * 一次性导入本地 JSON 记忆到 agent-rag。
 *
 * 用法：
 *   pnpm memory:import -- --dry-run
 *   pnpm memory:import -- --project <agentRagProjectId>
 *   pnpm memory:import -- --project-path /srv/repos/proj
 *
 * - 读取 `BUTLER_V5_MEMORY_PATH`（缺省 ~/.butler/memory/memory.json）。
 * - user scope 走 remember；project scope 走 reportTask（需要项目定位）。
 * - 导入状态写入 `<源文件>.imported.json`，重复执行幂等；dry-run 不写状态。
 * - 无法解析的坏记录跳过并计入失败，不中断整批导入。
 */
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { loadAgentRagClient } from "../apps/api/src/butler/memory-http.js"
import { resolveLocalMemoryPath } from "../apps/api/src/memory/local-memory-store.js"

interface LocalRecord {
  readonly ownerId: string
  readonly scope: "user" | "project"
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly occurredAt?: string
}

interface ImportState {
  version: 1
  hashes: string[]
}

interface Options {
  readonly dryRun: boolean
  readonly projectId?: string
  readonly projectPath?: string
  readonly limit?: number
}

function env(name: string): string {
  return (process.env[name] ?? "").trim()
}

function parseArgs(argv: readonly string[]): Options {
  const options: { dryRun: boolean; projectId?: string; projectPath?: string; limit?: number } = {
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--dry-run") options.dryRun = true
    else if (arg === "--project") options.projectId = argv[++i]
    else if (arg === "--project-path") options.projectPath = argv[++i]
    else if (arg === "--limit") {
      const parsed = Number.parseInt(argv[++i] ?? "", 10)
      if (Number.isFinite(parsed) && parsed > 0) options.limit = parsed
    }
  }
  return options
}

function hashRecord(record: LocalRecord): string {
  return createHash("sha256")
    .update(
      [record.ownerId, record.scope, record.kind, record.title, record.text].join("\u0000"),
    )
    .digest("hex")
}

function isRecord(value: unknown): value is LocalRecord {
  if (value === null || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record["ownerId"] === "string" &&
    (record["scope"] === "user" || record["scope"] === "project") &&
    typeof record["kind"] === "string" &&
    typeof record["title"] === "string" &&
    typeof record["text"] === "string" &&
    record["text"].trim() !== ""
  )
}

async function loadState(path: string): Promise<ImportState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ImportState>
    return {
      version: 1,
      hashes: Array.isArray(parsed.hashes)
        ? parsed.hashes.filter((hash): hash is string => typeof hash === "string")
        : [],
    }
  } catch {
    return { version: 1, hashes: [] }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const source = resolveLocalMemoryPath(process.env, homedir())
  const statePath = env("BUTLER_V5_MEMORY_IMPORT_STATE") || `${source}.imported.json`
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(source, "utf8"))
  } catch (error) {
    console.error(`[memory-import] 无法读取源文件 ${source}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  const rawRecords =
    parsed !== null && typeof parsed === "object" && Array.isArray((parsed as { records?: unknown }).records)
      ? ((parsed as { records: unknown[] }).records)
      : []
  const records = rawRecords.filter(isRecord)
  const badCount = rawRecords.length - records.length
  const state = await loadState(statePath)
  const imported = new Set(state.hashes)
  const pending = records
    .map((record) => ({ record, hash: hashRecord(record) }))
    .filter((entry) => !imported.has(entry.hash))
    .slice(0, options.limit ?? Number.POSITIVE_INFINITY)

  console.error(
    `[memory-import] 源=${source} 记录=${records.length} 坏记录=${badCount} ` +
      `待导入=${pending.length} 已导入=${records.length - pending.length}${options.dryRun ? " (dry-run)" : ""}`,
  )
  if (options.dryRun || pending.length === 0) return

  const baseUrl = env("BUTLER_V5_MEMORY_URL")
  if (baseUrl === "") {
    console.error("[memory-import] 实跑需要 BUTLER_V5_MEMORY_URL")
    process.exitCode = 1
    return
  }
  const ownerId = env("BUTLER_V5_OWNER_ID") || "owner"
  const client = await loadAgentRagClient({
    baseUrl,
    ownerId,
    clientName: "wfxm-import",
    ...(env("BUTLER_V5_MEMORY_TOKEN") === ""
      ? {}
      : { token: env("BUTLER_V5_MEMORY_TOKEN") }),
  })
  if (client === null) {
    console.error("[memory-import] 无法加载 @agent-rag/client")
    process.exitCode = 1
    return
  }

  const projectPath =
    options.projectPath || (options.projectId === undefined ? env("BUTLER_V5_MEMORY_PROJECT_PATH") : "")
  let defaultProjectId: string | undefined = options.projectId
  if (defaultProjectId === undefined && projectPath !== "") {
    try {
      defaultProjectId = (await client.resolveProject({ localPath: projectPath })).projectId
    } catch (error) {
      console.error(
        `[memory-import] 默认项目解析失败，project scope 记录将跳过: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  let succeeded = 0
  let failed = 0
  let skippedProject = 0
  const now = new Date().toISOString()
  for (const { record, hash } of pending) {
    try {
      if (record.scope === "user") {
        await client.remember({
          ownerId,
          scope: "user",
          kind: record.kind,
          title: record.title,
          text: record.text,
          client: "wfxm-import",
        })
      } else {
        if (defaultProjectId === undefined) {
          skippedProject += 1
          continue
        }
        await client.reportTask({
          ownerId,
          projectId: defaultProjectId,
          taskId: `import-${hash.slice(0, 24)}`,
          goal: record.title,
          summary: record.text,
          status: "completed",
          client: "wfxm-import",
          occurredAt: record.occurredAt ?? now,
        })
      }
      imported.add(hash)
      succeeded += 1
    } catch (error) {
      failed += 1
      console.error(
        `[memory-import] 导入失败 ${record.title}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  await writeFile(
    statePath,
    JSON.stringify({ version: 1, hashes: [...imported] } satisfies ImportState),
    { encoding: "utf8", mode: 0o600 },
  )
  console.error(
    `[memory-import] 完成：成功=${succeeded} 失败=${failed} 跳过(无项目)=${skippedProject} 状态=${statePath}`,
  )
}

void main()

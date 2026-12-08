import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export function loadSyncBuf(path: string): string {
  try {
    const raw = readFileSync(path, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return ""
    }
    const buf = (parsed as Record<string, unknown>)["get_updates_buf"]
    return typeof buf === "string" ? buf : ""
  } catch (err) {
    // ENOENT 是首次运行；损坏 JSON 必须显式暴露，不能静默从头同步。
    const isMissing =
      err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT"
    if (!isMissing) {
      // eslint-disable-next-line no-console -- operator log when no logger injected
      console.error("[ilink-sync] loadSyncBuf parse error (file may be corrupt):", err)
    }
    return ""
  }
}

export function saveSyncBuf(path: string, syncBuf: string): void {
  const directory = dirname(path)
  const temporary = `${path}.${process.pid}.tmp`
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(temporary, `${JSON.stringify({ get_updates_buf: syncBuf })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // 保留原始写入错误作为主要诊断。
    }
    // 不让轮询循环退出；但必须让运维看到重启后可能重投。
    // eslint-disable-next-line no-console -- operator-visible persistence warning
    console.error(
      `[ilink-sync] failed to persist cursor; restart may redeliver messages: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

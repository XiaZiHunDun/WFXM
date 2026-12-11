import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  getButlerStatus,
  readPid,
  removePidFile,
  resolvePidFile,
  rotateLogFile,
  stopButler,
  writePidFile,
} from "./runtime-control.js"

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "butler-runtime-control-"))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("resolvePidFile", () => {
  it("uses BUTLER_V5_PID_FILE when set", () => {
    expect(resolvePidFile({ BUTLER_V5_PID_FILE: "/tmp/custom.pid" })).toBe("/tmp/custom.pid")
  })

  it("defaults next to the configured PGlite data directory", () => {
    const root = tempDir()
    expect(resolvePidFile({ BUTLER_V5_PGLITE_DATA_DIR: join(root, "data") })).toBe(
      join(root, "butler.pid"),
    )
  })

  it("defaults to ~/.butler/butler.pid", () => {
    const file = resolvePidFile({})
    expect(file.endsWith(join(".butler", "butler.pid"))).toBe(true)
  })
})

describe("rotateLogFile", () => {
  it("leaves a log below the threshold untouched", () => {
    const logFile = join(tempDir(), "butler.log")
    writeFileSync(logFile, "small\n")
    expect(rotateLogFile(logFile, 1024)).toBeUndefined()
    expect(readFileSync(logFile, "utf8")).toBe("small\n")
    expect(existsSync(`${logFile}.1`)).toBe(false)
  })

  it("shifts rotated files and keeps at most two", () => {
    const logFile = join(tempDir(), "butler.log")
    writeFileSync(logFile, "new\n")
    writeFileSync(`${logFile}.1`, "old1\n")
    writeFileSync(`${logFile}.2`, "old2\n")
    expect(rotateLogFile(logFile, 1, 2)).toBe(`${logFile}.1`)
    expect(existsSync(logFile)).toBe(false)
    expect(readFileSync(`${logFile}.1`, "utf8")).toBe("new\n")
    expect(readFileSync(`${logFile}.2`, "utf8")).toBe("old1\n")
    expect(existsSync(`${logFile}.3`)).toBe(false)
  })
})

describe("pid file lifecycle", () => {
  it("writes, reads and removes the current pid", () => {
    const pidFile = join(tempDir(), "butler.pid")
    writePidFile(pidFile)
    expect(readPid(pidFile)).toBe(process.pid)
    expect(readFileSync(pidFile, "utf8").trim()).toBe(String(process.pid))
    removePidFile(pidFile)
    expect(existsSync(pidFile)).toBe(false)
    removePidFile(pidFile)
  })

  it("reports and removes a stale pid file", () => {
    const pidFile = join(tempDir(), "butler.pid")
    writePidFile(pidFile)
    // Replace the live pid with one that cannot exist.
    writeFileSync(pidFile, "2147483647\n")
    const status = getButlerStatus({ BUTLER_V5_PID_FILE: pidFile })
    expect(status.running).toBe(false)
    expect(status.reason).toBe("stale")
    expect(existsSync(pidFile)).toBe(false)
  })
})

describe("stopButler", () => {
  it("reports not-running when there is no pid file", async () => {
    const pidFile = join(tempDir(), "missing.pid")
    await expect(stopButler({ BUTLER_V5_PID_FILE: pidFile })).resolves.toMatchObject({
      stopped: false,
      reason: "not-running",
    })
  })

  it("removes a stale pid file without signalling", async () => {
    const pidFile = join(tempDir(), "butler.pid")
    writePidFile(pidFile)
    writeFileSync(pidFile, "2147483647\n")
    await expect(stopButler({ BUTLER_V5_PID_FILE: pidFile })).resolves.toMatchObject({
      stopped: false,
      reason: "stale",
    })
    expect(existsSync(pidFile)).toBe(false)
  })
})

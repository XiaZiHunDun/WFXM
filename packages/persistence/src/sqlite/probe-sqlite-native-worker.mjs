import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

function loadBetterSqlite3() {
  try {
    return require("better-sqlite3")
  } catch (firstError) {
    const vendorDir = join(dirname(fileURLToPath(import.meta.url)), "vendor", "better-sqlite3")
    if (!existsSync(vendorDir)) throw firstError
    return require(vendorDir)
  }
}

const Database = loadBetterSqlite3()
const db = new Database(":memory:")
db.prepare("select 1 as ok").get()
db.close()

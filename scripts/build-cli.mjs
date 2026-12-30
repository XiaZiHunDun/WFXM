#!/usr/bin/env node
/**
 * 构建可部署的 CLI 产物。
 *
 * - 产物：cli/dist/index.js（ESM 单文件，包含 workspace 源码与第三方依赖）
 * - SQL：packages/persistence/src/migrations/*.sql 复制到 cli/dist/migrations/
 * - 运行：node cli/dist/index.js start
 */
import { build } from "esbuild"
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outDir = join(root, "cli/dist")
const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const migrationsSrc = join(root, "packages/persistence/src/migrations")
const migrationsOut = join(outDir, "migrations")
const mailScriptSrc = join(root, "apps/api/src/butler/mail/mail-query.py")
const mailScriptOut = join(outDir, "mail/mail-query.py")

rmSync(outDir, { recursive: true, force: true })
mkdirSync(migrationsOut, { recursive: true })
mkdirSync(dirname(mailScriptOut), { recursive: true })

await build({
  entryPoints: [join(root, "cli/src/index.ts")],
  outfile: join(outDir, "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  define: {
    __BUTLER_NPM_VERSION__: JSON.stringify(rootPackage.version),
  },
  // 第三方 CJS 依赖在 ESM 产物里可能调用 require()。
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  logLevel: "info",
})

// dist 自身是 ESM 包；同时作为 npm 发布目录，避免把 workspace:* 依赖带给用户。
const npmPackage = {
  name: "wfxm",
  version: rootPackage.version,
  description: "Butler v5 — self-hosted personal AI assistant with WeChat, tools and durable runs",
  license: "MIT",
  type: "module",
  bin: { wfxm: "index.js", butler: "index.js" },
  engines: { node: ">=22 <23" },
  files: [
    "index.js",
    "migrations/",
    "mail/",
    "pglite.data",
    "pglite.wasm",
    "initdb.wasm",
    "probe-sqlite-native-worker.mjs",
    "vendor/better-sqlite3/",
    "README.md",
    "LICENSE",
  ],
  repository: { type: "git", url: "git+https://github.com/XiaZiHunDun/WFXM.git" },
  homepage: "https://github.com/XiaZiHunDun/WFXM#readme",
  bugs: { url: "https://github.com/XiaZiHunDun/WFXM/issues" },
  keywords: ["ai-assistant", "wechat", "self-hosted", "agent", "pglite"],
}
writeFileSync(join(outDir, "package.json"), JSON.stringify(npmPackage, null, 2) + "\n")
for (const file of ["README.md", "LICENSE"]) {
  copyFileSync(join(root, file), join(outDir, file))
}

for (const name of readdirSync(migrationsSrc)) {
  if (name.endsWith(".sql")) {
    copyFileSync(join(migrationsSrc, name), join(migrationsOut, name))
  }
}

// 邮件 163/IMAP 适配脚本（Python 3 标准库）；与 index.js 同目录的 mail/ 下。
copyFileSync(mailScriptSrc, mailScriptOut)

// Phase S SQLite 会话/嵌入式专属迁移（001/002）与 PG 迁移同目录加载。
const sqliteMigrationsDir = join(root, "packages/persistence/src/sqlite/migrations")
for (const file of readdirSync(sqliteMigrationsDir)) {
  if (file.endsWith(".sql")) {
    copyFileSync(join(sqliteMigrationsDir, file), join(outDir, "migrations", file))
  }
}

// PGlite 的 Emscripten 运行时按 locateFile 从产物目录加载这些资源（0.6+ 使用 pglite.* 与 initdb.wasm）。
const persistenceRequire = createRequire(join(root, "packages/persistence/package.json"))
const pgliteDist = dirname(persistenceRequire.resolve("@electric-sql/pglite"))
for (const asset of ["pglite.data", "pglite.wasm", "initdb.wasm"]) {
  copyFileSync(join(pgliteDist, asset), join(outDir, asset))
}

// 全库 SQLite（Phase S）运行时依赖 better-sqlite3 原生模块：esbuild 无法打包 .node，
// 这里按 npm 包形态内嵌到 dist/vendor 并随 tarball 分发（含各平台 prebuild）。
copyFileSync(
  join(root, "packages/persistence/src/sqlite/probe-sqlite-native-worker.mjs"),
  join(outDir, "probe-sqlite-native-worker.mjs"),
)
const betterSqliteDist = dirname(persistenceRequire.resolve("better-sqlite3/package.json"))
const betterSqliteTarget = join(outDir, "vendor/better-sqlite3")
mkdirSync(betterSqliteTarget, { recursive: true })
for (const entry of ["package.json", "LICENSE", "README.md", "lib", "prebuilds"]) {
  cpSync(join(betterSqliteDist, entry), join(betterSqliteTarget, entry), { recursive: true })
}

console.log(`built ${join(outDir, "index.js")}`)

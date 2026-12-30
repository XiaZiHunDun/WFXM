// config.yaml / credentials.yaml 的读取、校验、投影与写回。
//
// CLI（bin/butler ...）与 API 进程（微信 /set）共用这一份实现，避免两套漂移。
// init 模板与旧 env 迁移只在 CLI 用，留在 cli/src/config。
export type * from "./types.js"
export * from "./schema.js"
export * from "./paths.js"
export * from "./project.js"
export * from "./load.js"
export * from "./edit.js"
export * from "./model.js"

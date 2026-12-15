/**
 * 运行期配置版本。
 *
 * 微信 `/set` 写盘后 +1，下一轮 `assembly()` 据此重建装配：管家层与任务层
 * 都按新的 config.yaml / env 重新选模型，不需要重启进程；进行中的任务仍用
 * 它启动时那套 runner 跑完。
 */
let configVersion = 0

export function getConfigVersion(): number {
  return configVersion
}

export function bumpConfigVersion(): number {
  configVersion += 1
  return configVersion
}

/** 测试用：把版本复位，避免用例之间互相影响。 */
export function resetConfigVersion(): void {
  configVersion = 0
}

import { envTruthy } from "../bootstrap/env-util.js"

export function isMemoryLlmIntakeEnabled(env: NodeJS.ProcessEnv): boolean {
  return envTruthy(env["BUTLER_V5_MEMORY_LLM_INTAKE"])
}

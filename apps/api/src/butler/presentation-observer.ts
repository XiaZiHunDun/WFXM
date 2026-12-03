/**
 * Phase 9 P2 — 呈现指标出口.
 *
 * One structured line per degraded presentation (`fallback` / `truncated`);
 * `BUTLER_V5_PRESENTATION_LOG=1` also records healthy ones. The event carries
 * counts and identifiers only — never the message body.
 */
import type {
  PresentationEvent,
  PresentationObserver,
} from "@butler/runtime/butler/presentation-pipeline.js"
import { envTruthy } from "../bootstrap/env-util.js"

export function createPresentationObserver(
  env: NodeJS.ProcessEnv = process.env,
): PresentationObserver {
  return {
    observe(event: PresentationEvent): void {
      if (!envTruthy(env["BUTLER_V5_PRESENTATION_LOG"]) && event.degraded === "none") return
      try {
        // eslint-disable-next-line no-console -- operator-facing structured log
        console.error(`[presentation] ${JSON.stringify(event)}`)
      } catch {
        // 指标失败不能影响投递
      }
    },
  }
}

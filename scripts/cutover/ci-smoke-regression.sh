#!/usr/bin/env bash
# CI / local: start v5 gateway (pglite) and run loopback smoke:regression:quick.
# No real WeChat device or iLink token required.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WFXM_ROOT="$(cd "${ROOT}/.." && pwd)"
cd "$ROOT"

export NODE_ENV=test
export PORT="${PORT:-3010}"
export BUTLER_V5_WORKSPACE_ROOT="${WFXM_ROOT}"
export BUTLER_V5_SUBAGENT_ENABLED=1
export BUTLER_V5_RUN_NOTIFY_ENABLED=1
export BUTLER_V5_RUN_NOTIFY_MOCK_OUTBOX=/tmp/butler-v5-ci-notify.jsonl
export BUTLER_V5_LLM_FIXTURE_DIR="${ROOT}/config/llm-fixtures/wechat"
export BUTLER_V5_INTAKE_LLM=0
# pi task layer 初始化会校验 MiniMax 配置；占位值只过校验，不联网。
export MINIMAX_BASE_URL="${MINIMAX_BASE_URL:-http://127.0.0.1:9/v1}"
export MINIMAX_API_KEY="${MINIMAX_API_KEY:-ci-smoke-placeholder}"
export BUTLER_V5_DEV_VERIFY_ENABLED=1
export BUTLER_V5_DEV_VERIFY_CMD='["echo","ok"]'
# F4 fix (D81): enable Slack + Telegram channels for smoke regression
# coverage. Test secrets are mock values; outbound fetch will fail but
# handlers return 200 regardless per slack-events.ts / telegram-webhook.ts.
export BUTLER_V5_SLACK_ENABLED=1
export BUTLER_V5_SLACK_SIGNING_SECRET="ci-smoke-slack-signing-secret"
export BUTLER_V5_SLACK_BOT_TOKEN="xoxb-ci-smoke-test-token"
export BUTLER_V5_TELEGRAM_ENABLED=1
export BUTLER_V5_TELEGRAM_WEBHOOK_SECRET="ci-smoke-telegram-webhook-secret"
export BUTLER_V5_TELEGRAM_BOT_TOKEN="ci-smoke-telegram-bot-token"
# D63 T4 SEC-005: channel allowlist must be populated to pass
# isChannelAllowed FAIL-CLOSED gate. For CI smoke regression we want
# both slack + telegram accepted (wechat's "wechat" id is implicit via
# the dedicated /v1/wechat/inbound route, not the generic channel intake).
export BUTLER_V5_CHANNEL_ALLOWLIST="slack,telegram"
export WS_PORT="${WS_PORT:-3011}"
export BUTLER_V5_SUBAGENT_WORKER_INTERVAL_MS=500
export BUTLER_V5_TASK_RUN_ASYNC=1
export BUTLER_V5_PROJECT_KNOWLEDGE=1
export BUTLER_V5_PROJECT_KNOWLEDGE_INBOUND_MAP='wechat:WFXM,LingWen1:LingWen,灵文1号:LingWen'
export BUTLER_V5_MCP_ENABLED=1
export BUTLER_V5_MCP_TOOL_NAMES=search
export BUTLER_V5_TRACE=0
# D81 (audit #27 fix): D63/D72 added FAIL-CLOSED auth on /v1/wechat/inbound
# requiring BUTLER_V5_INBOUND_SHARED_SECRET in env + x-inbound-secret header.
# CI mode (fresh gateway with current source) needs this set so smoke
# scripts (also updated to send the header from this env var) can
# authenticate. Value is test-only (NODE_ENV=test above) — no prod impact.
export BUTLER_V5_INBOUND_SHARED_SECRET="ci-smoke-loopback-secret"
# fixture 剧本按调用序回放；butler 记忆改写会额外调用 LLM，打乱 plan.json
# 的索引（product-contract 依赖 ping→pong、写请求→start_task）。
export BUTLER_V5_MEMORY_MODE=off
# product-contract 走当前任务层：start_task 需要项目根映射；用临时目录
# 隔离 smoke 写入，避免污染仓库或宿主目录。
SMOKE_TASK_WS="$(mktemp -d "${TMPDIR:-/tmp}/butler-v5-smoke-ws.XXXXXX")"
export BUTLER_V5_PROJECT_ROOTS="{\"wechat\":\"${SMOKE_TASK_WS}\",\"cmd-smoke\":\"${SMOKE_TASK_WS}\"}"

API="http://127.0.0.1:${PORT}"

cleanup() {
  if [[ -n "${GATEWAY_PID:-}" ]] && kill -0 "$GATEWAY_PID" 2>/dev/null; then
    kill "$GATEWAY_PID" 2>/dev/null || true
    wait "$GATEWAY_PID" 2>/dev/null || true
  fi
  rm -rf "$SMOKE_TASK_WS"
}
trap cleanup EXIT

# Avoid stale gateway on CI port (production may use :3000).
fuser -k "${PORT}/tcp" "${WS_PORT}/tcp" 2>/dev/null || true
sleep 1

echo "ci-smoke: starting gateway on ${API} (NODE_ENV=test, pglite)"
pnpm exec tsx cli/src/index.ts start &
GATEWAY_PID=$!

for i in $(seq 1 45); do
  if curl -sf "${API}/healthz" >/dev/null 2>&1; then
    echo "ci-smoke: healthz ok (${i}s)"
    break
  fi
  if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
    echo "ci-smoke FAIL: gateway exited before healthz"
    exit 1
  fi
  sleep 1
done

if ! curl -sf "${API}/healthz" >/dev/null 2>&1; then
  echo "ci-smoke FAIL: healthz timeout"
  exit 1
fi

echo "ci-smoke: running WS handshake (ws://127.0.0.1:${WS_PORT}/v1/ws)"
WS_PORT="${WS_PORT}" node scripts/cutover/ws-routes-e2e.mjs

echo "ci-smoke: running smoke:regression --quick --skip=notify"
node scripts/cutover/smoke-regression.mjs --quick --skip=notify --api="${API}"
echo "ci-smoke PASS"

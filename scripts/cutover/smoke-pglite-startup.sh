#!/usr/bin/env bash
# 轻依赖启动冒烟：production 模式、无 DATABASE_URL、无 Postgres，
# 验证默认落到 PGlite，能启动并通过 /health，重启后仍可启动。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/butler-v5-pglite-smoke.XXXXXX")"
LOG="$(mktemp "${TMPDIR:-/tmp}/butler-v5-pglite-smoke-log.XXXXXX")"
PORT="${PORT:-3020}"
WS_PORT="${WS_PORT:-3021}"
API="http://127.0.0.1:${PORT}"
PID=""

cleanup() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$DATA_DIR" "$LOG"
}
trap cleanup EXIT

export NODE_ENV=production
# 不读取开发者仓库 .env；冒烟只使用下面显式导出的隔离配置。
export BUTLER_ENV_FILE=/dev/null
# 关键：不提供任何 Postgres 配置，验证默认 PGlite。
unset DATABASE_URL BUTLER_V5_DB BUTLER_V5_TEST_DATABASE_URL
# 避免本地 shell 里已有的真实微信配置影响冒烟。
unset WECHAT_TOKEN WECHAT_BASE_URL ILINK_TOKEN ILINK_BASE_URL
export BUTLER_V5_PGLITE_DATA_DIR="$DATA_DIR"
export PORT WS_PORT
export BUTLER_V5_MCP_ENABLED=0
export BUTLER_V5_RUN_NOTIFY_ENABLED=0
export BUTLER_V5_INBOUND_SHARED_SECRET="pglite-startup-smoke"

# 默认跑源码；设置 BUTLER_SMOKE_START_CMD 可验证构建产物。
if [[ -n "${BUTLER_SMOKE_START_CMD:-}" ]]; then
  read -r -a START_CMD <<< "$BUTLER_SMOKE_START_CMD"
else
  START_CMD=(pnpm exec tsx cli/src/index.ts start)
fi

start_api() {
  : > "$LOG"
  "${START_CMD[@]}" >"$LOG" 2>&1 &
  PID=$!
  for _ in $(seq 1 45); do
    if curl -sf "$API/health" >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$PID" 2>/dev/null; then
      echo "FAIL: api exited before /health"
      tail -n 80 "$LOG"
      exit 1
    fi
    sleep 1
  done
  echo "FAIL: /health timeout"
  tail -n 80 "$LOG"
  exit 1
}

stop_api() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  # pnpm/tsx 可能留下子进程占着端口；确保彻底释放后再重启。
  fuser -k "${PORT}/tcp" "${WS_PORT}/tcp" 2>/dev/null || true
  for _ in $(seq 1 10); do
    if ! curl -sf "$API/health" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  PID=""
}

echo "pglite-smoke: first start (no DATABASE_URL, NODE_ENV=production)"
start_api
grep -q "event store: pglite" "$LOG" || {
  echo "FAIL: expected event store: pglite"
  tail -n 80 "$LOG"
  exit 1
}
if [[ -z "$(ls -A "$DATA_DIR")" ]]; then
  echo "FAIL: PGlite data dir is empty"
  exit 1
fi
echo "pglite-smoke: first start ok"

stop_api
echo "pglite-smoke: restart with same data dir"
start_api
grep -q "event store: pglite" "$LOG" || {
  echo "FAIL: restart did not use pglite"
  tail -n 80 "$LOG"
  exit 1
}
echo "pglite-smoke: PASS"

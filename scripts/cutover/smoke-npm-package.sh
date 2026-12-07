#!/usr/bin/env bash
# 验证 npm 包：npm pack → 临时目录干净安装 tarball → npx 启动 + /health + 重启。
# 不访问 npm registry；验证的是用户实际安装到的产物。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PORT="${SMOKE_PORT:-3050}"
WS_PORT="${SMOKE_WS_PORT:-3051}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-npm-smoke.XXXXXX")"
DATA_DIR="$TMP/data"
LOG="$TMP/server.log"
PID=""

cleanup() {
  if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${PORT}/tcp" "${WS_PORT}/tcp" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "npm-smoke: building"
pnpm build >/dev/null
cd cli/dist
TARBALL="$(npm pack --silent | tail -n 1)"
cd "$ROOT"
PACKAGE="$ROOT/cli/dist/$TARBALL"
[[ -f "$PACKAGE" ]] || { echo "tarball not found: $PACKAGE" >&2; exit 1; }

mkdir -p "$TMP/app"
cd "$TMP/app"
npm init -y >/dev/null 2>&1
npm install --no-audit --no-fund "$PACKAGE" >/dev/null

start_server() {
  : > "$LOG"
  NODE_ENV=production \
  PORT="$PORT" \
  WS_PORT="$WS_PORT" \
  BUTLER_V5_PGLITE_DATA_DIR="$DATA_DIR" \
  BUTLER_V5_MCP_ENABLED=0 \
  BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
  BUTLER_ENV_FILE=/dev/null \
    ./node_modules/.bin/wfxm start >"$LOG" 2>&1 &
  PID=$!
  for _ in $(seq 1 45); do
    if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$PID" 2>/dev/null; then
      echo "server exited before healthy" >&2
      tail -n 80 "$LOG" >&2
      return 1
    fi
    sleep 1
  done
  echo "health timeout" >&2
  tail -n 80 "$LOG" >&2
  return 1
}

stop_server() {
  kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  PID=""
  if command -v fuser >/dev/null 2>&1; then
    for _ in $(seq 1 20); do
      if ! fuser "${PORT}/tcp" >/dev/null 2>&1; then break; fi
      fuser -k "${PORT}/tcp" "${WS_PORT}/tcp" >/dev/null 2>&1 || true
      sleep 0.5
    done
  fi
}

start_server
curl -fsS "http://127.0.0.1:$PORT/health" | grep -q '"status":"ok"'
[[ -s "$DATA_DIR/PG_VERSION" ]]
stop_server
start_server
curl -fsS "http://127.0.0.1:$PORT/health" | grep -q '"status":"ok"'
stop_server

# npx 解析本地 tarball（不访问 registry），验证 npx wfxm 入口。
npx --yes --package "$PACKAGE" wfxm --version | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+'

echo "npm-smoke: PASS ($TARBALL)"

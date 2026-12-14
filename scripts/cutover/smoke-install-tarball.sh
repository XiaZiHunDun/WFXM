#!/usr/bin/env bash
# 用 Release 资产目录里的 tarball 走 install.sh 的离线安装路径：
# 校验和 → 解压 → 生成 env/启动器 → 启动 → /health → 重启。
# 全程隔离 HOME、安装目录、数据目录与端口，不影响真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ASSETS="${1:-$ROOT/.release-assets}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
TARBALL="$ASSETS/wfxm-$VERSION.tgz"
PORT="${SMOKE_PORT:-3060}"
WS_PORT="${SMOKE_WS_PORT:-3061}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-install-smoke.XXXXXX")"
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

[[ -f "$TARBALL" ]] || { echo "install-smoke: missing $TARBALL" >&2; exit 1; }
[[ -f "$ASSETS/SHA256SUMS" ]] || { echo "install-smoke: missing $ASSETS/SHA256SUMS" >&2; exit 1; }

# 安装器现在会执行 doctor --require-llm；冒烟测试预置一个假模型配置，
# 表示“已配置”的安装，避免把安装门禁误判为失败。
mkdir -p "$(dirname "$TMP/env")"
cat > "$TMP/env" <<'EOF'
DEEPSEEK_API_KEY=sk-test
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=install-smoke-secret
BUTLER_V5_ILINK_ENABLED=0
EOF
chmod 600 "$TMP/env"

echo "install-smoke: installing wfxm@$VERSION from tarball"
if ! HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
  --tarball "$TARBALL" \
  --dir "$TMP/app" \
  --bin-dir "$TMP/bin" \
  --env-file "$TMP/env" \
  --data-dir "$TMP/data" \
  --port "$PORT" --ws-port "$WS_PORT" >"$TMP/install.log" 2>&1; then
  cat "$TMP/install.log" >&2
  exit 1
fi

start_server() {
  : > "$LOG"
  HOME="$TMP/home" \
  NODE_ENV=production \
  BUTLER_V5_MCP_ENABLED=0 \
  BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
    "$TMP/bin/butler" start >"$LOG" 2>&1 &
  PID=$!
  for _ in $(seq 1 45); do
    if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then return 0; fi
    if ! kill -0 "$PID" 2>/dev/null; then
      echo "install-smoke: server exited before healthy" >&2
      tail -n 80 "$LOG" >&2
      return 1
    fi
    sleep 1
  done
  echo "install-smoke: health timeout" >&2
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
curl -fsS "http://127.0.0.1:$PORT/health" | grep -q "\"version\":\"$VERSION\""

# 新配置入口：安装器必须生成 config.yaml + credentials.yaml，且凭据 0600。
echo "install-smoke: config artifacts"
CONFIG_FILE="$TMP/app/config.yaml"
CREDENTIALS_FILE="$TMP/app/credentials.yaml"
[[ -f "$CONFIG_FILE" ]] || { echo "install-smoke: missing $CONFIG_FILE" >&2; exit 1; }
[[ -f "$CREDENTIALS_FILE" ]] || { echo "install-smoke: missing $CREDENTIALS_FILE" >&2; exit 1; }
[[ "$(stat -c %a "$CREDENTIALS_FILE")" == "600" ]] || {
  echo "install-smoke: credentials.yaml must be 0600" >&2
  exit 1
}
grep -q "deepseek" "$CONFIG_FILE"
grep -q "deepseek-v4-flash" "$CONFIG_FILE"
if grep -q "sk-test" "$CONFIG_FILE"; then
  echo "install-smoke: api key leaked into config.yaml" >&2
  exit 1
fi
"$TMP/bin/butler" config show --json --config "$CONFIG_FILE" --env "$TMP/env" >/dev/null

echo "install-smoke: doctor --require-llm"
"$TMP/bin/butler" doctor --env "$TMP/env" --config "$CONFIG_FILE" --require-llm >/dev/null

echo "install-smoke: inbound request"
curl -fsS -X POST "http://127.0.0.1:$PORT/v1/wechat/inbound" \
  -H 'content-type: application/json' \
  -H 'x-inbound-secret: install-smoke-secret' \
  -d '{"apiVersion":"v1","fromUserId":"install-smoke-user","content":"/projects","messageId":"install-smoke-1"}' \
  >/dev/null

[[ -s "$TMP/data/PG_VERSION" ]]
stop_server
start_server
curl -fsS "http://127.0.0.1:$PORT/health" | grep -q "\"version\":\"$VERSION\""
stop_server

[[ "$("$TMP/bin/butler" --version)" == "$VERSION" ]]
echo "install-smoke: PASS (wfxm@$VERSION)"

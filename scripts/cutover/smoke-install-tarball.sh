#!/usr/bin/env bash
# 用 Release 资产目录里的 tarball 走 install.sh 的离线安装路径：
# 校验和 → 解压 → 生成 env/启动器 → 启动 → /health → 重启。
# 全程隔离 HOME、安装目录、数据目录与端口，不影响真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ASSETS="${1:-$ROOT/.release-assets}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
TARBALL="$ASSETS/wfxm-$VERSION.tgz"

# 日志留存 + 空闲端口（见 scripts/deploy/smoke-common.sh）。
. "$ROOT/scripts/deploy/smoke-common.sh"
# 未显式指定端口时动态挑空闲端口，避免 runner 上固定端口被占用导致误报。
PORT="${SMOKE_PORT:-$(pick_free_port)}"
WS_PORT="${SMOKE_WS_PORT:-$(pick_free_port "$PORT")}"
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
  preserve_smoke_logs "$TMP"
  rm -rf "$TMP"
}
trap cleanup EXIT

# 部署契约校验（唯一事实源在 packages/ports/src/core/deploy-contract.ts）。
# 这里只负责读文件/取 /health，判定逻辑不写在 shell 里。
contract() {
  ( cd "$ROOT" && pnpm exec tsx scripts/deploy/contract.ts "$@" )
}

[[ -f "$TARBALL" ]] || { echo "install-smoke: missing $TARBALL" >&2; exit 1; }
[[ -f "$ASSETS/SHA256SUMS" ]] || { echo "install-smoke: missing $ASSETS/SHA256SUMS" >&2; exit 1; }

# 冒烟预置一个假模型配置（表示“已配置”的安装），避免 doctor 摘要把
# 环境缺失误判为安装失败。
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
  else
    # 没有 fuser 时给端口释放留一点时间，避免紧接着的启动被误判为端口占用。
    sleep 1
  fi
}

start_server
contract health --url "http://127.0.0.1:$PORT/health" --require-version "$VERSION"

# 新配置入口：安装器必须生成 config.yaml + credentials.yaml，且凭据 0600。
# 具体判定（必填段、密钥泄漏、权限位）全部走部署契约。
echo "install-smoke: config artifacts"
CONFIG_FILE="$TMP/app/config.yaml"
CREDENTIALS_FILE="$TMP/app/credentials.yaml"
"$TMP/bin/butler" config show --json --config "$CONFIG_FILE" --env "$TMP/env" >"$TMP/config.json"
contract config --file "$CONFIG_FILE" --json "$TMP/config.json" \
  --credentials "$CREDENTIALS_FILE" --require-provider deepseek
contract layout --app-dir "$TMP/app" --config "$CONFIG_FILE" --credentials "$CREDENTIALS_FILE"

echo "install-smoke: doctor --require-llm"
"$TMP/bin/butler" doctor --env "$TMP/env" --config "$CONFIG_FILE" --require-llm >/dev/null

# Phase S 全库 SQLite：发布包需内嵌 better-sqlite3 原生模块。
echo "install-smoke: sqlite native probe"
[[ -f "$TMP/app/current/probe-sqlite-native-worker.mjs" ]]
node "$TMP/app/current/probe-sqlite-native-worker.mjs"

echo "install-smoke: inbound request"
curl -fsS -X POST "http://127.0.0.1:$PORT/v1/wechat/inbound" \
  -H 'content-type: application/json' \
  -H 'x-inbound-secret: install-smoke-secret' \
  -d '{"apiVersion":"v1","fromUserId":"install-smoke-user","content":"/projects","messageId":"install-smoke-1"}' \
  >/dev/null

[[ -s "$TMP/data/PG_VERSION" ]]
stop_server
start_server
contract health --url "http://127.0.0.1:$PORT/health" --require-version "$VERSION"
stop_server

# Phase S：在隔离安装中实际执行 PGlite → SQLite 迁移，验证发布包内嵌原生模块与迁移文件可用。
echo "install-smoke: pglite -> sqlite"
"$TMP/bin/butler" migrate-pglite-to-sqlite \
  --config "$CONFIG_FILE" --env "$TMP/env" \
  --pglite-dir "$TMP/data" --sqlite-path "$TMP/data/v5.sqlite" \
  --write-config >/dev/null
[[ -s "$TMP/data/v5.sqlite" ]]
start_server
contract health --url "http://127.0.0.1:$PORT/health" --require-version "$VERSION"
stop_server

[[ "$("$TMP/bin/butler" --version)" == "$VERSION" ]]
echo "install-smoke: PASS (wfxm@$VERSION)"

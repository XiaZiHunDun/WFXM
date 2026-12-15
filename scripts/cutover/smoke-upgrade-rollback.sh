#!/usr/bin/env bash
# N-1 → N 升级 + 回滚冒烟。
#
# 用法：
#   bash scripts/cutover/smoke-upgrade-rollback.sh <prev-assets-dir> <prev-tag> \
#        <current-assets-dir> <current-tag>
#
# 例：
#   bash scripts/cutover/smoke-upgrade-rollback.sh /tmp/rc9 v0.1.0-rc.9 /tmp/rc10 v0.1.0-rc.10
#
# 全程隔离 HOME、安装目录、数据目录与端口，不触碰真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ $# -ne 4 ]]; then
  echo "usage: $0 <prev-assets-dir> <prev-tag> <current-assets-dir> <current-tag>" >&2
  echo "  e.g. $0 /tmp/rc9 v0.1.0-rc.9 /tmp/rc10 v0.1.0-rc.10" >&2
  exit 2
fi
PREV_ASSETS="$1"
PREV_TAG="$2"
CUR_ASSETS="$3"
CUR_TAG="$4"
PREV_VERSION="${PREV_TAG#v}"
CUR_VERSION="${CUR_TAG#v}"
PREV_TARBALL="$PREV_ASSETS/wfxm-$PREV_VERSION.tgz"
CUR_TARBALL="$CUR_ASSETS/wfxm-$CUR_VERSION.tgz"

# 日志留存 + 空闲端口（见 scripts/deploy/smoke-common.sh）。
. "$ROOT/scripts/deploy/smoke-common.sh"
PORT="${SMOKE_UPGRADE_PORT:-$(pick_free_port)}"
WS_PORT="${SMOKE_UPGRADE_WS_PORT:-$(pick_free_port "$PORT")}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-upgrade-smoke.XXXXXX")"
ENV_FILE="$TMP/env"
APP_DIR="$TMP/app"
BIN_DIR="$TMP/bin"
DATA_DIR="$TMP/data"
LOG="$TMP/server.log"
MARKER="upgrade-smoke-$(date +%s)"
API="http://127.0.0.1:$PORT"

for f in "$PREV_TARBALL" "$CUR_TARBALL"; do
  [[ -f "$f" ]] || { echo "upgrade-smoke: missing $f" >&2; exit 1; }
done

cleanup() {
  HOME="$TMP/home" "$BIN_DIR/butler" stop --env "$ENV_FILE" >/dev/null 2>&1 || true
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${PORT}/tcp" "${WS_PORT}/tcp" >/dev/null 2>&1 || true
  fi
  preserve_smoke_logs "$TMP"
  rm -rf "$TMP"
}
trap cleanup EXIT

# 部署契约校验（唯一事实源：packages/ports/src/core/deploy-contract.ts）。
contract() {
  ( cd "$ROOT" && pnpm exec tsx scripts/deploy/contract.ts "$@" )
}

mkdir -p "$TMP/home"
cat >"$ENV_FILE" <<'EOF'
DEEPSEEK_API_KEY=sk-test
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=upgrade-smoke-secret
BUTLER_V5_ILINK_ENABLED=0
EOF
chmod 600 "$ENV_FILE"

config_fingerprint() {
  grep -E '^(DEEPSEEK_API_KEY|BUTLER_V5_MODEL_|BUTLER_V5_INBOUND_SHARED_SECRET|BUTLER_V5_ILINK_ENABLED)=' \
    "$ENV_FILE" | sha256sum | awk '{print $1}'
}

install_version() {
  local tarball="$1" label="$2"
  echo "upgrade-smoke: installing $label from $(basename "$tarball")"
  HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
    --tarball "$tarball" \
    --dir "$APP_DIR" \
    --bin-dir "$BIN_DIR" \
    --env-file "$ENV_FILE" \
    --data-dir "$DATA_DIR" \
    --port "$PORT" --ws-port "$WS_PORT" \
    --no-setup >"$TMP/install-$label.log" 2>&1 || {
      cat "$TMP/install-$label.log" >&2
      exit 1
    }
}

start_server() {
  : >"$LOG"
  HOME="$TMP/home" \
  NODE_ENV=production \
  BUTLER_V5_MCP_ENABLED=0 \
  BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
    "$BIN_DIR/butler" start --daemon --env "$ENV_FILE" >"$LOG" 2>&1 || true
  local body=""
  for _ in $(seq 1 60); do
    body="$(curl -fsS "$API/health" 2>/dev/null || true)"
    if contract health --url "$API/health" --require-version "$1" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "upgrade-smoke: health timeout waiting for $1" >&2
  tail -n 80 "$LOG" >&2 || true
  echo "last health body: $body" >&2
  exit 1
}

stop_server() {
  HOME="$TMP/home" "$BIN_DIR/butler" stop --env "$ENV_FILE" >/dev/null 2>&1 || true
  if command -v fuser >/dev/null 2>&1; then
    for _ in $(seq 1 20); do
      fuser "${PORT}/tcp" >/dev/null 2>&1 || break
      sleep 0.5
    done
  else
    sleep 1
  fi
}

assert_memory() {
  curl -fsS "$API/v1/owner/memories?subject=upgrade-smoke&limit=20" \
    | grep -q "$MARKER" || {
      echo "upgrade-smoke: durable memory marker missing after $1" >&2
      exit 1
    }
}

# 1) 安装 N-1 并写入数据
install_version "$PREV_TARBALL" "$PREV_VERSION"
start_server "$PREV_VERSION"
curl -fsS -X POST "$API/v1/owner/memories" \
  -H 'content-type: application/json' \
  -d "{\"subject\":\"upgrade-smoke\",\"content\":\"$MARKER\",\"status\":\"confirmed\"}" \
  >/dev/null
assert_memory "$PREV_VERSION install"
FP_BEFORE="$(config_fingerprint)"
stop_server
cp -a "$DATA_DIR" "$TMP/data.bak"
echo "upgrade-smoke: N-1 ready ($PREV_VERSION), data backed up"

# 2) 原地升级到 N
install_version "$CUR_TARBALL" "$CUR_VERSION"
[[ "$(config_fingerprint)" == "$FP_BEFORE" ]] || {
  echo "upgrade-smoke: env config changed during upgrade" >&2
  exit 1
}
start_server "$CUR_VERSION"
assert_memory "$CUR_VERSION upgrade"
# 升级后必须仍然保留用户配置，并生成结构化配置入口（判定走部署契约）。
"$BIN_DIR/butler" config show --json --config "$APP_DIR/config.yaml" --env "$ENV_FILE" \
  >"$TMP/config-after-upgrade.json"
contract config --file "$APP_DIR/config.yaml" --json "$TMP/config-after-upgrade.json" \
  --credentials "$APP_DIR/credentials.yaml" --require-provider deepseek \
  --require-model deepseek-v4-flash
contract layout --app-dir "$APP_DIR" --config "$APP_DIR/config.yaml" \
  --credentials "$APP_DIR/credentials.yaml"
stop_server
echo "upgrade-smoke: upgrade PASS ($PREV_VERSION -> $CUR_VERSION)"

# 3) 恢复升级前数据并回滚到 N-1
rm -rf "$DATA_DIR"
mv "$TMP/data.bak" "$DATA_DIR"
install_version "$PREV_TARBALL" "$PREV_VERSION"
start_server "$PREV_VERSION"
assert_memory "$PREV_VERSION rollback"
stop_server
echo "upgrade-smoke: rollback PASS ($CUR_VERSION -> $PREV_VERSION)"
echo "upgrade-smoke: PASS"

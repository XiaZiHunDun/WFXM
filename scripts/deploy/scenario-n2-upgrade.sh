#!/usr/bin/env bash
# N-2 → N-1 → N 连续升级 + 升级中断回滚。
#
# 用法：
#   bash scripts/deploy/scenario-n2-upgrade.sh \
#     <n2-assets> <n2-tag> <n1-assets> <n1-tag> <current-assets> <current-tag>
#   例：bash scripts/deploy/scenario-n2-upgrade.sh \
#     /tmp/rc27-assets v0.1.0-rc.27 /tmp/rc28-assets v0.1.0-rc.28 .release-assets v0.1.0-rc.29
#
# 历史版本由 scripts/deploy/build-tag-tarball.mjs 从 git tag 现场构建（不依赖 Release）。
#
# 两段：
#   A. 连续升级：装 N-2 → 升 N-1 → 升 N；每一步都要求 /health 版本正确、
#      PGlite 数据与持久记忆还在、用户配置（env / config.yaml）不被改写、
#      versions/ 被裁剪到「当前 + 上一个」。
#   B. 升级中断：用一个「能解压、但执行即失败」的 tarball 触发安装器自身的
#      rollback（不靠 kill -9 制造时序抖动）：current 必须指回 N-1、旧版本
#      自动恢复运行、数据与记忆不受影响。
#
# 全程隔离 HOME、安装目录、数据目录与端口，不影响真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ $# -ne 6 ]]; then
  echo "usage: $0 <n2-assets> <n2-tag> <n1-assets> <n1-tag> <current-assets> <current-tag>" >&2
  exit 2
fi
N2_ASSETS="$1"
N2_TAG="$2"
N1_ASSETS="$3"
N1_TAG="$4"
CUR_ASSETS="$5"
CUR_TAG="$6"
N2_VERSION="${N2_TAG#v}"
N1_VERSION="${N1_TAG#v}"
CUR_VERSION="${CUR_TAG#v}"
N2_TARBALL="$N2_ASSETS/wfxm-$N2_VERSION.tgz"
N1_TARBALL="$N1_ASSETS/wfxm-$N1_VERSION.tgz"
CUR_TARBALL="$CUR_ASSETS/wfxm-$CUR_VERSION.tgz"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-n2-smoke.XXXXXX")"
MARKER="n2-smoke-$(date +%s)"
FAILED=0

# 日志留存 + 空闲端口（见 scripts/deploy/smoke-common.sh）。
. "$ROOT/scripts/deploy/smoke-common.sh"

# 两个阶段各用一套目录/端口，互不干扰。
APP=""
BIN=""
ENV_FILE=""
DATA_DIR=""
LOG=""
PORT=""
WS_PORT=""
API=""

cleanup() {
  for app in "$TMP/a/app" "$TMP/b/app"; do
    [[ -x "$app/bin/butler" ]] && HOME="$TMP/home" "$app/bin/butler" stop >/dev/null 2>&1 || true
  done
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${A_PORT:-3110}/tcp" "${A_WS_PORT:-3111}/tcp" \
      "${B_PORT:-3112}/tcp" "${B_WS_PORT:-3113}/tcp" >/dev/null 2>&1 || true
  fi
  preserve_smoke_logs "$TMP"
  rm -rf "$TMP"
}
trap cleanup EXIT

contract() {
  ( cd "$ROOT" && pnpm exec tsx scripts/deploy/contract.ts "$@" )
}

ok() { echo "n2-smoke: PASS [$1] $2"; }
bad() { echo "n2-smoke: FAIL [$1] $2" >&2; FAILED=1; }

expect_message() {
  local label="$1" log="$2" pattern="$3"
  if grep -q -- "$pattern" "$log"; then
    ok "$label" "拒绝并给出可读原因：$pattern"
  else
    bad "$label" "日志缺少「$pattern」"
    tail -n 40 "$log" >&2 || true
  fi
}

for f in "$N2_TARBALL" "$N1_TARBALL" "$CUR_TARBALL"; do
  [[ -f "$f" ]] || { echo "n2-smoke: missing $f" >&2; exit 1; }
done

mkdir -p "$TMP/home"

# 每个阶段一个隔离 env：同样的模型凭据，端口不同。
write_env() {
  local file="$1" port="$2" ws_port="$3"
  mkdir -p "$(dirname "$file")"
  cat >"$file" <<EOF
DEEPSEEK_API_KEY=sk-test
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=n2-smoke-secret
BUTLER_V5_ILINK_ENABLED=0
PORT=$port
WS_PORT=$ws_port
EOF
  chmod 600 "$file"
}

use_phase() {
  local name="$1" port="$2" ws_port="$3"
  APP="$TMP/$name/app"
  BIN="$APP/bin"
  ENV_FILE="$TMP/$name/env"
  DATA_DIR="$TMP/$name/data"
  LOG="$TMP/$name/server.log"
  PORT="$port"
  WS_PORT="$ws_port"
  API="http://127.0.0.1:$PORT"
  write_env "$ENV_FILE" "$PORT" "$WS_PORT"
}

install_version() {
  local tarball="$1" label="$2"
  echo "n2-smoke: installing $label from $(basename "$tarball")"
  if ! HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
    --tarball "$tarball" \
    --dir "$APP" \
    --bin-dir "$BIN" \
    --env-file "$ENV_FILE" \
    --data-dir "$DATA_DIR" \
    --port "$PORT" --ws-port "$WS_PORT" \
    --no-setup >"$TMP/install-$label.log" 2>&1; then
    cat "$TMP/install-$label.log" >&2
    bad "install-$label" "安装失败"
    return 1
  fi
  ok "install-$label" "wfxm@$label 安装成功"
}

start_server() {
  : >"$LOG"
  HOME="$TMP/home" \
  NODE_ENV=production \
  BUTLER_V5_MCP_ENABLED=0 \
  BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
    "$BIN/butler" start --daemon --env "$ENV_FILE" >"$LOG" 2>&1 || true
  wait_health "$1"
}

# 只等 /health，不主动启动：用于验证「安装器回滚时自动重启旧版本」。
wait_health() {
  for _ in $(seq 1 60); do
    if contract health --url "$API/health" --require-version "$1" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "n2-smoke: health timeout waiting for $1" >&2
  tail -n 80 "$LOG" >&2 || true
  return 1
}

stop_server() {
  HOME="$TMP/home" "$BIN/butler" stop --env "$ENV_FILE" >/dev/null 2>&1 || true
  if command -v fuser >/dev/null 2>&1; then
    for _ in $(seq 1 20); do
      fuser "${PORT}/tcp" >/dev/null 2>&1 || return 0
      sleep 0.5
    done
  else
    sleep 1
  fi
}

write_marker() {
  curl -fsS -X POST "$API/v1/owner/memories" \
    -H 'content-type: application/json' \
    -d "{\"subject\":\"n2-smoke\",\"content\":\"$MARKER\",\"status\":\"confirmed\"}" \
    >/dev/null
}

assert_marker() {
  local label="$1"
  if curl -fsS "$API/v1/owner/memories?subject=n2-smoke&limit=20" | grep -q "$MARKER"; then
    ok "$label" "持久记忆仍在"
  else
    bad "$label" "升级后找不到记忆 $MARKER"
  fi
}

config_fingerprint() {
  grep -E '^(DEEPSEEK_API_KEY|BUTLER_V5_MODEL_|BUTLER_V5_INBOUND_SHARED_SECRET|BUTLER_V5_ILINK_ENABLED)=' \
    "$ENV_FILE" | sha256sum | awk '{print $1}'
}

assert_layout() {
  local label="$1"
  if contract layout --app-dir "$APP" --config "$APP/config.yaml" \
    --credentials "$APP/credentials.yaml" >/dev/null 2>&1; then
    ok "$label" "config.yaml / credentials.yaml 存在且 0600"
  else
    bad "$label" "安装产物布局不符合部署契约"
    contract layout --app-dir "$APP" --config "$APP/config.yaml" \
      --credentials "$APP/credentials.yaml" >&2 || true
  fi
}

# ── A. N-2 → N-1 → N 连续升级 ──────────────────────────
echo "n2-smoke: [A1] install $N2_VERSION"
A_PORT="${SMOKE_N2_PORT:-$(pick_free_port)}"
A_WS_PORT="${SMOKE_N2_WS_PORT:-$(pick_free_port "$A_PORT")}"
use_phase a "$A_PORT" "$A_WS_PORT"
install_version "$N2_TARBALL" "$N2_VERSION"
[[ -f "$APP/current/index.js" ]] || { echo "n2-smoke: no current after install" >&2; exit 1; }
FP_BEFORE="$(config_fingerprint)"

if start_server "$N2_VERSION"; then
  ok "start-$N2_VERSION" "健康检查通过（$N2_VERSION）"
  write_marker
  assert_marker "seed-$N2_VERSION"
  stop_server
else
  bad "start-$N2_VERSION" "健康检查超时"
fi

echo "n2-smoke: [A2] upgrade $N2_VERSION -> $N1_VERSION"
if install_version "$N1_TARBALL" "$N1_VERSION"; then
  [[ "$(config_fingerprint)" == "$FP_BEFORE" ]] &&
    ok "upgrade-$N1_VERSION" "env 配置未被改写" || bad "upgrade-$N1_VERSION" "env 配置被改写"
  if start_server "$N1_VERSION"; then
    ok "start-$N1_VERSION" "健康检查通过（$N1_VERSION）"
    assert_marker "upgrade-$N1_VERSION"
    assert_layout "upgrade-$N1_VERSION"
    stop_server
  else
    bad "start-$N1_VERSION" "健康检查超时"
  fi
fi

echo "n2-smoke: [A3] upgrade $N1_VERSION -> $CUR_VERSION"
if install_version "$CUR_TARBALL" "$CUR_VERSION"; then
  [[ "$(config_fingerprint)" == "$FP_BEFORE" ]] &&
    ok "upgrade-$CUR_VERSION" "env 配置未被改写" || bad "upgrade-$CUR_VERSION" "env 配置被改写"
  if start_server "$CUR_VERSION"; then
    ok "start-$CUR_VERSION" "健康检查通过（$CUR_VERSION）"
    assert_marker "upgrade-$CUR_VERSION"
    assert_layout "upgrade-$CUR_VERSION"
    # 当前版本才有的结构化配置入口：旧版本模型配置必须迁进 config.yaml。
    "$BIN/butler" config show --json --config "$APP/config.yaml" --env "$ENV_FILE" \
      >"$TMP/config.json" 2>/dev/null || true
    if [[ -s "$TMP/config.json" ]]; then
      if contract config --file "$APP/config.yaml" --json "$TMP/config.json" \
        --credentials "$APP/credentials.yaml" --require-provider deepseek \
        --require-model deepseek-v4-flash >/dev/null 2>&1; then
        ok "config-$CUR_VERSION" "config.yaml 通过部署契约（含模型迁移）"
      else
        bad "config-$CUR_VERSION" "config.yaml 未通过部署契约"
      fi
    else
      bad "config-$CUR_VERSION" "config show --json 无输出"
    fi
    stop_server
  else
    bad "start-$CUR_VERSION" "健康检查超时"
  fi
fi

if [[ "$("$BIN/butler" --version)" == "$CUR_VERSION" ]]; then
  ok "version-$CUR_VERSION" "启动器版本正确"
else
  bad "version-$CUR_VERSION" "启动器版本不是 $CUR_VERSION"
fi
CURRENT_TARGET="$(basename "$(readlink -f "$APP/current" 2>/dev/null || true)")"
[[ "$CURRENT_TARGET" == "$CUR_VERSION" ]] &&
  ok "current-$CUR_VERSION" "current 指向 $CUR_VERSION" ||
  bad "current-$CUR_VERSION" "current 指向 $CURRENT_TARGET"
VERSION_DIRS="$(ls -1 "$APP/versions" 2>/dev/null | wc -l | tr -d ' ')"
if [[ "$VERSION_DIRS" -eq 2 ]]; then
  ok "prune" "versions/ 保留 2 个（当前 + 上一个）"
else
  bad "prune" "versions/ 保留 $VERSION_DIRS 个，期望 2"
fi

# ── B. 升级中断回滚 ────────────────────────────────────
echo "n2-smoke: [B1] install $N1_VERSION as rollback target"
B_PORT="${SMOKE_N2_ROLLBACK_PORT:-$(pick_free_port "$A_PORT" "$A_WS_PORT")}"
B_WS_PORT="${SMOKE_N2_ROLLBACK_WS_PORT:-$(pick_free_port "$A_PORT" "$A_WS_PORT" "$B_PORT")}"
use_phase b "$B_PORT" "$B_WS_PORT"
install_version "$N1_TARBALL" "$N1_VERSION"
FP_B="$(config_fingerprint)"

# 造一个「能解压、但一执行就失败」的包：解压 N 的 tarball，把入口换成退出码 3。
echo "n2-smoke: [B2] craft broken tarball (extracts, fails on execution)"
rm -rf "$TMP/broken-pkg"
mkdir -p "$TMP/broken-pkg"
tar -xzf "$CUR_TARBALL" -C "$TMP/broken-pkg"
printf 'process.exit(3)\n' >"$TMP/broken-pkg/package/index.js"
tar -czf "$TMP/broken.tgz" -C "$TMP/broken-pkg" package
# 校验和必须对，才能走到「切换 current → 启动校验失败 → 回滚」这段路径。
BROKEN_SHA="$(sha256sum "$TMP/broken.tgz" | awk '{print $1}')"

if ! start_server "$N1_VERSION"; then
  echo "n2-smoke: rollback target failed to start; aborting phase B" >&2
  exit 1
fi
write_marker
assert_marker "seed-$N1_VERSION"

echo "n2-smoke: [B3] interrupted upgrade (installer must roll back)"
set +e
HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
  --tarball "$TMP/broken.tgz" \
  --sha256 "$BROKEN_SHA" \
  --dir "$APP" \
  --bin-dir "$BIN" \
  --env-file "$ENV_FILE" \
  --data-dir "$DATA_DIR" \
  --port "$PORT" --ws-port "$WS_PORT" \
  --no-setup >"$TMP/install-broken.log" 2>&1
BROKEN_CODE=$?
set -e

if [[ "$BROKEN_CODE" -eq 0 ]]; then
  bad interrupt "坏包安装仍然成功（退出码 0）"
else
  expect_message interrupt "$TMP/install-broken.log" "安装后无法执行 wfxm --version"
  expect_message interrupt "$TMP/install-broken.log" "已回滚到 $N1_VERSION"
fi
[[ ! -e "$APP/current.new" ]] &&
  ok interrupt "未残留 current.new" || bad interrupt "残留 current.new"

CURRENT_TARGET="$(basename "$(readlink -f "$APP/current" 2>/dev/null || true)")"
[[ "$CURRENT_TARGET" == "$N1_VERSION" ]] &&
  ok interrupt "current 已回滚到 $N1_VERSION" ||
  bad interrupt "current 指向 $CURRENT_TARGET（期望 $N1_VERSION）"

if [[ "$("$BIN/butler" --version)" == "$N1_VERSION" ]]; then
  ok interrupt "启动器仍可执行且版本为 $N1_VERSION"
else
  bad interrupt "回滚后启动器版本不对"
fi
[[ "$(config_fingerprint)" == "$FP_B" ]] &&
  ok interrupt "env 配置未被改写" || bad interrupt "env 配置被改写"
[[ -f "$DATA_DIR/PG_VERSION" ]] &&
  ok interrupt "数据目录未被破坏" || bad interrupt "数据目录被破坏"

# 回滚时安装器会自动重启旧版本（升级前服务在跑）；这里只等 /health，不主动启动。
if wait_health "$N1_VERSION"; then
  ok interrupt "旧版本已自动恢复运行（$N1_VERSION）"
  assert_marker "interrupt"
  stop_server
else
  bad interrupt "回滚后旧版本未能自动恢复运行"
fi

if [[ "$FAILED" -ne 0 ]]; then
  echo "n2-smoke: FAILED" >&2
  exit 1
fi
echo "n2-smoke: PASS ($N2_VERSION -> $N1_VERSION -> $CUR_VERSION + interrupted upgrade rollback)"

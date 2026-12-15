#!/usr/bin/env bash
# 部署故障注入（5 例）：部署失败必须是「显式拒绝 + 可读原因 + 不留半成品」，
# 而不是静默半装、带病启动或留下一堆孤儿进程。
#
# 用法：
#   bash scripts/deploy/scenario-faults.sh [assets-dir]
#   例：pnpm package:release -- --out .release-assets && pnpm test:deploy:faults
#
# 5 个用例：
#   1. 校验和错误        → install.sh 退出非 0，不产出 current / versions / config
#   2. 端口被占用        → 显式 --port 时退出非 0，不产出半装目录
#   3. 配置有 ERROR      → butler start 拒绝启动，不留 pid / 监听
#   4. 缺凭据            → doctor --require-llm 退出非 0
#   5. 权限非 0600       → 部署契约 layout 判定失败，改回 600 后通过
#
# 全程隔离 HOME、安装目录、数据目录与端口，不影响真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ASSETS="${1:-$ROOT/.release-assets}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
TARBALL="$ASSETS/wfxm-$VERSION.tgz"

# 日志留存 + 空闲端口（见 scripts/deploy/smoke-common.sh）。
. "$ROOT/scripts/deploy/smoke-common.sh"
BASE_PORT="${SMOKE_FAULT_PORT:-$(pick_free_port)}"
BASE_WS_PORT="${SMOKE_FAULT_WS_PORT:-$(pick_free_port "$BASE_PORT")}"
START_PORT="${SMOKE_FAULT_START_PORT:-$(pick_free_port "$BASE_PORT" "$BASE_WS_PORT")}"
START_WS_PORT="${SMOKE_FAULT_START_WS_PORT:-$(pick_free_port "$BASE_PORT" "$BASE_WS_PORT" "$START_PORT")}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-faults.XXXXXX")"
BUSY_PID=""
FAILED=0

cleanup() {
  if [[ -n "$BUSY_PID" ]] && kill -0 "$BUSY_PID" 2>/dev/null; then
    kill "$BUSY_PID" 2>/dev/null || true
  fi
  if command -v fuser >/dev/null 2>&1; then
    fuser -k "${BASE_PORT}/tcp" "${BASE_WS_PORT}/tcp" \
      "${START_PORT}/tcp" "${START_WS_PORT}/tcp" >/dev/null 2>&1 || true
  fi
  preserve_smoke_logs "$TMP"
  rm -rf "$TMP"
}
trap cleanup EXIT

# 部署契约校验（唯一事实源：packages/ports/src/core/deploy-contract.ts）。
contract() {
  ( cd "$ROOT" && pnpm exec tsx scripts/deploy/contract.ts "$@" )
}

ok() { echo "faults: PASS [$1] $2"; }
bad() { echo "faults: FAIL [$1] $2" >&2; FAILED=1; }

expect_message() {
  local label="$1" log="$2" pattern="$3"
  if grep -q -- "$pattern" "$log"; then
    ok "$label" "拒绝并给出可读原因：$pattern"
  else
    bad "$label" "日志缺少「$pattern」"
    tail -n 40 "$log" >&2 || true
  fi
}

# 失败场景的核心不变量：没有 current 软链、没有已安装版本、没有配置文件。
assert_no_partial_install() {
  local label="$1" dir="$2"
  if [[ -e "$dir/current" ]]; then
    bad "$label" "残留 $dir/current"
    return
  fi
  if [[ -d "$dir/versions" ]] && compgen -G "$dir/versions/*" >/dev/null; then
    bad "$label" "残留已安装版本：$(ls "$dir/versions")"
    return
  fi
  if [[ -f "$dir/config.yaml" || -f "$dir/credentials.yaml" ]]; then
    bad "$label" "残留配置文件"
    return
  fi
  ok "$label" "未产出半装目录（无 current / versions / config）"
}

[[ -f "$TARBALL" ]] || { echo "faults: missing $TARBALL" >&2; exit 1; }
[[ -f "$ASSETS/SHA256SUMS" ]] || { echo "faults: missing $ASSETS/SHA256SUMS" >&2; exit 1; }

# ── 夹具：一次正常安装，供 3/4/5 使用 ───────────────────
mkdir -p "$TMP/home"
cat >"$TMP/base-env" <<'EOF'
DEEPSEEK_API_KEY=sk-test
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=faults-secret
BUTLER_V5_ILINK_ENABLED=0
EOF
chmod 600 "$TMP/base-env"

echo "faults: installing fixture wfxm@$VERSION"
if ! HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
  --tarball "$TARBALL" \
  --dir "$TMP/base" \
  --bin-dir "$TMP/base/bin" \
  --env-file "$TMP/base-env" \
  --data-dir "$TMP/base/data" \
  --port "$BASE_PORT" --ws-port "$BASE_WS_PORT" \
  --no-setup >"$TMP/base-install.log" 2>&1; then
  cat "$TMP/base-install.log" >&2
  echo "faults: fixture install failed" >&2
  exit 1
fi
[[ -f "$TMP/base/current/index.js" ]] || {
  echo "faults: fixture install has no current/index.js" >&2
  exit 1
}
cp "$TMP/base/config.yaml" "$TMP/base-config.bak"
cp "$TMP/base/credentials.yaml" "$TMP/base-credentials.bak"

# ── 1. 校验和错误 ──────────────────────────────────────
echo "faults: [1/5] checksum mismatch"
BAD_SHA="$(printf '0%.0s' {1..64})"
if HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
  --tarball "$TARBALL" --sha256 "$BAD_SHA" \
  --dir "$TMP/bad-sha" --bin-dir "$TMP/bad-sha/bin" \
  --env-file "$TMP/bad-sha/env" --data-dir "$TMP/bad-sha/data" \
  --port "$BASE_PORT" --ws-port "$BASE_WS_PORT" \
  --no-setup >"$TMP/bad-sha.log" 2>&1; then
  bad checksum "校验和不匹配时安装器仍然成功（退出码 0）"
else
  expect_message checksum "$TMP/bad-sha.log" "SHA256 校验失败"
fi
assert_no_partial_install checksum "$TMP/bad-sha"

# ── 2. 端口被占用 ──────────────────────────────────────
echo "faults: [2/5] port already in use"
node -e '
const net = require("node:net")
const server = net.createServer()
server.listen(0, "127.0.0.1", () => console.log(server.address().port))
setTimeout(() => process.exit(0), 120000)
' >"$TMP/busy.port" &
BUSY_PID=$!
for _ in $(seq 1 50); do
  [[ -s "$TMP/busy.port" ]] && break
  sleep 0.1
done
BUSY_PORT="$(head -n 1 "$TMP/busy.port" 2>/dev/null || true)"
if [[ -z "$BUSY_PORT" ]]; then
  bad port "无法预留占用端口（node 监听启动失败）"
else
  if HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
    --tarball "$TARBALL" \
    --dir "$TMP/busy-port" --bin-dir "$TMP/busy-port/bin" \
    --env-file "$TMP/busy-port/env" --data-dir "$TMP/busy-port/data" \
    --port "$BUSY_PORT" --ws-port "$BASE_WS_PORT" \
    --no-setup >"$TMP/busy-port.log" 2>&1; then
    bad port "显式端口被占用时安装器仍然成功（退出码 0）"
  else
    expect_message port "$TMP/busy-port.log" "已被占用"
  fi
  assert_no_partial_install port "$TMP/busy-port"
fi

# ── 3. 配置有 ERROR 拒绝启动 ───────────────────────────
echo "faults: [3/5] config with ERROR refuses to start"
cat >"$TMP/base/config.yaml" <<EOF
version: 2
server:
  port: $START_PORT
  wsPort: $START_WS_PORT
model:
  plan: deepseek-v4-flash
EOF
chmod 600 "$TMP/base/config.yaml"

set +e
HOME="$TMP/home" timeout 20 "$TMP/base/bin/butler" start \
  --env "$TMP/base-env" --config "$TMP/base/config.yaml" >"$TMP/start-invalid.log" 2>&1
START_CODE=$?
set -e

if [[ "$START_CODE" -eq 0 ]]; then
  bad config-error "配置有 ERROR 时 start 仍然退出 0"
elif [[ "$START_CODE" -eq 124 ]]; then
  bad config-error "start 没有拒绝，20s 后仍在运行（超时）"
else
  expect_message config-error "$TMP/start-invalid.log" "已拒绝启动"
fi

if [[ -f "$TMP/base/butler.pid" ]]; then
  bad config-error "失败后残留 pid 文件"
else
  ok config-error "未留下 pid 文件"
fi
if curl -fsS "http://127.0.0.1:$START_PORT/health" >/dev/null 2>&1; then
  bad config-error "失败后仍有进程监听 $START_PORT"
else
  ok config-error "无进程监听 $START_PORT"
fi

# --daemon 同样要在 fork 之前拒绝，避免留下后台孤儿进程。
set +e
HOME="$TMP/home" timeout 20 "$TMP/base/bin/butler" start --daemon \
  --env "$TMP/base-env" --config "$TMP/base/config.yaml" >"$TMP/start-invalid-daemon.log" 2>&1
DAEMON_CODE=$?
set -e
if [[ "$DAEMON_CODE" -eq 0 ]]; then
  bad config-error-daemon "配置有 ERROR 时 start --daemon 仍然退出 0"
else
  expect_message config-error-daemon "$TMP/start-invalid-daemon.log" "已拒绝启动"
fi
if [[ -f "$TMP/base/butler.pid" ]]; then
  bad config-error-daemon "失败后残留 pid 文件"
else
  ok config-error-daemon "未留下后台进程"
fi

# 恢复夹具配置，后续场景继续用。
cp "$TMP/base-config.bak" "$TMP/base/config.yaml"
chmod 600 "$TMP/base/config.yaml"

# ── 4. 缺凭据 ──────────────────────────────────────────
echo "faults: [4/5] missing credentials"
mkdir -p "$TMP/no-key"
cat >"$TMP/no-key/env" <<'EOF'
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=faults-secret
BUTLER_V5_ILINK_ENABLED=0
EOF
chmod 600 "$TMP/no-key/env"
if ! BUTLER_ENV_FILE="$TMP/no-key/env" HOME="$TMP/home" \
  "$TMP/base/bin/butler" init --yes --no-doctor \
  --config "$TMP/no-key/config.yaml" >"$TMP/no-key-init.log" 2>&1; then
  bad credentials "无凭据时 init --yes 失败（夹具不成立）"
  tail -n 20 "$TMP/no-key-init.log" >&2 || true
else
  set +e
  HOME="$TMP/home" "$TMP/base/bin/butler" doctor --no-api --require-llm \
    --env "$TMP/no-key/env" --config "$TMP/no-key/config.yaml" \
    >"$TMP/no-key-doctor.log" 2>&1
  NOKEY_CODE=$?
  set -e
  if [[ "$NOKEY_CODE" -eq 0 ]]; then
    bad credentials "缺凭据时 doctor --require-llm 仍然通过"
  else
    expect_message credentials "$TMP/no-key-doctor.log" "doctor: FAILED"
  fi
  if grep -q "llm" "$TMP/no-key-doctor.log"; then
    ok credentials "自检指出 llm 未配置"
  else
    bad credentials "自检没有指出 llm 问题"
    cat "$TMP/no-key-doctor.log" >&2 || true
  fi
fi

# ── 5. 权限非 0600 ─────────────────────────────────────
echo "faults: [5/5] artifact permissions"
mkdir -p "$TMP/perm"
cp "$TMP/base-config.bak" "$TMP/perm/config.yaml"
cp "$TMP/base-credentials.bak" "$TMP/perm/credentials.yaml"
chmod 644 "$TMP/perm/config.yaml" "$TMP/perm/credentials.yaml"

if contract layout --app-dir "$TMP/perm" \
  --config "$TMP/perm/config.yaml" --credentials "$TMP/perm/credentials.yaml" \
  >"$TMP/perm.log" 2>&1; then
  bad permissions "644 仍然通过部署契约"
else
  expect_message permissions "$TMP/perm.log" "must be 600"
fi

# 用户侧也要能看到权限问题（doctor 的 credentials 检查只提示、不阻断）。
HOME="$TMP/home" "$TMP/base/bin/butler" doctor --no-api \
  --env "$TMP/base-env" --config "$TMP/perm/config.yaml" >"$TMP/perm-doctor.log" 2>&1 || true
if grep -q "应为 600" "$TMP/perm-doctor.log"; then
  ok permissions "doctor 提示 credentials 权限应为 600"
else
  bad permissions "doctor 没有提示 credentials 权限"
  tail -n 20 "$TMP/perm-doctor.log" >&2 || true
fi

chmod 600 "$TMP/perm/config.yaml" "$TMP/perm/credentials.yaml"
if contract layout --app-dir "$TMP/perm" \
  --config "$TMP/perm/config.yaml" --credentials "$TMP/perm/credentials.yaml" \
  >"$TMP/perm-ok.log" 2>&1; then
  ok permissions "改回 0600 后通过（失败确实由权限位触发）"
else
  bad permissions "0600 的正确布局仍然失败"
  cat "$TMP/perm-ok.log" >&2 || true
fi

if [[ "$FAILED" -ne 0 ]]; then
  echo "faults: FAILED" >&2
  exit 1
fi
echo "faults: PASS (5/5, wfxm@$VERSION)"

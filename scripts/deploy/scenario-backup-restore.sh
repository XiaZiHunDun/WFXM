#!/usr/bin/env bash
# 备份 → 破坏 → 恢复 端到端。
#
# 用法：
#   bash scripts/deploy/scenario-backup-restore.sh [assets-dir]
#   例：pnpm package:release -- --out .release-assets && pnpm test:deploy:restore
#
# 断言链：
#   1. 运行中备份必须拒绝（避免复制活动数据库）
#   2. 停止后备份成功，manifest 通过部署契约，pglite / 附件都在备份里
#   3. 备份目标非空必须拒绝
#   4. 删掉数据后 restore 能把数据库与附件恢复回来（重启后记忆仍在）
#   5. 坏 manifest 的备份必须拒绝，且不破坏现有数据
#   6. 覆盖式 restore 会把旧数据改名保留（.pre-restore-*），再启动数据仍正确
#
# 全程隔离 HOME、安装目录、数据目录与端口，不影响真实 butler 服务。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ASSETS="${1:-$ROOT/.release-assets}"
VERSION="$(node -p "require('$ROOT/package.json').version")"
TARBALL="$ASSETS/wfxm-$VERSION.tgz"

# 日志留存 + 空闲端口（见 scripts/deploy/smoke-common.sh）。
. "$ROOT/scripts/deploy/smoke-common.sh"
PORT="${SMOKE_RESTORE_PORT:-$(pick_free_port)}"
WS_PORT="${SMOKE_RESTORE_WS_PORT:-$(pick_free_port "$PORT")}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/wfxm-restore-smoke.XXXXXX")"
APP="$TMP/app"
BIN="$APP/bin"
ENV_FILE="$TMP/env"
DATA_DIR="$APP/data"
LOG="$TMP/server.log"
API="http://127.0.0.1:$PORT"
MARKER="restore-e2e-$(date +%s)"
FAILED=0

cleanup() {
  HOME="$TMP/home" "$BIN/butler" stop --env "$ENV_FILE" >/dev/null 2>&1 || true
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

ok() { echo "restore-smoke: PASS [$1] $2"; }
bad() { echo "restore-smoke: FAIL [$1] $2" >&2; FAILED=1; }

expect_message() {
  local label="$1" log="$2" pattern="$3"
  if grep -q -- "$pattern" "$log"; then
    ok "$label" "拒绝并给出可读原因：$pattern"
  else
    bad "$label" "日志缺少「$pattern」"
    tail -n 40 "$log" >&2 || true
  fi
}

[[ -f "$TARBALL" ]] || { echo "restore-smoke: missing $TARBALL" >&2; exit 1; }
[[ -f "$ASSETS/SHA256SUMS" ]] || { echo "restore-smoke: missing $ASSETS/SHA256SUMS" >&2; exit 1; }

mkdir -p "$TMP/home"
cat >"$ENV_FILE" <<'EOF'
DEEPSEEK_API_KEY=sk-test
BUTLER_V5_MODEL_PLAN=deepseek-v4-flash
BUTLER_V5_MODEL_EXEC=deepseek-v4-flash
BUTLER_V5_MODEL_INTAKE=deepseek-v4-flash
BUTLER_V5_INBOUND_SHARED_SECRET=restore-smoke-secret
BUTLER_V5_ILINK_ENABLED=0
EOF
chmod 600 "$ENV_FILE"

echo "restore-smoke: installing wfxm@$VERSION"
if ! HOME="$TMP/home" bash "$ROOT/scripts/install.sh" \
  --tarball "$TARBALL" \
  --dir "$APP" \
  --bin-dir "$BIN" \
  --env-file "$ENV_FILE" \
  --data-dir "$DATA_DIR" \
  --port "$PORT" --ws-port "$WS_PORT" \
  --no-setup >"$TMP/install.log" 2>&1; then
  cat "$TMP/install.log" >&2
  exit 1
fi

start_server() {
  : >"$LOG"
  HOME="$TMP/home" \
  NODE_ENV=production \
  BUTLER_V5_MCP_ENABLED=0 \
  BUTLER_V5_RUN_NOTIFY_ENABLED=0 \
    "$BIN/butler" start --daemon --env "$ENV_FILE" >"$LOG" 2>&1 || true
  for _ in $(seq 1 60); do
    if contract health --url "$API/health" --require-version "$VERSION" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "restore-smoke: health timeout" >&2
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
    -d "{\"subject\":\"restore-e2e\",\"content\":\"$MARKER\",\"status\":\"confirmed\"}" \
    >/dev/null
}

assert_marker() {
  local label="$1"
  if curl -fsS "$API/v1/owner/memories?subject=restore-e2e&limit=20" | grep -q "$MARKER"; then
    ok "$label" "记忆 $MARKER 可读"
  else
    bad "$label" "恢复后找不到记忆 $MARKER"
  fi
}

# ── 1. 造数据 ──────────────────────────────────────────
echo "restore-smoke: [1/6] seed data"
start_server
write_marker
assert_marker seed
printf 'restore-e2e attachment\n' >"$APP/attachments/note.txt"
[[ -f "$APP/attachments/note.txt" ]] || { echo "restore-smoke: attachment seed failed" >&2; exit 1; }

# ── 2. 运行中备份必须拒绝 ──────────────────────────────
echo "restore-smoke: [2/6] backup while running"
if HOME="$TMP/home" "$BIN/butler" backup \
  --output "$TMP/backup-running" --env "$ENV_FILE" >"$TMP/backup-running.log" 2>&1; then
  bad backup-running "服务运行时备份仍然成功（可能复制了活动数据库）"
else
  expect_message backup-running "$TMP/backup-running.log" "still running"
fi
if [[ -d "$TMP/backup-running" ]] && [[ -n "$(ls -A "$TMP/backup-running")" ]]; then
  bad backup-running "拒绝后仍产出了备份内容"
else
  ok backup-running "未产出备份内容"
fi

stop_server

# ── 3. 备份 + manifest 契约 ────────────────────────────
echo "restore-smoke: [3/6] backup and manifest contract"
if ! HOME="$TMP/home" "$BIN/butler" backup \
  --output "$TMP/backup-1" --env "$ENV_FILE" >"$TMP/backup.log" 2>&1; then
  cat "$TMP/backup.log" >&2
  bad backup "备份失败"
else
  ok backup "备份成功"
fi
if [[ -f "$TMP/backup-1/manifest.json" ]]; then
  if contract backup --file "$TMP/backup-1/manifest.json" >/dev/null; then
    ok backup "manifest 通过部署契约"
  else
    bad backup "manifest 未通过部署契约"
  fi
else
  bad backup "manifest.json 缺失"
fi
[[ -d "$TMP/backup-1/pglite" ]] && ok backup "pglite 数据已打包" || bad backup "备份缺少 pglite/"
[[ -f "$TMP/backup-1/attachments/note.txt" ]] &&
  ok backup "附件已打包" || bad backup "备份缺少 attachments/note.txt"

if HOME="$TMP/home" "$BIN/butler" backup \
  --output "$TMP/backup-1" --env "$ENV_FILE" >"$TMP/backup-nonempty.log" 2>&1; then
  bad backup-nonempty "目标非空时备份仍然成功"
else
  expect_message backup-nonempty "$TMP/backup-nonempty.log" "not empty"
fi

# ── 4. 破坏 + 恢复 ─────────────────────────────────────
echo "restore-smoke: [4/6] destroy and restore"
rm -rf "$DATA_DIR" "$APP/memory" "$APP/attachments"
if [[ -e "$DATA_DIR" ]]; then
  bad restore "破坏步骤没有删掉数据目录（场景不成立）"
fi
if ! HOME="$TMP/home" "$BIN/butler" restore "$TMP/backup-1" --env "$ENV_FILE" \
  >"$TMP/restore.log" 2>&1; then
  cat "$TMP/restore.log" >&2
  bad restore "恢复失败"
else
  ok restore "恢复成功"
fi
[[ -f "$DATA_DIR/PG_VERSION" ]] && ok restore "PGlite 数据已恢复" || bad restore "恢复后缺少 PG_VERSION"
[[ -f "$APP/attachments/note.txt" ]] &&
  ok restore "附件已恢复" || bad restore "恢复后缺少 attachments/note.txt"

start_server
assert_marker restore
stop_server

# ── 5. 坏 manifest 必须拒绝且不破坏数据 ────────────────
echo "restore-smoke: [5/6] invalid manifest"
cp -a "$TMP/backup-1" "$TMP/backup-bad"
node -e '
const fs = require("node:fs")
const file = process.argv[1]
const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
manifest.format = 2
fs.writeFileSync(file, JSON.stringify(manifest))
' "$TMP/backup-bad/manifest.json"

if contract backup --file "$TMP/backup-bad/manifest.json" >"$TMP/bad-manifest.log" 2>&1; then
  bad manifest "format=2 仍然通过部署契约"
else
  expect_message manifest "$TMP/bad-manifest.log" "format must be 1"
fi

if HOME="$TMP/home" "$BIN/butler" restore "$TMP/backup-bad" --env "$ENV_FILE" \
  >"$TMP/restore-bad.log" 2>&1; then
  bad manifest "坏 manifest 的恢复仍然成功"
else
  expect_message manifest "$TMP/restore-bad.log" "unsupported backup format"
fi
[[ -f "$DATA_DIR/PG_VERSION" ]] &&
  ok manifest "坏备份未破坏现有数据" || bad manifest "坏备份破坏了现有数据"

# ── 6. 覆盖式恢复保留旧数据 ────────────────────────────
echo "restore-smoke: [6/6] restore over existing data"
if ! HOME="$TMP/home" "$BIN/butler" restore "$TMP/backup-1" --env "$ENV_FILE" \
  >"$TMP/restore-again.log" 2>&1; then
  cat "$TMP/restore-again.log" >&2
  bad restore-again "覆盖式恢复失败"
else
  expect_message restore-again "$TMP/restore-again.log" "previous data kept at"
fi
if compgen -G "$DATA_DIR.pre-restore-*" >/dev/null; then
  ok restore-again "旧数据已改名保留（.pre-restore-*）"
else
  bad restore-again "覆盖式恢复没有保留旧数据"
fi

start_server
assert_marker restore-again
stop_server

if [[ "$FAILED" -ne 0 ]]; then
  echo "restore-smoke: FAILED" >&2
  exit 1
fi
echo "restore-smoke: PASS (backup -> destroy -> restore, wfxm@$VERSION)"

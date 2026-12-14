#!/usr/bin/env bash
# 校验 systemd/launchd 模板中的占位符均可被安装脚本替换。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

sed \
  -e 's|__APP_DIR__|/opt/butler|g' \
  -e 's|__BIN_DIR__|/home/test/.local/bin|g' \
  -e 's|__ENV_FILE__|/home/test/.config/butler-v5/env|g' \
  -e 's|__CONFIG_FILE__|/opt/butler/config.yaml|g' \
  -e 's|__CONFIG_ARGS__|--config /opt/butler/config.yaml|g' \
  -e 's|__PORT__|3000|g' \
  -e 's|__WS_PORT__|3001|g' \
  "$ROOT/deploy/systemd/butler.service.in" > "$TMP/butler.service"

if grep -q '__[A-Z_]*__' "$TMP/butler.service"; then
  echo "unresolved placeholder in systemd unit" >&2
  exit 1
fi
grep -q '^ExecStart=/home/test/.local/bin/butler start --env /home/test/.config/butler-v5/env --config /opt/butler/config.yaml$' "$TMP/butler.service"

sed \
  -e 's|__APP_DIR__|/opt/butler|g' \
  -e 's|__BIN_DIR__|/home/test/.local/bin|g' \
  -e 's|__ENV_FILE__|/home/test/.config/butler-v5/env|g' \
  -e 's|__PORT__|3000|g' \
  -e 's|__WS_PORT__|3001|g' \
  -e 's|__LOG_DIR__|/home/test/Library/Logs/butler|g' \
  -e 's|__LABEL__|com.butler.v5|g' \
  "$ROOT/deploy/launchd/com.butler.v5.plist.in" > "$TMP/com.butler.v5.plist"

if grep -q '__[A-Z_]*__' "$TMP/com.butler.v5.plist"; then
  echo "unresolved placeholder in launchd plist" >&2
  exit 1
fi
grep -q '<string>com.butler.v5</string>' "$TMP/com.butler.v5.plist"

bash -n "$ROOT/scripts/install.sh"
bash "$ROOT/scripts/install.sh" --help >/dev/null
echo "service templates: PASS"

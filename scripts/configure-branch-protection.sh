#!/usr/bin/env bash
#
# WFXM main 分支保护预案（可审计、默认 dry-run）。
#
# 安全边界：
#   * 不带 --apply 时，本脚本不会调用 gh api，也不会修改任何远端设置。
#   * 只有显式传入 --apply 才调用 gh api；执行前还必须由获得授权的用户在交互终端
#     输入 APPLY 二次确认。自动化 agent 不得仅凭任务描述执行 --apply。
#   * 默认 enforce_admins=true。若选择 --allow-admin-bypass，必须同时用
#     --admin-bypass-reason 记录明确的审计取舍；该理由只会显示在本地输出，
#     还应由操作者补充到 PR/issue 等持久审计记录。
#   * 不读取、不打印 token；gh 使用其已有登录态。不要把密钥放进命令行参数。
#
# 必需 status check 名称来自 .github/workflows/ci.yml 的 job id：
#   butler-v5-gate / docker-image-smoke / demo-e2e
# strict=true 要求 PR 分支相对 main 最新；required_conversation_resolution=true
# 要求所有 review conversation 解决；allow_force_pushes/allow_deletions=false。
#
# 用法：
#   bash scripts/configure-branch-protection.sh
#   bash scripts/configure-branch-protection.sh --approvals 1
#   bash scripts/configure-branch-protection.sh --apply   # 仅在用户明确授权后
#
set -euo pipefail

REPO=""
BRANCH="main"
APPLY="false"
APPROVALS="0"
ENFORCE_ADMINS="true"
ADMIN_BYPASS_REASON=""
REQUIRED_CHECKS=("butler-v5-gate" "docker-image-smoke" "demo-e2e")

usage() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
}

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

detect_repo() {
  local remote path
  remote="$(git remote get-url origin 2>/dev/null || true)"
  case "$remote" in
    git@github.com:*) path="${remote#git@github.com:}" ;;
    ssh://git@github.com/*) path="${remote#ssh://git@github.com/}" ;;
    https://github.com/*) path="${remote#https://github.com/}" ;;
    http://github.com/*) path="${remote#http://github.com/}" ;;
    *) fail "无法从 origin 推断 GitHub repo；请用 --repo owner/name 指定" ;;
  esac
  path="${path%.git}"
  [[ "$path" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "无法解析 repo: $path"
  printf '%s' "$path"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY="true" ;;
    --repo)
      [[ $# -ge 2 ]] || fail "--repo 需要 owner/name"
      REPO="$2"
      shift
      ;;
    --branch)
      [[ $# -ge 2 ]] || fail "--branch 需要名称"
      BRANCH="$2"
      shift
      ;;
    --approvals)
      [[ $# -ge 2 ]] || fail "--approvals 需要非负整数"
      APPROVALS="$2"
      shift
      ;;
    --allow-admin-bypass) ENFORCE_ADMINS="false" ;;
    --admin-bypass-reason)
      [[ $# -ge 2 ]] || fail "--admin-bypass-reason 需要非空理由"
      ADMIN_BYPASS_REASON="$2"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *) fail "未知参数: $1（使用 --help 查看用法）" ;;
  esac
  shift
done

[[ "$BRANCH" =~ ^[A-Za-z0-9_./-]+$ ]] || fail "branch 名称包含不支持的字符"
[[ "$APPROVALS" =~ ^[0-9]+$ ]] || fail "--approvals 必须是非负整数"
if [[ -z "$REPO" ]]; then
  REPO="$(detect_repo)"
fi
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "--repo 必须是 owner/name"

if [[ "$ENFORCE_ADMINS" == "false" ]]; then
  [[ -n "$ADMIN_BYPASS_REASON" ]] || fail "--allow-admin-bypass 必须同时提供 --admin-bypass-reason"
fi

CHECKS_JSON=""
for check in "${REQUIRED_CHECKS[@]}"; do
  [[ -z "$CHECKS_JSON" ]] || CHECKS_JSON+=","
  CHECKS_JSON+="\"$check\""
done

PAYLOAD=$(
  cat <<JSON
{
  "required_status_checks": {
    "strict": true,
    "contexts": [$CHECKS_JSON]
  },
  "enforce_admins": $ENFORCE_ADMINS,
  "required_pull_request_reviews": {
    "dismissal_restrictions": {},
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": $APPROVALS
  },
  "restrictions": null,
  "required_conversation_resolution": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
)

printf 'Repository: %s\nBranch: %s\nMode: %s\n' "$REPO" "$BRANCH" \
  "$([[ "$APPLY" == "true" ]] && printf 'APPLY (remote mutation)' || printf 'DRY-RUN (no gh api call)')"
printf 'Required checks: %s\n' "${REQUIRED_CHECKS[*]}"
printf 'Required approvals: %s (0 still requires a PR; set 1 when an independent reviewer exists)\n' "$APPROVALS"
if [[ "$ENFORCE_ADMINS" == "true" ]]; then
  printf 'Admin enforcement: enabled (admins cannot bypass PR/check requirements)\n'
else
  printf 'AUDIT TRADEOFF: admin enforcement DISABLED; admins may bypass protection.\n'
  printf 'AUDIT REASON: %s\n' "$ADMIN_BYPASS_REASON"
  printf 'Record this reason in a persistent PR/issue before applying.\n'
fi
printf '\nPayload:\n%s\n\n' "$PAYLOAD"

if [[ "$APPLY" != "true" ]]; then
  printf 'Dry-run only. 未调用 gh api，未修改远端。\n'
  printf '获得用户明确授权后，由用户本人确认执行：bash %s --apply%s\n' \
    "$0" "$([[ "$ENFORCE_ADMINS" == "false" ]] && printf ' --allow-admin-bypass --admin-bypass-reason <reason>' || true)"
  exit 0
fi

command -v gh >/dev/null 2>&1 || fail "未找到 gh CLI"
# 二次确认只在交互终端进行，避免 CI 或后台任务误改远端。
[[ -r /dev/tty ]] || fail "--apply 需要交互终端；未执行任何远端修改"
printf '即将修改 %s 的 %s 分支保护。输入 APPLY 继续：' "$REPO" "$BRANCH" >/dev/tty
read -r confirmation </dev/tty
[[ "$confirmation" == "APPLY" ]] || fail "确认不匹配；未修改远端"

gh api --method PUT "repos/$REPO/branches/$BRANCH/protection" --input - <<<"$PAYLOAD" >/dev/null
printf '\nApplied. 读取脱敏规则摘要进行验证：\n'
gh api "repos/$REPO/branches/$BRANCH/protection" --jq '{
  enforce_admins: .enforce_admins.enabled,
  strict_checks: .required_status_checks.strict,
  contexts: .required_status_checks.contexts,
  required_approvals: .required_pull_request_reviews.required_approving_review_count,
  conversation_resolution: .required_conversation_resolution.enabled,
  allow_force_pushes: .allow_force_pushes.enabled,
  allow_deletions: .allow_deletions.enabled
}'

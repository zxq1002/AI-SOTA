#!/usr/bin/env bash
# AI 讨论组共识报告站点：一键部署到 ARM64 Linux 服务器
#
# 在本机（macOS / Linux，需 Docker）执行：
#   ./deploy/deploy.sh                 构建并部署（首次部署会初始化服务器）
#   ./deploy/deploy.sh rollback        回滚到上一个版本
#   ./deploy/deploy.sh backup          在服务器上立即备份数据库，并下载到本地 backups/
#   ./deploy/deploy.sh status          查看服务状态（含证书有效期）
#   ./deploy/deploy.sh cert            检查 HTTPS 证书有效期与最近的续期记录
#   ./deploy/deploy.sh logs            查看最近日志
#   ./deploy/deploy.sh reset-password  重置后台管理员密码
#   ./deploy/deploy.sh worker          查看讨论组执行器的状态与最近日志
#
# 选项：
#   --config <文件>        指定配置文件，默认 deploy/deploy.env
#   --skip-tests           跳过本地测试
#   --skip-agents          跳过讨论组 CLI（Claude Code、Codex、Antigravity、OpenCode、claude-octopus）的安装与升级检查
#   --restart-worker       执行器正在讨论时也立即重启它（当前阶段会从头重做）
#   --discuss-repo <目录>  讨论组项目目录，优先于 deploy.env 中的 DISCUSS_REPO_DIR
#   --discuss-ref <提交>   同步讨论组项目的指定提交或标签，优先于 DISCUSS_REPO_REF；默认为 discuss/discussion-group.lock
#                          中固定的已验证提交。指定其他版本时视为未验证，不能与 --skip-tests 同用
#   --auto-merge-sha <SHA>  仅自动接力使用。绑定合并提交并执行上线范围和维护检查
#   --release-sha <SHA> --release-owner <ID> --site-url <URL>  GitHub 人工发布及验收使用
#   --yes                  不询问确认
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$ROOT/deploy/deploy.env"
CMD="deploy"
SKIP_TESTS=false
ASSUME_YES=false
SKIP_AGENTS=false
RESTART_WORKER=false
AUTO_MERGE_SHA=""
RELEASE_SHA="" RELEASE_OWNER="" RELEASE_URL=""
DISCUSS_REPO_ARG=""
DISCUSS_REF_ARG=""
IMAGE=ai-report-site
CADDY_IMAGE=caddy:2.11.4-alpine
KEEP_IMAGES=3

while [ $# -gt 0 ]; do
  case "$1" in
    --config) CONFIG="$2"; shift 2 ;;
    --skip-tests) SKIP_TESTS=true; shift ;;
    --skip-agents) SKIP_AGENTS=true; shift ;;
    --restart-worker) RESTART_WORKER=true; shift ;;
    --auto-merge-sha) AUTO_MERGE_SHA="${2:?缺少自动部署的合并 SHA}"; shift 2 ;;
    --release-sha) RELEASE_SHA="${2:?缺少发布目标 SHA}"; shift 2 ;;
    --release-owner) RELEASE_OWNER="${2:?缺少发布归属}"; shift 2 ;;
    --site-url) RELEASE_URL="${2:?缺少独立健康检查 URL}"; shift 2 ;;
    --discuss-repo) DISCUSS_REPO_ARG="$2"; shift 2 ;;
    --discuss-ref) DISCUSS_REF_ARG="$2"; shift 2 ;;
    --yes|-y) ASSUME_YES=true; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    deploy|verify-release|rollback|backup|status|logs|reset-password|cert|worker) CMD="$1"; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

# ---------- 输出 ----------
if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; C=$'\033[36m'; N=$'\033[0m'; else B=; G=; Y=; R=; C=; N=; fi
step() { printf '\n%s==>%s %s%s%s\n' "$C" "$N" "$B" "$*" "$N"; }
ok()   { printf '%s  ✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s  !%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s  ✗ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

# ---------- 配置 ----------
[ -f "$CONFIG" ] || die "找不到配置文件 ${CONFIG}，请先执行：cp deploy/deploy.env.example deploy/deploy.env 并填写"
# 仅以 deploy.env 中的声明为准：避免继承当前进程导出的同名 Cloudflare 凭据或清除标志
CLOUDFLARE_ZONE_ID=""
CLOUDFLARE_API_TOKEN=""
CLOUDFLARE_ZONE_ID_CLEAR=false
CLOUDFLARE_API_TOKEN_CLEAR=false
# 逐行解析 KEY=VALUE（值可含空格，可用引号包裹），不执行任何命令
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|\#*) continue ;; esac
  key="${line%%=*}"
  val="${line#*=}"
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  case "$key" in
    DEPLOY_HOST|DEPLOY_PORT|DEPLOY_DIR|SSH_KEY|DOMAIN|ACME_EMAIL|SITE_TITLE|SITE_TAGLINE|INSTALL_DOCKER|DOCKER_MIRROR|CHECK_URL|ADMIN_ALLOWED_IPS|CLOUDFLARE_PROXY|BRAND_NAME|BRAND_SUB|SITE_HEADLINE|SITE_HOME_TITLE|CF_WEB_ANALYTICS|ADMIN_USER) ;;
    SMTP_HOST|SMTP_PORT|SMTP_SECURE|SMTP_USER|SMTP_PASS|MAIL_FROM|SUBSCRIPTION_DAILY_MAX) ;;
    PUSHPLUS_TOKEN|PUSHPLUS_CHANNEL) ;;
    CLOUDFLARE_ZONE_ID|CLOUDFLARE_API_TOKEN) ;;
    DISCUSS_ENABLED|DISCUSS_DIR|DISCUSS_USER|DISCUSS_WORKER_USER|DISCUSS_REPO_DIR|DISCUSS_REPO_REF|DISCUSS_AGENTS_UPDATE|DISCUSS_PLUGIN_UPDATE|DISCUSS_HOST_MODEL|DISCUSS_BWRAP_APPARMOR|PUBLIC_URL) ;;
    BACKUP_REMOTE_ENABLED|BACKUP_REMOTE_ENDPOINT|BACKUP_REMOTE_REGION|BACKUP_REMOTE_BUCKET|BACKUP_REMOTE_PREFIX|BACKUP_REMOTE_SCHEDULE) ;;
    *) warn "忽略未知配置项：$key"; continue ;;
  esac
  val="${val%$'\r'}"
  case "$val" in \"*\") val="${val#\"}"; val="${val%\"}" ;; \'*\') val="${val#\'}"; val="${val%\'}" ;; esac
  printf -v "$key" '%s' "$val"
  # PUSHPLUS_TOKEN= 显式写成空值表示清除服务器上的令牌（未写该行则保持不变）
  if [ "$key" = "PUSHPLUS_TOKEN" ]; then
    if [ -z "$val" ]; then PUSHPLUS_TOKEN_CLEAR=true; else PUSHPLUS_TOKEN_CLEAR=false; fi
  fi
  # CLOUDFLARE_ZONE_ID= / CLOUDFLARE_API_TOKEN= 显式写成空值表示清除对应服务器配置（未写该行则保持不变）
  if [ "$key" = "CLOUDFLARE_ZONE_ID" ]; then
    if [ -z "$val" ]; then CLOUDFLARE_ZONE_ID_CLEAR=true; else CLOUDFLARE_ZONE_ID_CLEAR=false; fi
  fi
  if [ "$key" = "CLOUDFLARE_API_TOKEN" ]; then
    if [ -z "$val" ]; then CLOUDFLARE_API_TOKEN_CLEAR=true; else CLOUDFLARE_API_TOKEN_CLEAR=false; fi
  fi
done < "$CONFIG"
: "${DEPLOY_HOST:?请在 $CONFIG 中设置 DEPLOY_HOST}"
: "${DOMAIN:?请在 $CONFIG 中设置 DOMAIN（暂无域名可填 :80）}"
DEPLOY_PORT="${DEPLOY_PORT:-}"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/ai-report-site}"
ACME_EMAIL="${ACME_EMAIL:-}"
SITE_TITLE="${SITE_TITLE:-AI 讨论组共识报告}"
SITE_TAGLINE="${SITE_TAGLINE:-}"
INSTALL_DOCKER="${INSTALL_DOCKER:-false}"
DOCKER_MIRROR="${DOCKER_MIRROR:-}"
CHECK_URL="${CHECK_URL:-}"
ADMIN_ALLOWED_IPS="${ADMIN_ALLOWED_IPS:-}"
BRAND_NAME="${BRAND_NAME:-}"
BRAND_SUB="${BRAND_SUB:-}"
SITE_HEADLINE="${SITE_HEADLINE:-}"
SITE_HOME_TITLE="${SITE_HOME_TITLE:-}"
CF_WEB_ANALYTICS="${CF_WEB_ANALYTICS:-}"
ADMIN_USER="${ADMIN_USER:-}"
# 管理员用户名：3–32 位，字母或数字开头，只能包含字母、数字与 . _ -（首次部署写入 .env 前即校验）
if [ -n "$ADMIN_USER" ] && ! [[ "$ADMIN_USER" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$ ]]; then
  die "ADMIN_USER 须为 3–32 位，以字母或数字开头，只能包含字母、数字和 . _ -"
fi
CLOUDFLARE_PROXY="${CLOUDFLARE_PROXY:-false}"
CF_RANGES=""
# 议题申请发信（SMTP）
SMTP_HOST="${SMTP_HOST:-}"; SMTP_PORT="${SMTP_PORT:-}"; SMTP_SECURE="${SMTP_SECURE:-}"
SMTP_USER="${SMTP_USER:-}"; SMTP_PASS="${SMTP_PASS:-}"; MAIL_FROM="${MAIL_FROM:-}"
# 报告订阅邮件每日上限（验证码与更新通知合计）；留空用站点默认值 200，0 表示停止订阅发信
SUBSCRIPTION_DAILY_MAX="${SUBSCRIPTION_DAILY_MAX:-}"
if [ -n "$SUBSCRIPTION_DAILY_MAX" ] && ! [[ "$SUBSCRIPTION_DAILY_MAX" =~ ^[0-9]+$ ]]; then
  die "SUBSCRIPTION_DAILY_MAX 须为非负整数"
fi
# 管理员通知（PushPlus）
PUSHPLUS_TOKEN="${PUSHPLUS_TOKEN:-}"; PUSHPLUS_CHANNEL="${PUSHPLUS_CHANNEL:-}"; PUSHPLUS_TOKEN_CLEAR="${PUSHPLUS_TOKEN_CLEAR:-false}"
# Cloudflare 缓存主动清理凭据（仅服务端使用）：同步与清空语义同 PUSHPLUS_TOKEN
CLOUDFLARE_ZONE_ID="${CLOUDFLARE_ZONE_ID:-}"; CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-}"
CLOUDFLARE_ZONE_ID_CLEAR="${CLOUDFLARE_ZONE_ID_CLEAR:-false}"; CLOUDFLARE_API_TOKEN_CLEAR="${CLOUDFLARE_API_TOKEN_CLEAR:-false}"
if [ -n "$CLOUDFLARE_ZONE_ID" ] && ! [[ "$CLOUDFLARE_ZONE_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
  die "CLOUDFLARE_ZONE_ID 须为 1–64 位字母、数字、_ 或 -（不能包含空白、/ 或其他字符）"
fi
if [ -n "$CLOUDFLARE_API_TOKEN" ]; then
  case "$CLOUDFLARE_API_TOKEN" in
    *$'\n'*|*$'\r'*|*\'*) die "CLOUDFLARE_API_TOKEN 不能包含换行或单引号" ;;
  esac
fi
# 讨论组执行器
DISCUSS_ENABLED="${DISCUSS_ENABLED:-false}"
DISCUSS_DIR="${DISCUSS_DIR:-}"
DISCUSS_USER="${DISCUSS_USER:-aidg}"
DISCUSS_WORKER_USER="${DISCUSS_WORKER_USER:-aidg-worker}"
DISCUSS_REPO_DIR="${DISCUSS_REPO_ARG:-${DISCUSS_REPO_DIR:-}}"
DISCUSS_REPO_DIR="${DISCUSS_REPO_DIR/#\~/$HOME}"
case "$DISCUSS_REPO_DIR" in ''|/*) ;; *) DISCUSS_REPO_DIR="$ROOT/$DISCUSS_REPO_DIR" ;; esac
DISCUSS_REPO_REF="${DISCUSS_REF_ARG:-${DISCUSS_REPO_REF:-}}"
# 已验证的讨论组项目版本（AI-SOTA 仓库内固定）
DISCUSS_LOCK="$ROOT/discuss/discussion-group.lock"
DISCUSS_PINNED=$(sed -n 's/^DISCUSSION_COMMIT=//p' "$DISCUSS_LOCK" 2>/dev/null | tail -1)
DISCUSS_COMMIT="" DISCUSS_EXPORT=""
DISCUSS_AGENTS_UPDATE="${DISCUSS_AGENTS_UPDATE:-true}"
# 插件市场安装的 claude-octopus 默认随部署升级：只影响服务器上交互使用的 /octo；council 使用讨论组固定的插件副本
DISCUSS_PLUGIN_UPDATE="${DISCUSS_PLUGIN_UPDATE:-true}"
# 讨论宿主会话（主持与执笔）使用的模型；留空沿用 Claude Code 默认模型，默认模型可能随账号或 CLI 版本变化
DISCUSS_HOST_MODEL="${DISCUSS_HOST_MODEL:-}"
# Codex 只读沙箱所需的 AppArmor 配置（Ubuntu 官方 bwrap-userns-restrict）；false 时按部署前基线撤销
DISCUSS_BWRAP_APPARMOR="${DISCUSS_BWRAP_APPARMOR:-true}"
# 数据库异地备份上传（OCI Object Storage）：默认关闭；实际密钥只在目标主机 /etc/ai-sota-backup.env
BACKUP_REMOTE_ENABLED="${BACKUP_REMOTE_ENABLED:-false}"
BACKUP_REMOTE_ENDPOINT="${BACKUP_REMOTE_ENDPOINT:-}"
BACKUP_REMOTE_REGION="${BACKUP_REMOTE_REGION:-}"
BACKUP_REMOTE_BUCKET="${BACKUP_REMOTE_BUCKET:-}"
BACKUP_REMOTE_PREFIX="${BACKUP_REMOTE_PREFIX-db/}"
BACKUP_REMOTE_SCHEDULE="${BACKUP_REMOTE_SCHEDULE:-*-*-* 03:30:00}"
$SKIP_AGENTS && DISCUSS_AGENTS_UPDATE=false
if [ "$DISCUSS_ENABLED" = "true" ]; then
  [[ "$DISCUSS_USER" =~ ^[a-z_][a-z0-9_-]{1,31}$ ]] || die "DISCUSS_USER 须为合法的 Linux 用户名"
  [[ "$DISCUSS_WORKER_USER" =~ ^[a-z_][a-z0-9_-]{1,31}$ ]] || die "DISCUSS_WORKER_USER 须为合法的 Linux 用户名"
  [ "$DISCUSS_USER" != "$DISCUSS_WORKER_USER" ] || die "模型用户与调度器必须使用不同账号"
  [ -n "$DISCUSS_DIR" ] || die "启用 DISCUSS_ENABLED 时须设置 DISCUSS_DIR（服务器上的讨论组项目目录）"
  [[ "$DISCUSS_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "DISCUSS_DIR 须为绝对路径，只能包含字母、数字和 . _ - /"
  [ -z "$DISCUSS_HOST_MODEL" ] || [[ "$DISCUSS_HOST_MODEL" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(\[[a-z0-9]{1,8}\])?$ ]] \
    || die "DISCUSS_HOST_MODEL 须为模型名称（如 claude-opus-5-5），只能包含字母、数字和 . _ : -"
  case "$DISCUSS_BWRAP_APPARMOR" in true|false) ;; *) die "DISCUSS_BWRAP_APPARMOR 须为 true 或 false" ;; esac
fi

# 异地上传只在启用时校验必要配置；实际 OCI 密钥不经过本脚本。
case "$BACKUP_REMOTE_ENABLED" in
  true|false) ;;
  *) die "BACKUP_REMOTE_ENABLED 须为 true 或 false" ;;
esac
if [ "$BACKUP_REMOTE_ENABLED" = "true" ]; then
  [ -n "$BACKUP_REMOTE_ENDPOINT" ] || die "启用异地上传须设置 BACKUP_REMOTE_ENDPOINT"
  case "$BACKUP_REMOTE_ENDPOINT" in
    https://?*) ;;
    *) die "BACKUP_REMOTE_ENDPOINT 必须是 HTTPS 地址（OCI S3 兼容端点）" ;;
  esac
  case "$BACKUP_REMOTE_ENDPOINT" in
    *[[:space:]\'\"]*|*\\*) die "BACKUP_REMOTE_ENDPOINT 含非法字符" ;;
  esac
  [ -n "$BACKUP_REMOTE_REGION" ] || die "启用异地上传须设置 BACKUP_REMOTE_REGION"
  case "$BACKUP_REMOTE_REGION" in
    *[[:space:]/]*) die "BACKUP_REMOTE_REGION 含非法字符" ;;
  esac
  [ -n "$BACKUP_REMOTE_BUCKET" ] || die "启用异地上传须设置 BACKUP_REMOTE_BUCKET"
  case "$BACKUP_REMOTE_BUCKET" in
    *[[:space:]/]*) die "BACKUP_REMOTE_BUCKET 含非法字符" ;;
  esac
  case "$BACKUP_REMOTE_PREFIX" in
    *$'\n'*|*$'\r'*) die "BACKUP_REMOTE_PREFIX 不能包含换行" ;;
    /*) die "BACKUP_REMOTE_PREFIX 不能以 / 开头（rclone 会改写对象键）" ;;
    *//*) die "BACKUP_REMOTE_PREFIX 不能包含连续斜杠（rclone 会折叠为单个斜杠）" ;;
  esac
  case "/${BACKUP_REMOTE_PREFIX%/}/" in
    */./*|*/../*) die "BACKUP_REMOTE_PREFIX 不能包含 . 或 .. 路径段（rclone 会改写对象键）" ;;
  esac
  # 正则存入变量再匹配：未引用的空格会让 Bash 在解析 if 块时把 =~ 右侧拆成多个词。
  BACKUP_REMOTE_SCHEDULE_RE='^[A-Za-z0-9*:,./~[:blank:]-]+$'
  [[ "$BACKUP_REMOTE_SCHEDULE" =~ $BACKUP_REMOTE_SCHEDULE_RE ]] \
    || die "BACKUP_REMOTE_SCHEDULE 须为 systemd OnCalendar 表达式（如 *-*-* 03:30:00）"
fi

if [ "$DOMAIN" = ":80" ] || [ "${DOMAIN#http://}" != "$DOMAIN" ]; then
  HTTPS=false; SITE_ADDRESS=":80"
  # CHECK_URL 是部署机做连通性检查用的地址（可能是内网或直连 IP），不作为写进用户邮件的对外地址
  PUBLIC_URL="${PUBLIC_URL:-}"
  if [ -z "$PUBLIC_URL" ] && [ "$DOMAIN" != ":80" ]; then PUBLIC_URL="${DOMAIN%/}"; fi
else
  HTTPS=true; SITE_ADDRESS="$DOMAIN"; PUBLIC_URL="${PUBLIC_URL:-https://$DOMAIN}"
fi
if [ -n "$PUBLIC_URL" ]; then
  # 保留部署配置的字符约束；地址语义由应用解析器判定，不能只靠正则校验 IP。
  [[ "$PUBLIC_URL" =~ ^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?/?$ ]] || die "PUBLIC_URL 须为完整的 HTTP/HTTPS 站点地址，不含路径、凭据、查询或片段"
  PUBLIC_URL="${PUBLIC_URL%/}"
fi
if [ "$CMD" = "deploy" ] && [ -n "$SMTP_HOST" ] && [ -z "$PUBLIC_URL" ]; then
  die "启用议题发信须配置 PUBLIC_URL；HTTP 模式也可把 DOMAIN 写成 http://站点域名（CHECK_URL 不作为邮件链接地址）"
fi
if [ "$CMD" = "deploy" ] && [ -n "$PUBLIC_URL" ]; then
  if command -v node >/dev/null 2>&1; then
    PUBLIC_URL=$(node "$ROOT/scripts/check-public-url.mjs" "$PUBLIC_URL") || die "对外地址校验未通过，尚未连接服务器"
  else
    # --skip-tests 无需本机 Node；只挂载三个校验文件，并禁止校验容器联网。
    command -v docker >/dev/null 2>&1 || die "地址校验需要 Docker（或本机 Node）"
    PUBLIC_URL=$(docker run --rm --network none --entrypoint node \
      -v "$ROOT/package.json:/validator/package.json:ro" \
      -v "$ROOT/scripts/check-public-url.mjs:/validator/scripts/check-public-url.mjs:ro" \
      -v "$ROOT/src/lib/site-url.js:/validator/src/lib/site-url.js:ro" \
      node:26.10.0-alpine /validator/scripts/check-public-url.mjs "$PUBLIC_URL") \
      || die "对外地址校验未通过，尚未连接服务器"
  fi
  [ -z "$SMTP_HOST" ] || ok "议题邮件链接使用的对外地址：$PUBLIC_URL"
fi

# 端口与私钥未配置时沿用 ~/.ssh/config
SSH_OPTS=(-o ConnectTimeout=10 -o ServerAliveInterval=30 -o BatchMode=yes)
SCP_OPTS=(-q -o BatchMode=yes)
if [ -n "$DEPLOY_PORT" ]; then SSH_OPTS+=(-p "$DEPLOY_PORT"); SCP_OPTS+=(-P "$DEPLOY_PORT"); fi
if [ -n "${SSH_KEY:-}" ]; then SSH_OPTS+=(-i "${SSH_KEY/#\~/$HOME}"); SCP_OPTS+=(-i "${SSH_KEY/#\~/$HOME}"); fi
rsh() { ssh "${SSH_OPTS[@]}" "$DEPLOY_HOST" "$@"; }
rcp() { scp "${SCP_OPTS[@]}" "$1" "$DEPLOY_HOST:$2"; }
# 敏感文件：以 umask 077 直接写入目标（不经过可被他人读取的中间状态）
rcp_secret() { rsh "umask 077 && cat > '$2'" < "$1"; }

# 远端 root 权限与 docker 调用方式
SUDO=""
DOCKER="docker"
detect_remote() {
  rsh true 2>/dev/null || die "无法通过 SSH 连接 ${DEPLOY_HOST}${DEPLOY_PORT:+（端口 ${DEPLOY_PORT}）}，请确认已配置免密登录并接受过主机指纹"
  if [ "$(rsh id -u)" != "0" ]; then
    rsh sudo -n true 2>/dev/null && SUDO="sudo -n" || SUDO=""
  fi
  if rsh docker info >/dev/null 2>&1; then DOCKER="docker"
  elif [ -n "$SUDO" ] && rsh "$SUDO docker info" >/dev/null 2>&1; then DOCKER="$SUDO docker"
  else DOCKER=""; fi
}

compose() { rsh "cd '$DEPLOY_DIR' && $DOCKER compose $*"; }

# 写入服务器 .env 中的一项：值经标准输入传递，不经过 shell 引号拼接（可含 $、引号等字符）
# $1 键名 $2 值；$3 为 quote 时用单引号包裹（compose 按字面读取，不做变量替换）
set_env() {
  local line
  if [ "${3:-}" = "quote" ]; then line="$1='$2'"; else line="$1=$2"; fi
  printf '%s\n' "$line" | rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -v '^$1=' .env; cat; } > .env.new && mv .env.new .env && chmod 600 .env"
}

# 同步 Cloudflare 缓存刷新凭据到服务器 .env：显式空值清除对应行；非空值以单引号按字面写入且不回显
sync_cloudflare_env() {
  local k v clear_var
  for k in CLOUDFLARE_ZONE_ID CLOUDFLARE_API_TOKEN; do
    clear_var="${k}_CLEAR"
    [ "${!clear_var}" = "true" ] || continue
    rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -Ev '^[[:space:]]*${k}[[:space:]]*=' .env || true; } > .env.new && mv .env.new .env && chmod 600 .env"
    ok "已清除服务器上的 ${k}"
  done
  for k in CLOUDFLARE_ZONE_ID CLOUDFLARE_API_TOKEN; do
    v="${!k}"
    [ -n "$v" ] || continue
    set_env "$k" "$v" quote
    ok "$k=（已同步，不显示）"
  done
}

confirm() {
  $ASSUME_YES && return 0
  printf '%s [y/N] ' "$1"
  read -r ans
  [ "$ans" = "y" ] || [ "$ans" = "Y" ]
}

# Caddyfile 以单文件挂载，内容更新不会让 compose 重建容器：须让运行中的 Caddy 重新加载（配置未变时 Caddy 不做任何改动）。
# 首次部署或容器重建时管理接口可能尚未监听，只对连接类失败有限重试；配置解析错误由 reload 客户端报告、
# 不会出现在 Caddy 容器日志中，因此立即输出客户端原文并中止（运行中的 Caddy 保持旧配置）。
# 管理接口只监听 IPv4 回环，容器内 localhost 会先解析到 ::1，故显式指定地址。
reload_caddy() {
  local out="" i tries="${CADDY_RELOAD_TRIES:-20}"
  for i in $(seq 1 "$tries"); do
    if out=$(compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --address 127.0.0.1:2019 2>&1); then
      ok "Caddy 已加载最新配置"
      return 0
    fi
    case "$out" in
      *"connection refused"*|*"is not running"*|*"is restarting"*|*"No such container"*) [ "$i" -lt "$tries" ] && sleep "${CADDY_RELOAD_WAIT:-3}" ;;
      *) break ;;
    esac
  done
  warn "Caddy 重新加载失败，reload 输出："
  printf '%s\n' "$out" | tail -20 | sed 's/^/    /' >&2
  warn "Caddy 最近日志："
  compose logs --tail 20 caddy || true
  die "Caddy 未能加载新配置（站点仍按旧配置运行），请检查 Caddyfile"
}

# Cloudflare 回源 IP 段：部署时从官方地址获取，失败时用内置列表（来源 https://www.cloudflare.com/ips/）
CF_FALLBACK="173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32"
load_cf_ranges() {
  local v4 v6 list
  v4=$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v4 2>/dev/null || true)
  v6=$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v6 2>/dev/null || true)
  list=$(printf '%s\n%s\n' "$v4" "$v6" | tr -s '[:space:]' ' ' | sed 's/^ *//; s/ *$//')
  # 只接受网段格式，且 IPv4、IPv6 都要有，否则视为获取失败
  if [ -n "$v4" ] && [ -n "$v6" ] && ! printf '%s' "$list" | grep -q '[^0-9A-Fa-f:./ ]'; then
    CF_RANGES="$list"; ok "Cloudflare 回源 IP 段 $(printf '%s' "$list" | wc -w | tr -d ' ') 个（官方最新）"
  else
    CF_RANGES="$CF_FALLBACK"; warn "无法获取 Cloudflare 最新 IP 段，使用内置列表"
  fi
}
# 获取服务器当前数据库的 schema_version（通过镜像内置 node:sqlite 参数化只读查询）
get_db_schema_version() {
  local img="${1:-$IMAGE:latest}"
  rsh "$DOCKER run --rm -v '$DEPLOY_DIR/data:/data' '$img' node -e 'const { DatabaseSync } = require(\"node:sqlite\"); try { const db = new DatabaseSync(\"/data/site.db\", { readOnly: true }); const row = db.prepare(\"SELECT value FROM meta WHERE key=?\").get(\"schema_version\"); if (row && row.value) { console.log(row.value); } else { process.exit(1); } } catch { process.exit(1); }'" 2>/dev/null | tail -1 | tr -d '\r'
}

# 获取指定镜像支持的最大 schema_version（通过在内存库执行 openDb 获取）
get_image_max_schema() {
  local img="$1"
  rsh "$DOCKER run --rm '$img' node -e 'import(\"./src/db.js\").then(m => { const db = m.openDb(\":memory:\"); const ver = db.getMeta(\"schema_version\"); db.close(); if (ver) { console.log(ver); } else { process.exit(1); } }).catch(() => process.exit(1))'" 2>/dev/null | tail -1 | tr -d '\r'
}

render_caddyfile() {
  {
    echo "# 由 deploy.sh 生成，请勿手工修改"
    # 全局选项：证书邮箱；读取超时防止慢速连接长期占用
    printf '{\n'
    if [ -n "$ACME_EMAIL" ]; then printf '\temail %s\n' "$ACME_EMAIL"; fi
    printf '\tservers {\n\t\ttimeouts {\n\t\t\tread_header 10s\n\t\t\tread_body 120s\n\t\t\tidle 2m\n\t\t}\n'
    # 经 Cloudflare 代理时：只信任来自其回源 IP 段的 CF-Connecting-IP；
    # 不使用 X-Forwarded-For，因为 Cloudflare 会保留客户端自带的该头，可被伪造
    if [ "$CLOUDFLARE_PROXY" = "true" ]; then
      printf '\t\ttrusted_proxies static %s\n' "$CF_RANGES"
      printf '\t\tclient_ip_headers CF-Connecting-IP\n'
    fi
    printf '\t}\n}\n\n'
    echo "$SITE_ADDRESS {"
    printf '\tencode zstd gzip\n'
    printf '\trequest_body {\n\t\tmax_size 35MB\n\t}\n'
    printf '\theader {\n'
    $HTTPS && printf '\t\tStrict-Transport-Security "max-age=31536000"\n'
    printf '\t\t-Server\n\t\tX-Content-Type-Options nosniff\n\t}\n'
    # 讨论执行器的内部接口只经本机回环端口访问，对外一律不存在
    printf '\t@internal path /internal /internal/*\n\trespond @internal 404\n'
    # 应用只信任一跳代理，这里把 X-Forwarded-For 整体替换为 Caddy 判定的客户端 IP
    printf '\treverse_proxy app:3000 {\n\t\theader_up X-Forwarded-For {client_ip}\n\t}\n'
    echo "}"
  }
}

# head 读够后 tr 会收到 SIGPIPE，在 pipefail 下需显式忽略
gen_secret() { (set +o pipefail; LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c "${1:-32}"); }

wait_healthy() {
  local i status
  for i in $(seq 1 40); do
    status=$(rsh "$DOCKER inspect --format '{{.State.Health.Status}}' ai-report-site 2>/dev/null" || true)
    [ "$status" = "healthy" ] && return 0
    [ "$status" = "unhealthy" ] && return 1
    sleep 3
  done
  return 1
}

# ============================================================
# 各命令
# ============================================================
cmd_status() {
  detect_remote
  [ -n "$DOCKER" ] || die "服务器上没有可用的 Docker"
  compose ps
  echo
  rsh "cat '$DEPLOY_DIR/releases' 2>/dev/null | tail -5" | sed 's/^/  已部署版本：/' || true
  if [ "$DISCUSS_ENABLED" = "true" ]; then
    printf '\n  讨论组执行器：%s\n' "$(rsh 'systemctl is-active ai-sota-discuss 2>/dev/null' || echo 未运行)"
  fi
  if $HTTPS; then echo; cert_expiry || true; fi
}

# 证书有效期：剩余不足 14 天时告警（Caddy 默认在剩余 1/3 寿命时开始续期）
# 源站证书（Caddy 管理）在服务器本机经 127.0.0.1:443 读取；经 Cloudflare 代理时另读访客看到的边缘证书
report_cert() { # $1 名称 $2 PEM
  local end issuer end_ts days
  end=$(printf '%s\n' "$2" | openssl x509 -noout -enddate | sed 's/^notAfter=//')
  issuer=$(printf '%s\n' "$2" | openssl x509 -noout -issuer | sed 's/^issuer= *//')
  end_ts=$(date -j -f '%b %e %T %Y %Z' "$end" +%s 2>/dev/null || date -d "$end" +%s 2>/dev/null || echo "")
  if [ -n "$end_ts" ]; then
    days=$(( (end_ts - $(date +%s)) / 86400 ))
    if [ "$days" -lt 14 ]; then warn "$1剩余 ${days} 天（到期 ${end}），自动续期可能失败，请执行 ./deploy/deploy.sh cert 查看续期日志"
    else ok "$1剩余 ${days} 天（到期 ${end}）"; fi
  else
    ok "$1到期 $end"
  fi
  printf '    签发者 %s\n' "$issuer"
}

cert_expiry() {
  command -v openssl >/dev/null || { warn "本机缺少 openssl，无法检查证书"; return 1; }
  local pem
  [ -n "$DOCKER" ] || detect_remote
  pem=$(rsh "openssl s_client -connect 127.0.0.1:443 -servername '$DOMAIN' </dev/null 2>/dev/null | openssl x509 2>/dev/null" || true)
  if [ -n "$pem" ]; then report_cert "源站证书（Caddy 自动续期）" "$pem"
  else warn "无法在服务器上读取源站证书（Caddy 未运行、证书尚未签发或服务器缺少 openssl）"; fi
  if [ "$CLOUDFLARE_PROXY" = "true" ]; then
    pem=$(openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" </dev/null 2>/dev/null | openssl x509 2>/dev/null || true)
    if [ -n "$pem" ]; then report_cert "Cloudflare 边缘证书（Cloudflare 自动续期）" "$pem"
    else warn "无法从本机获取 $DOMAIN 的边缘证书"; fi
  fi
}

cmd_cert() {
  $HTTPS || die "当前为 HTTP 模式（DOMAIN=${DOMAIN}），没有证书"
  detect_remote
  step "证书有效期（${DOMAIN}）"
  cert_expiry || true
  step "Caddy 最近 7 天的证书申请与续期记录"
  compose logs --no-log-prefix --since 168h caddy 2>/dev/null \
    | grep -E '"(certificate obtained successfully|renewing certificate|certificate renewed successfully|obtaining certificate|could not get certificate from issuer|job failed)"|"level":"error"' \
    | tail -20 || true
  echo "  （无输出表示近期没有续期动作或错误；证书剩余约 1/3 寿命时 Caddy 才会开始续期）"
}

cmd_logs() {
  detect_remote
  compose logs --tail 200 app caddy
}

cmd_backup() {
  detect_remote
  step "在服务器上备份数据库"
  local file
  file=$(compose exec -T app node src/tasks.js backup | tail -1)
  ok "服务器备份：$file"
  mkdir -p "$ROOT/backups"
  local name="${file##*/}"
  rsh "$SUDO cat '$DEPLOY_DIR/data/backups/$name'" > "$ROOT/backups/$name"
  ok "已下载到 backups/${name}（$(du -h "$ROOT/backups/$name" | cut -f1)）"
}

# 启用异地上传前检查宿主机依赖与凭据文件；只在本地配置开启时连接服务器执行。
check_backup_remote_prereqs() {
  [ "$BACKUP_REMOTE_ENABLED" = "true" ] || return 0
  local missing remote_uid mode pushplus=inherit check_status=0
  remote_uid=$(rsh id -u) || die "无法检查目标主机用户权限"
  [ "$remote_uid" = "0" ] || [ -n "$SUDO" ] \
    || die "启用异地上传需要 root 或免密 sudo"
  missing=$(rsh "for c in rclone python3 gzip; do command -v \$c >/dev/null 2>&1 || printf '%s ' \$c; done") \
    || die "无法检查服务器上的异地上传依赖"
  [ -z "$missing" ] || die "启用异地上传前请在目标主机安装：${missing% }"
  rsh "$SUDO test -f /etc/ai-sota-backup.env && $SUDO test ! -L /etc/ai-sota-backup.env" \
    || die "启用异地上传前请先在目标主机创建 /etc/ai-sota-backup.env（root:root 0600 普通文件），实际 OCI 密钥只放该文件"
  mode=$(rsh "$SUDO stat -c '%U:%G:%a' /etc/ai-sota-backup.env 2>/dev/null") \
    || die "无法读取 /etc/ai-sota-backup.env 权限"
  [ "$mode" = "root:root:600" ] \
    || die "/etc/ai-sota-backup.env 必须为 root:root 0600（当前 ${mode:-未知}）"
  # 与站点 .env 同步规则一致：显式清空、使用新令牌、保留原令牌。
  if [ "$PUSHPLUS_TOKEN_CLEAR" = "true" ]; then pushplus=off
  elif [ -n "$PUSHPLUS_TOKEN" ]; then pushplus=on
  fi
  # 通过提权路径检查实际值，只返回结果，不回显内容。
  rsh "$SUDO bash -s -- check-prereqs '$pushplus' '$DEPLOY_DIR/.env'" \
    < "$ROOT/deploy/backup-remote.sh" || check_status=$?
  case "$check_status" in
    0) ;;
    1) die "/etc/ai-sota-backup.env 缺少 OCI_ACCESS_KEY_ID 或 OCI_SECRET_ACCESS_KEY（值不能为空；也兼容 rclone 的 RCLONE_CONFIG_OCIBACKUP_* 命名）" ;;
    2) die "已配置 PushPlus，启用异地上传前请在目标主机安装 curl" ;;
    *) die "无法核对异地上传凭据或 PushPlus 配置" ;;
  esac
}

# 使用 systemctl show 的具名字段，查询出错或状态未知时不得当作停用。
backup_remote_timer_state() {
  local output line load="" enabled="" active=""
  output=$(rsh "$SUDO systemctl show -p LoadState -p UnitFileState -p ActiveState ai-sota-backup-remote.timer") || return 1
  while IFS= read -r line; do
    case "$line" in
      LoadState=*) load="${line#*=}" ;;
      UnitFileState=*) enabled="${line#*=}" ;;
      ActiveState=*) active="${line#*=}" ;;
    esac
  done <<< "$output"
  if [ "$load" = not-found ]; then
    printf 'absent\n'
    return 0
  fi
  [ "$load" = loaded ] || return 1
  case "$enabled" in enabled|disabled) ;; *) return 1 ;; esac
  case "$active" in active|inactive) ;; *) return 1 ;; esac
  printf '%s %s\n' "$enabled" "$active"
}

# 停用时只停止并禁用定时器。从未安装过时直接继续，不要求主机运行 systemd；
# 已安装但无法查询则保留失败处理。systemd 255.4 的 disable --now 可能在 stop 失败时仍返回 0，
# 因此分开执行 stop/disable 并核对定时器确已停止且已禁用。
disable_backup_remote() {
  local state
  state=$(rsh "if [ -e /etc/systemd/system/ai-sota-backup-remote.timer ]; then echo installed; else echo absent; fi") \
    || die "无法确认异地上传定时器是否已安装，已中止部署"
  case "$state" in
    absent) return 0 ;;
    installed) ;;
    *) die "无法确认异地上传定时器状态，已中止部署" ;;
  esac
  state=$(backup_remote_timer_state) || die "无法查询异地上传定时器状态，已中止部署"
  [ "$state" != absent ] || return 0
  rsh "$SUDO systemctl stop ai-sota-backup-remote.timer" \
    || die "无法停止异地上传定时器，已中止部署"
  rsh "$SUDO systemctl disable ai-sota-backup-remote.timer" \
    || die "无法禁用异地上传定时器，已中止部署"
  state=$(backup_remote_timer_state) || die "无法核验异地上传定时器停用状态，已中止部署"
  [ "$state" = 'disabled inactive' ] || die "异地上传定时器未确认停止并禁用，已中止部署"
  ok "数据库异地上传已停用"
}

# 异地上传组件在目标主机上的唯一安装清单（源路径|回滚文件名），备份与恢复共用。
backup_remote_manifest() {
  printf '%s|%s\n' \
    /usr/local/lib/ai-sota/backup-remote.sh backup-remote.sh \
    /etc/systemd/system/ai-sota-backup-remote.service ai-sota-backup-remote.service \
    /etc/systemd/system/ai-sota-backup-remote.timer ai-sota-backup-remote.timer \
    /etc/ai-sota-backup-remote.env ai-sota-backup-remote.env
}

# 启停或校验失败时恢复上一份有效单元与配置、原有启用与运行状态，避免留下半完成状态。
restore_backup_remote() {
  local rollback="$1" previous="$2" timer_enabled timer_active state failed=0
  if [ "$previous" = absent ]; then
    state=$(backup_remote_timer_state) || failed=1
    if [ "$failed" -eq 0 ] && [ "$state" != absent ]; then
      rsh "$SUDO systemctl stop ai-sota-backup-remote.timer" >/dev/null 2>&1 || failed=1
      rsh "$SUDO systemctl disable ai-sota-backup-remote.timer" >/dev/null 2>&1 || failed=1
    fi
  fi
  rsh "$SUDO bash -s" <<REMOTE || failed=1
set -e
while IFS='|' read -r dst name; do
  if [ -e '$rollback'/"\$name" ]; then cp -p '$rollback'/"\$name" "\$dst"; else rm -f "\$dst"; fi
done <<'FILES'
$(backup_remote_manifest)
FILES
REMOTE
  rsh "$SUDO systemctl daemon-reload" >/dev/null 2>&1 || failed=1
  if [ "$previous" != absent ]; then
    read -r timer_enabled timer_active <<< "$previous"
    [ "$timer_enabled" = enabled ] && timer_enabled=enable || timer_enabled=disable
    [ "$timer_active" = active ] && timer_active=start || timer_active=stop
    rsh "$SUDO systemctl $timer_enabled ai-sota-backup-remote.timer" >/dev/null 2>&1 || failed=1
    rsh "$SUDO systemctl $timer_active ai-sota-backup-remote.timer" >/dev/null 2>&1 || failed=1
  fi
  state=$(backup_remote_timer_state) || failed=1
  [ "$state" = "$previous" ] || failed=1
  if [ "$failed" -eq 0 ]; then
    rsh "$SUDO rm -rf '$rollback'" >/dev/null 2>&1 || failed=1
  fi
  if [ "$failed" -ne 0 ]; then
    warn "恢复上一份异地上传配置失败，请检查 systemd 单元与 /etc/ai-sota-backup-remote.env（回滚副本保留在 ${rollback}）"
    return 1
  fi
  return 0
}

# 停用时只停止并禁用定时器；启用时安装上传脚本、非敏感配置与 systemd 单元。
apply_backup_remote() {
  if [ "$BACKUP_REMOTE_ENABLED" != "true" ]; then
    disable_backup_remote
    return 0
  fi
  check_backup_remote_prereqs
  # 切站前先让目标机的 systemd 校验日历表达式，避免无效调度拖到新站点启动后才失败。
  rsh "systemd-analyze calendar '$BACKUP_REMOTE_SCHEDULE' >/dev/null" \
    || die "BACKUP_REMOTE_SCHEDULE 不是有效的 systemd OnCalendar 表达式（如 *-*-* 03:30:00）"

  local stage="$DEPLOY_DIR/.backup-remote-upload" rollback="$DEPLOY_DIR/.backup-remote-previous"
  local cfg timer previous state
  previous=$(backup_remote_timer_state) || die "无法确认安装前的异地上传定时器状态，已中止部署"
  cfg=$(mktemp) || die "无法创建异地上传配置文件"
  timer=$(mktemp) || { rm -f "$cfg"; die "无法创建异地上传定时器文件"; }
  {
    printf '# 由 deploy.sh 写入的非敏感配置；实际 OCI 密钥只在 /etc/ai-sota-backup.env（root:root 0600）\n'
    printf 'BACKUP_REMOTE_ENABLED=true\n'
    printf 'BACKUP_REMOTE_BACKUP_DIR=%s/data/backups\n' "$DEPLOY_DIR"
    printf 'BACKUP_REMOTE_SITE_ENV=%s/.env\n' "$DEPLOY_DIR"
    printf 'BACKUP_REMOTE_ENDPOINT=%s\n' "$BACKUP_REMOTE_ENDPOINT"
    printf 'BACKUP_REMOTE_REGION=%s\n' "$BACKUP_REMOTE_REGION"
    printf 'BACKUP_REMOTE_BUCKET=%s\n' "$BACKUP_REMOTE_BUCKET"
    printf 'BACKUP_REMOTE_PREFIX=%s\n' "$BACKUP_REMOTE_PREFIX"
  } > "$cfg"
  awk -v schedule="$BACKUP_REMOTE_SCHEDULE" '{ if ($0 ~ /^OnCalendar=/) print "OnCalendar=" schedule; else print }' \
    "$ROOT/deploy/backup-remote.timer" > "$timer"
  rsh "rm -rf '$stage' && mkdir -p '$stage' && chmod 700 '$stage'" \
    || { rm -f "$cfg" "$timer"; die "无法准备异地上传安装目录"; }
  if ! rcp "$ROOT/deploy/backup-remote.sh" "$stage/backup-remote.sh" \
    || ! rcp "$ROOT/deploy/backup-remote.service" "$stage/backup-remote.service" \
    || ! rcp "$timer" "$stage/backup-remote.timer" \
    || ! rcp "$cfg" "$stage/backup-remote.env"; then
    rm -f "$cfg" "$timer"
    rsh "rm -rf '$stage'" || true
    die "上传异地上传组件失败"
  fi
  rm -f "$cfg" "$timer"
  rsh "$SUDO mkdir -m 700 '$rollback'" \
    || { rsh "rm -rf '$stage'" || true; die "无法准备异地上传回滚目录，请先核对 ${rollback} 是否保留着上次副本"; }
  rsh "$SUDO bash -s" <<REMOTE || { rsh "rm -rf '$stage'" || true; die "无法备份现有异地上传配置"; }
set -e
while IFS='|' read -r src name; do
  if [ -e "\$src" ]; then cp -p "\$src" '$rollback'/"\$name"; fi
done <<'FILES'
$(backup_remote_manifest)
FILES
REMOTE
  if ! rsh "$SUDO install -d -m 755 -o root -g root /usr/local/lib/ai-sota" \
    || ! rsh "$SUDO install -m 755 -o root -g root '$stage/backup-remote.sh' /usr/local/lib/ai-sota/backup-remote.sh" \
    || ! rsh "$SUDO install -m 644 -o root -g root '$stage/backup-remote.service' /etc/systemd/system/ai-sota-backup-remote.service" \
    || ! rsh "$SUDO install -m 644 -o root -g root '$stage/backup-remote.timer' /etc/systemd/system/ai-sota-backup-remote.timer" \
    || ! rsh "$SUDO install -m 644 -o root -g root '$stage/backup-remote.env' /etc/ai-sota-backup-remote.env"; then
    restore_backup_remote "$rollback" "$previous" \
      || warn "异地上传配置未完全恢复，需人工核对"
    rsh "rm -rf '$stage'" || true
    die "安装异地上传组件失败"
  fi
  rsh "rm -rf '$stage'" || true
  if ! rsh "$SUDO systemctl daemon-reload" \
    || ! rsh "$SUDO systemd-analyze verify /etc/systemd/system/ai-sota-backup-remote.service /etc/systemd/system/ai-sota-backup-remote.timer"; then
    restore_backup_remote "$rollback" "$previous" \
      || warn "异地上传配置未完全恢复，需人工核对"
    die "异地上传 systemd 单元校验失败"
  fi
  if ! rsh "$SUDO systemctl enable --now ai-sota-backup-remote.timer >/dev/null 2>&1" \
    || ! rsh "$SUDO systemctl restart ai-sota-backup-remote.timer"; then
    restore_backup_remote "$rollback" "$previous" \
      || warn "异地上传配置未完全恢复，需人工核对"
    die "无法启用异地上传定时器"
  fi
  if ! state=$(backup_remote_timer_state) || [ "$state" != 'enabled active' ]; then
    if restore_backup_remote "$rollback" "$previous"; then
      die "无法核验异地上传定时器启用状态，已恢复原配置"
    fi
    die "无法核验异地上传定时器启用状态，需人工核对回滚结果"
  fi
  rsh "$SUDO rm -rf '$rollback'" || true
  ok "数据库异地上传已启用（${BACKUP_REMOTE_SCHEDULE}）"
}

cmd_reset_password() {
  detect_remote
  local pw
  pw=$(gen_secret 20)
  local out user
  out=$(compose exec -T app node src/tasks.js reset-password "$pw")
  user=$(printf '%s\n' "$out" | sed -n 's/^管理员用户名：//p')
  ok "管理员密码已重置为：${B}$pw${N}（所有已登录会话已失效，请登录后在“设置”中修改）"
  if [ -n "$user" ]; then ok "管理员用户名：${B}${user}${N}"; fi
}

# 仅对齐已安装的非敏感执行组件；凭据不进入发布记录，也不自动恢复生产配置。
discussion_bundle_digest() {
  rsh "$SUDO bash -s" <<'REMOTE'
set -euo pipefail
cd /opt/ai-sota-discuss
{
  sha256sum worker.py model_capabilities.py agent-launch.sh council-seats.default.json claude-routes.default.json usage_collect.py check-claude-hook.py bwrap-apparmor.sh
  find discussion-scripts -type f -print0 | sort -z | xargs -0 sha256sum
  sha256sum /etc/sudoers.d/ai-sota-discuss /etc/systemd/system/ai-sota-discuss.service /etc/ai-sota-routes.json
  jq -er '.commit | select(test("^[0-9a-f]{40}$"))' discussion-group.json
} | sha256sum | cut -d' ' -f1
REMOTE
}

# 本地开关不能证明远端没有执行器；连接失败与明确未安装必须区分。
remote_discussion_installed() {
  local state
  state=$(rsh "if test -f /opt/ai-sota-discuss/worker.py || test -f /etc/systemd/system/ai-sota-discuss.service; then echo installed; else echo absent; fi") \
    || die "无法确认远端执行器状态，已中止操作"
  case "$state" in
    installed) return 0 ;;
    absent) return 1 ;;
    *) die "远端执行器状态未知，已中止操作" ;;
  esac
}

check_discussion_rollback() {
  remote_discussion_installed || return 0
  local expected actual
  expected=$(rsh "cat '$DEPLOY_DIR/discuss-releases/$1.sha256' 2>/dev/null") \
    || die "回滚目标缺少讨论执行组件记录，请保持维护并按 docs/deployment.md 整包恢复"
  actual=$(discussion_bundle_digest) || die "无法核对当前讨论执行组件，禁止仅回滚站点镜像"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] && [ "$actual" = "$expected" ] \
    || die "回滚目标与当前 worker、讨论组或路由版本不一致，请保持维护并整包恢复"
}

cmd_rollback() {
  detect_remote
  local prev
  prev=$(rsh "tail -2 '$DEPLOY_DIR/releases' 2>/dev/null | head -1" || true)
  local cur
  cur=$(rsh "tail -1 '$DEPLOY_DIR/releases' 2>/dev/null" || true)
  [ -n "$prev" ] && [ "$prev" != "$cur" ] || die "没有可回滚的上一个版本"

  local cur_schema target_schema
  cur_schema=$(get_db_schema_version "$IMAGE:latest" || true)
  target_schema=$(get_image_max_schema "$IMAGE:$prev" || true)

  if [ -z "$cur_schema" ] || [ -z "$target_schema" ]; then
    warn "无法确认当前数据库版本（${cur_schema:-未知}）或回滚目标版本支持的版本（${target_schema:-未知}）"
    warn "为防止旧代码运行在不兼容的数据库上，已停止自动回滚"
    local backups
    backups=$(rsh "$SUDO ls -t '$DEPLOY_DIR/data/backups/' 2>/dev/null | head -5" || true)
    if [ -n "$backups" ]; then
      printf '服务器最近备份列表（位于 %s/data/backups/）：\n%s\n' "$DEPLOY_DIR" "$backups"
    fi
    die "请核实数据库版本，或按 docs/deployment.md 恢复备份后回滚"
  fi

  if [ "$cur_schema" -gt "$target_schema" ]; then
    warn "当前数据库版本为 v${cur_schema}，而回滚目标版本 ${prev} 仅支持到 v${target_schema}"
    warn "旧代码不能直接运行在新版本数据库上，跨数据库迁移的回滚必须恢复升级前备份！"
    local backups
    backups=$(rsh "$SUDO ls -t '$DEPLOY_DIR/data/backups/' 2>/dev/null | head -5" || true)
    if [ -n "$backups" ]; then
      printf '服务器最近备份列表（位于 %s/data/backups/）：\n%s\n' "$DEPLOY_DIR" "$backups"
    fi
    die "已停止回滚。跨数据库迁移的回滚请先恢复升级前备份，操作步骤见 docs/deployment.md"
  fi

  check_discussion_rollback "$prev"
  confirm "将从 $cur 回滚到 ${prev}，确认？" || exit 1
  step "回滚到 $prev"
  compose exec -T app node src/tasks.js backup >/dev/null 2>&1 && ok "回滚前已备份数据库" || warn "回滚前备份失败，继续回滚"
  rsh "$DOCKER tag $IMAGE:$prev $IMAGE:latest"
  compose up -d --remove-orphans
  wait_healthy && ok "已回滚到 $prev" || die "回滚后服务仍不健康，请执行 ./deploy/deploy.sh logs 排查"
  rsh "echo '$prev' >> '$DEPLOY_DIR/releases'"
}

# 讨论组项目只接受仓库根目录（含 CLAUDE.md），避免误把其他仓库同步上去
discuss_repo_ok() {
  [ -n "$DISCUSS_REPO_DIR" ] && [ -f "$DISCUSS_REPO_DIR/CLAUDE.md" ] && git -C "$DISCUSS_REPO_DIR" rev-parse --git-dir >/dev/null 2>&1 \
    && [ "$(git -C "$DISCUSS_REPO_DIR" rev-parse --show-toplevel)" = "$(cd "$DISCUSS_REPO_DIR" && pwd -P)" ]
}

# 讨论组项目内容：只取规约、配置与脚本，不含 debates/（历史讨论产物）与 poster/
discuss_archive() { git -C "$DISCUSS_REPO_DIR" archive --format=tar "$DISCUSS_COMMIT" -- . ':(exclude)debates' ':(exclude)poster'; }

# 确定要同步的讨论组项目提交（默认为已验证版本），并导出到临时目录供兼容测试使用；须在本地测试之前完成
prepare_discuss_repo() {
  [ "$DISCUSS_ENABLED" = "true" ] || return 0
  discuss_repo_ok || die "启用讨论执行器必须提供可用的 DISCUSS_REPO_DIR，禁止沿用未知旧副本"
  [[ "$DISCUSS_PINNED" =~ ^[0-9a-f]{40}$ ]] || die "discuss/discussion-group.lock 中缺少有效的 DISCUSSION_COMMIT"
  local ref="${DISCUSS_REPO_REF:-$DISCUSS_PINNED}"
  DISCUSS_COMMIT=$(git -C "$DISCUSS_REPO_DIR" rev-parse --verify -q "${ref}^{commit}") \
    || die "讨论组仓库 ${DISCUSS_REPO_DIR} 中没有提交 ${ref}，请先在该仓库执行 git fetch"
  if [ "$DISCUSS_COMMIT" = "$DISCUSS_PINNED" ]; then
    ok "讨论组项目使用已验证版本 ${DISCUSS_COMMIT:0:12}"
  else
    $SKIP_TESTS && die "讨论组项目 ${DISCUSS_COMMIT:0:12} 不是已验证版本（${DISCUSS_PINNED:0:12}），部署前必须运行兼容测试，不能使用 --skip-tests"
    warn "讨论组项目使用未验证版本 ${DISCUSS_COMMIT:0:12}（已验证版本 ${DISCUSS_PINNED:0:12}），将针对该版本运行兼容测试"
  fi
  local head
  head=$(git -C "$DISCUSS_REPO_DIR" rev-parse HEAD 2>/dev/null || true)
  [ "$head" = "$DISCUSS_COMMIT" ] || warn "讨论组仓库当前检出为 ${head:0:12}，同步的是提交 ${DISCUSS_COMMIT:0:12}（不含工作区修改）"
  # 兼容测试与执行器测试依赖 python3；缺少时测试会跳过，不能作为部署依据
  $SKIP_TESTS || command -v python3 >/dev/null 2>&1 || die "同步讨论组项目前须运行兼容测试，本机缺少 python3"
  DISCUSS_EXPORT=$(mktemp -d)
  trap 'rm -rf "$DISCUSS_EXPORT"' EXIT
  discuss_archive | tar -xf - -C "$DISCUSS_EXPORT" || die "导出讨论组项目失败"
}

# 讨论组执行器：上传讨论组项目、执行器与安装脚本，在服务器上以 root 运行 discuss-setup.sh
setup_discuss() {
  step "讨论组执行器（用户 ${DISCUSS_USER}，目录 ${DISCUSS_DIR}）"
  if [ "$(rsh id -u)" != "0" ] && [ -z "$SUDO" ]; then warn "需要 root 或免密 sudo，执行器部署失败"; return 1; fi
  [ -n "$DISCUSS_COMMIT" ] || { warn "未确定讨论组提交，禁止混用服务器旧副本"; return 1; }
  local stage="$DEPLOY_DIR/.discuss-upload" out
  rsh "rm -rf '$stage' && mkdir -p '$stage' && chmod 755 '$stage'" || return 1
  discuss_archive | gzip | rsh "cat > '$stage/repo.tar.gz'" || return 1
  # 记录实际同步的版本：执行器随心跳上报，并在每个议题开始时写入后台动态
  local verified=false vfile
  [ "$DISCUSS_COMMIT" = "$DISCUSS_PINNED" ] && verified=true
  vfile=$(mktemp) || return 1
  printf '{"repo":"%s","commit":"%s","pinned":"%s","verified":%s,"ref":"%s","deployed_at":"%s"}\n' \
    "$(sed -n 's/^DISCUSSION_REPO=//p' "$DISCUSS_LOCK" | tail -1)" "$DISCUSS_COMMIT" "$DISCUSS_PINNED" "$verified" \
    "$(printf '%s' "${DISCUSS_REPO_REF:-lock}" | tr -cd 'A-Za-z0-9._/-' | cut -c1-80)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$vfile" || { rm -f "$vfile" || warn "临时版本文件清理失败"; return 1; }
  rcp "$vfile" "$stage/discussion-group.json" || return 1
  rm -f "$vfile" || warn "临时版本文件清理失败"
  if $verified; then ok "讨论组项目 ${DISCUSS_COMMIT:0:12}（已验证版本，${DISCUSS_REPO_DIR}）"
  else warn "讨论组项目 ${DISCUSS_COMMIT:0:12}（未验证版本，已验证版本为 ${DISCUSS_PINNED:0:12}）"; fi
  rcp "$ROOT/discuss/worker.py" "$stage/worker.py" || return 1
  rcp "$ROOT/discuss/model_capabilities.py" "$stage/model_capabilities.py" || return 1
  rcp "$ROOT/discuss/council-seats.default.json" "$stage/council-seats.default.json" || return 1
  rcp "$ROOT/discuss/claude-routes.default.json" "$stage/claude-routes.default.json" || return 1
  rcp "$ROOT/discuss/usage_collect.py" "$stage/usage_collect.py" || return 1
  rcp "$ROOT/deploy/bwrap-apparmor.sh" "$stage/bwrap-apparmor.sh" || return 1
  rcp "$ROOT/scripts/check-claude-hook.py" "$stage/check-claude-hook.py" || return 1
  rcp "$ROOT/deploy/agent-launch.sh" "$stage/agent-launch.sh" || return 1
  rcp "$ROOT/deploy/discuss-setup.sh" "$stage/discuss-setup.sh" || return 1
  out=$(rsh "$SUDO env DISCUSS_USER='$DISCUSS_USER' DISCUSS_WORKER_USER='$DISCUSS_WORKER_USER' DISCUSS_DIR='$DISCUSS_DIR' DEPLOY_DIR='$DEPLOY_DIR' STAGE='$stage' AGENTS_UPDATE='$DISCUSS_AGENTS_UPDATE' PLUGIN_UPDATE='$DISCUSS_PLUGIN_UPDATE' HOST_MODEL='$DISCUSS_HOST_MODEL' BWRAP_APPARMOR='$DISCUSS_BWRAP_APPARMOR' FORCE_RESTART='$RESTART_WORKER' bash '$stage/discuss-setup.sh'" 2>&1) || { printf '%s\n' "$out"; rsh "rm -rf '$stage'" || true; warn "执行器部署失败"; return 1; }
  rsh "rm -rf '$stage'" || true
  printf '%s\n' "$out" | grep -v '^NEED_LOGIN' || true
  local need
  need=$(printf '%s\n' "$out" | sed -n 's/^NEED_LOGIN //p')
  if [ -n "$need" ]; then
    warn "以下 CLI 尚未登录：${need}。执行器在所需 CLI 就绪前不会领取议题。请登录服务器后执行："
    printf '      ssh %s\n      sudo -iu %s\n' "$DEPLOY_HOST" "$DISCUSS_USER"
    case " $need " in *" claude "*) printf '      claude                     # 按提示 /login；无浏览器时复制链接到本机浏览器授权，再粘贴授权码\n' ;; esac
    case " $need " in *" codex "*) printf '      codex login --device-auth  # 设备码登录\n' ;; esac
    case " $need " in *" agy "*) printf '      agy                        # 按提示登录 Google 账号\n' ;; esac
    case " $need " in *" opencode "*) printf '      opencode auth login        # 连接模型服务商集成\n' ;; esac
  fi
}

finish_discussion_release() {
  [ "$DISCUSS_ENABLED" = "true" ] || return 0
  if ! setup_discuss; then
    rsh "$SUDO systemctl stop ai-sota-discuss.service" || warn "无法停止执行器，请立即人工停服"
    die "站点已切换，但执行器部署失败；部署未完成。请保持维护，核对整包版本后恢复"
  fi
  local bundle_digest
  bundle_digest=$(discussion_bundle_digest) && [[ "$bundle_digest" =~ ^[0-9a-f]{64}$ ]] || {
    rsh "$SUDO systemctl stop ai-sota-discuss.service" || warn "无法停止执行器，请立即人工停服"
    die "无法记录执行组件版本，部署未完成，请保持维护"
  }
  rsh "mkdir -p '$DEPLOY_DIR/discuss-releases' && printf '%s\\n' '$bundle_digest' > '$DEPLOY_DIR/discuss-releases/$1.sha256'" || {
    rsh "$SUDO systemctl stop ai-sota-discuss.service" || warn "无法停止执行器，请立即人工停服"
    die "无法保存执行组件版本，部署未完成，请保持维护"
  }
}

cmd_worker() {
  [ "$DISCUSS_ENABLED" = "true" ] || warn "deploy.env 中未启用 DISCUSS_ENABLED"
  detect_remote
  step "讨论组执行器"
  rsh "systemctl is-active ai-sota-discuss 2>/dev/null; systemctl show ai-sota-discuss -p ActiveEnterTimestamp --value 2>/dev/null" | sed 's/^/  /' || true
  step "讨论组项目版本"
  rsh "cat /opt/ai-sota-discuss/discussion-group.json 2>/dev/null" | sed 's/^/  /' || warn "未记录（部署时未同步讨论组项目）"
  printf '  已验证版本：%s\n' "${DISCUSS_PINNED:-未知}"
  step "Octopus 插件固定副本"
  rsh "h=\$(getent passwd $DISCUSS_USER | cut -d: -f6); if $SUDO grep -qF .claude/octopus-pin.json $DISCUSS_DIR/scripts/lib/council-env.sh 2>/dev/null; then $SUDO jq -r '\"讨论组固定：\" + .plugin_version + \"-\" + .commit[0:12]' $DISCUSS_DIR/.claude/octopus-pin.json 2>/dev/null || echo '讨论组固定：配置不可读'; else echo '讨论组固定：当前讨论组版本不使用固定副本（council 使用插件市场安装）'; fi; echo '已安装：'; $SUDO ls -1 \"\$h/.claude-octopus/pinned\" 2>/dev/null | sed 's/^/  /' | grep . || echo '  无'" | sed 's/^/  /' || true
  step "最近日志"
  rsh "$SUDO journalctl -u ai-sota-discuss -n 60 --no-pager 2>/dev/null || journalctl -u ai-sota-discuss -n 60 --no-pager" || true
}

clean_image_revision() {
  local sha changes ignored_inputs
  sha=$(git -C "$ROOT" rev-parse --verify HEAD 2>/dev/null) || return 1
  # Actions 检出的讨论组仓库单独按 lock 核对，且由 .dockerignore 排除。
  changes=$(git -C "$ROOT" status --porcelain --untracked-files=all -- . ':(exclude)_discuss/' 2>/dev/null) || return 1
  [ -z "$changes" ] || return 1
  # Git 忽略的额外文件仍可能进入镜像。vendor 由构建阶段生成，不使用工作区副本。
  ignored_inputs=$(git -C "$ROOT" ls-files --others --ignored --exclude-standard -- src public scripts \
    ':(exclude)public/vendor/' 2>/dev/null) || return 1
  [ -z "$ignored_inputs" ] || return 1
  printf '%s\n' "$sha"
}

check_auto_deploy_inputs() {
  [ -n "${AUTO_MERGE_SHA:-}" ] || return 0
  [[ "$AUTO_MERGE_SHA" =~ ^[0-9a-f]{40}$ ]] && [ "$(clean_image_revision)" = "$AUTO_MERGE_SHA" ] \
    || die "自动部署必须使用事件指定的合并提交和干净的工作区"
  [ "$RESTART_WORKER" = "false" ] && [ "$SKIP_TESTS" = "false" ] || die "自动部署禁止强制重启执行器或跳过测试"
  [ -z "$DISCUSS_REPO_REF" ] || [ "$DISCUSS_REPO_REF" = "$DISCUSS_PINNED" ] \
    || die "自动部署禁止覆盖讨论组锁定版本"
}

check_auto_maintenance() {
  rsh "$DOCKER exec -i ai-report-site node --input-type=module -" < "$ROOT/scripts/ci/check-deploy-maintenance.mjs" \
    || die "无法确认维护模式且无在途讨论，自动部署已停止"
}

check_auto_deploy() {
  [ -n "$DOCKER" ] || die "自动部署需有可访问的既有站点，首次安装请手动部署"
  local deployed_tag image_record deployed_image deployed_sha active range
  deployed_tag=$(rsh "tail -n 1 '$DEPLOY_DIR/releases'") || die "无法确认已部署版本"
  [[ "$deployed_tag" =~ ^[0-9]{8}-[0-9]{6}-([0-9a-f]{7,40})$ ]] || die "已部署版本缺少可核对的 Git 提交"
  local tag_sha="${BASH_REMATCH[1]}"
  image_record=$(rsh "$DOCKER image inspect --format '{{.Id}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}' '$IMAGE:$deployed_tag'") \
    || die "无法确认已部署镜像"
  read -r deployed_image deployed_sha <<< "$image_record"
  [[ "$deployed_sha" =~ ^[0-9a-f]{40}$ && "$deployed_sha" == "$tag_sha"* ]] \
    || die "线上镜像缺少与发布记录一致的干净构建提交，请先手动部署"
  active=$(rsh "$DOCKER inspect --type container --format '{{.State.Health.Status}} {{.Image}}' ai-report-site") \
    || die "无法确认当前站点容器"
  [ -n "$deployed_image" ] && [ "$active" = "healthy $deployed_image" ] || die "站点不健康或与已部署版本记录不符"
  range=$(cd "$ROOT" && node scripts/ci/tri-agent-auto.mjs verify-deploy-range "$deployed_sha") \
    || die "自动部署范围核对未通过，请按手动流程部署"
  case "$range" in
    already-deployed) ok "目标提交已部署，跳过重复切换，继续独立健康核验"; exit 0 ;;
    forward) check_auto_maintenance ;;
    *) die "无法确认自动部署范围" ;;
  esac
}

if [ -n "$RELEASE_OWNER$RELEASE_SHA$RELEASE_URL" ] || [ "$CMD" = verify-release ]; then
  [[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ && "$RELEASE_OWNER" =~ ^gha-[1-9][0-9]*-[1-9][0-9]*$ ]] \
    && [ -z "$AUTO_MERGE_SHA" ] && [ "$RESTART_WORKER" = false ] \
    || die "受控发布必须提供有效目标与归属，禁止自动接力或强制重启"
  [[ "$DEPLOY_DIR" =~ ^/[A-Za-z0-9._/-]+$ && "$DEPLOY_DIR" != / ]] || die "受控发布的 DEPLOY_DIR 无效"
  [[ "$DEPLOY_DIR/" != *'/../'* && "$DEPLOY_DIR/" != *'/./'* ]] || die "受控发布的 DEPLOY_DIR 必须为规范路径"
  CONFIG=$(cd "$(dirname "$CONFIG")" && pwd -P)/$(basename "$CONFIG")
  RELEASE_URL=$(cd "$ROOT" && node --input-type=module -e '
    import { parseDeployEnv, resolveSiteUrl } from "./scripts/ci/verify-deploy-issues.mjs";
    import { readFileSync } from "node:fs";
    const result = resolveSiteUrl({ deployEnv: parseDeployEnv(readFileSync(process.argv[1], "utf8")), override: process.argv[2] });
    if (result.error) throw new Error(result.error);
    const url = new URL(result.url);
    if (url.username || url.password || url.search || url.hash) throw new Error("站点核验 URL 不能包含凭据、查询或片段");
    console.log(result.url);
  ' "$CONFIG" "$RELEASE_URL") || die "无法确定外部站点健康核验地址"
  source "$ROOT/deploy/release-guard.sh"
fi

cmd_deploy() {
  step "检查本机环境"
  command -v docker >/dev/null || die "本机未安装 Docker"
  docker buildx version >/dev/null 2>&1 || die "本机 Docker 缺少 buildx 插件"
  ok "Docker $(docker version --format '{{.Client.Version}}')"

  step "检查服务器 $DEPLOY_HOST"
  detect_remote
  if [ -n "${AUTO_MERGE_SHA:-}" ]; then check_auto_deploy; fi
  if remote_discussion_installed && [ "$DISCUSS_ENABLED" != "true" ]; then
    die "远端已安装执行器，但本地 DISCUSS_ENABLED 未开启，请先对齐部署配置，禁止仅切换站点"
  fi
  check_backup_remote_prereqs
  local arch
  arch=$(rsh uname -m)
  case "$arch" in
    aarch64|arm64) ok "架构 $arch" ;;
    *) die "服务器架构为 ${arch}，本脚本构建的是 linux/arm64 镜像" ;;
  esac
  ok "系统 $(rsh "sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | tr -d '\"'" || echo 未知)"
  if [ "$(rsh id -u)" != "0" ] && [ -z "$SUDO" ]; then
    warn "当前用户没有免密 sudo，将只能使用其有权限的目录与 Docker"
  fi

  if [ -z "$DOCKER" ]; then
    if [ "$INSTALL_DOCKER" = "true" ]; then
      [ "$(rsh id -u)" = "0" ] || [ -n "$SUDO" ] || die "安装 Docker 需要 root 或免密 sudo"
      step "安装 Docker（get.docker.com${DOCKER_MIRROR:+，镜像源 $DOCKER_MIRROR}）"
      rsh "curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && $SUDO sh /tmp/get-docker.sh ${DOCKER_MIRROR:+--mirror $DOCKER_MIRROR} >/tmp/get-docker.log 2>&1 && $SUDO systemctl enable --now docker >/dev/null 2>&1" \
        || { rsh "tail -20 /tmp/get-docker.log" || true; die "Docker 安装失败（服务器日志 /tmp/get-docker.log）"; }
      detect_remote
      [ -n "$DOCKER" ] || die "Docker 安装后仍不可用"
    else
      die "服务器未安装 Docker（或当前用户无权使用）。可在配置中设置 INSTALL_DOCKER=true 自动安装"
    fi
  fi
  rsh "$DOCKER compose version" >/dev/null 2>&1 || die "服务器缺少 docker compose v2 插件（apt install docker-compose-plugin）"
  ok "Docker $(rsh "$DOCKER version --format '{{.Server.Version}}'")，compose $(rsh "$DOCKER compose version --short")"

  local first=false
  rsh "test -f '$DEPLOY_DIR/.env'" || first=true
  $first && warn "首次部署：将初始化 $DEPLOY_DIR 并生成管理员密码"

  local pre_backup="" pre_schema="" release_generation="" release_worker_after=0
  if [ -n "${RELEASE_OWNER:-}" ]; then
    local previous_revision
    [ "$first" = false ] && [ "$(rsh "$DOCKER inspect --type container --format '{{.State.Health.Status}}' ai-report-site")" = healthy ] \
      || die "受控升级必须从已有且健康的站点执行，首次安装请走独立初始化流程"
    [ "$(clean_image_revision)" = "$RELEASE_SHA" ] || die "当前工作区与发布目标不一致"
    if [ "$DISCUSS_ENABLED" = true ]; then
      [ "$DISCUSS_COMMIT" = "$DISCUSS_PINNED" ] || die "受控发布必须部署讨论组锁定版本"
    fi
    previous_revision=$(running_image_revision) || die "无法识别当前运行的站点镜像"
    # 未显式确认目标时，预检所用的已验收基线必须与实际运行版本相同。
    if [ -n "${EXPECTED_RUNNING_SHA:-}" ] && [ "$previous_revision" != "$EXPECTED_RUNNING_SHA" ]; then
      die "线上版本与预检基线不一致，请核对实际发布范围并填写 target_sha"
    fi
    if [[ "$previous_revision" =~ ^[0-9a-f]{40}$ ]]; then
      git -C "$ROOT" merge-base --is-ancestor "$previous_revision" "$RELEASE_SHA" \
        || die "当前线上提交不在发布目标历史中，请人工核对，禁止旧运行回退站点"
    fi
    local previous_accepted_candidate=""
    if [[ "$previous_revision" =~ ^[0-9a-f]{40}$ ]]; then previous_accepted_candidate=$previous_revision; fi
    begin_owned_release "$previous_accepted_candidate"
    [ "$(running_image_revision)" = "$previous_revision" ] || die "建立维护期间线上镜像发生变化，停止切换"
    pre_schema=$(get_db_schema_version "$IMAGE:latest" || true)
    release_stage deploy "构建与部署目标提交"
  fi

  if ! $SKIP_TESTS; then
    step "运行本地测试"
    # 同步讨论组项目时，兼容测试针对即将部署的讨论组版本运行（DISCUSSION_GROUP_DIR）
    (cd "$ROOT" && DISCUSSION_GROUP_DIR="$DISCUSS_EXPORT" npm test >/tmp/ai-report-site-test.log 2>&1) || { tail -30 /tmp/ai-report-site-test.log; die "测试未通过，已中止部署（跳过测试可加 --skip-tests）"; }
    ok "$(grep -E '^ℹ pass' /tmp/ai-report-site-test.log | sed 's/ℹ //')"
    # 测试通过 importlib 加载 scripts 下 Python 脚本时可能生成 __pycache__，清理后再做干净工作区校验
    find "$ROOT/src" "$ROOT/public" "$ROOT/scripts" -type d -name __pycache__ -prune -exec rm -rf {} +
  fi

  local tag revision
  tag="$(date +%Y%m%d-%H%M%S)"
  if git -C "$ROOT" rev-parse --short HEAD >/dev/null 2>&1; then tag="$tag-$(git -C "$ROOT" rev-parse --short HEAD)"; fi
  revision=$(clean_image_revision || true)
  if [ -n "${AUTO_MERGE_SHA:-}" ] && [ "$revision" != "$AUTO_MERGE_SHA" ]; then
    die "构建前的工作区或提交发生变化，已停止自动部署"
  fi
  if [ -n "${RELEASE_OWNER:-}" ] && [ "$revision" != "$RELEASE_SHA" ]; then
    die "构建前的工作区或提交发生变化，已停止本次发布"
  fi
  local build_args=(--platform linux/arm64 -t "$IMAGE:$tag" --load)
  if [ -n "$revision" ]; then
    build_args+=(--label "org.opencontainers.image.revision=$revision")
  fi

  step "构建镜像 $IMAGE:${tag}（linux/arm64）"
  docker buildx build "${build_args[@]}" "$ROOT" 2>&1 | tail -3
  ok "镜像大小 $(docker image inspect "$IMAGE:$tag" --format '{{.Size}}' | awk '{printf "%.0f MB", $1/1024/1024}')"

  step "传输镜像到服务器"
  docker save "$IMAGE:$tag" | gzip -1 | rsh "gunzip | $DOCKER load" | tail -1
  if ! rsh "$DOCKER image inspect $CADDY_IMAGE" >/dev/null 2>&1; then
    if rsh "$DOCKER pull $CADDY_IMAGE" >/dev/null 2>&1; then
      ok "服务器已拉取 $CADDY_IMAGE"
    else
      warn "服务器无法拉取 ${CADDY_IMAGE}，改为从本机传输"
      docker pull --platform linux/arm64 "$CADDY_IMAGE" >/dev/null
      docker save "$CADDY_IMAGE" | gzip -1 | rsh "gunzip | $DOCKER load" | tail -1
    fi
  fi
  ok "镜像已就绪"
  # 本机只保留最近两个构建，避免镜像堆积
  docker images "$IMAGE" --format '{{.Tag}}' | grep -E '^[0-9]{8}-' | sort -r | tail -n +3 | while read -r t; do docker rmi "$IMAGE:$t" >/dev/null 2>&1 || true; done

  if [ -n "${RELEASE_OWNER:-}" ]; then
    release_db check >/dev/null || die "写入服务器配置前维护归属已变化，停止切换"
  fi
  step "准备部署目录 $DEPLOY_DIR"
  # 数据目录只允许容器内的应用用户（uid 1000）访问
  rsh "$SUDO mkdir -p '$DEPLOY_DIR/data' && $SUDO chown -R 1000:1000 '$DEPLOY_DIR/data' && $SUDO chmod 700 '$DEPLOY_DIR/data'"
  [ -n "$SUDO" ] && rsh "$SUDO chown \$(id -u):\$(id -g) '$DEPLOY_DIR'"
  [ "$CLOUDFLARE_PROXY" = "true" ] && load_cf_ranges
  local tmpc
  tmpc=$(mktemp)
  render_caddyfile > "$tmpc"
  rcp "$ROOT/deploy/docker-compose.yml" "$DEPLOY_DIR/docker-compose.yml"
  rcp "$tmpc" "$DEPLOY_DIR/Caddyfile"
  rm -f "$tmpc"
  # mktemp 生成的文件为 600；Caddy 容器去掉了 DAC_OVERRIDE，属主非 root 时须可被其他用户读取（内容不含密钥）
  rsh "chmod 644 '$DEPLOY_DIR/Caddyfile' '$DEPLOY_DIR/docker-compose.yml'"
  ok "已上传 docker-compose.yml 与 Caddyfile（站点地址 ${SITE_ADDRESS}）"
  # 本地配置（机构名等敏感关键词、内部标签词表）不入库，存在时随部署上传
  if [ -f "$ROOT/deploy/site.local.json" ]; then
    rcp_secret "$ROOT/deploy/site.local.json" "$DEPLOY_DIR/.site.local.json.tmp"
    rsh "$SUDO mv '$DEPLOY_DIR/.site.local.json.tmp' '$DEPLOY_DIR/data/site.local.json' && $SUDO chown 1000:1000 '$DEPLOY_DIR/data/site.local.json' && $SUDO chmod 600 '$DEPLOY_DIR/data/site.local.json'"
    ok "已上传本地配置 site.local.json"
  fi

  local admin_pw="" publish_token=""
  if $first; then
    admin_pw=$(gen_secret 20)
    publish_token="rs_$(gen_secret 40)"
    local envf
    envf=$(mktemp)
    cat > "$envf" <<EOF
# 站点运行配置（由 deploy.sh 首次部署时生成；修改后执行 docker compose up -d 生效）
SITE_TITLE=$SITE_TITLE
SITE_TAGLINE=$SITE_TAGLINE
PUBLIC_URL=$PUBLIC_URL
ADMIN_USER=${ADMIN_USER:-admin}
# 初始管理员密码；在后台“设置”中修改后，以数据库中的新密码为准
ADMIN_PASSWORD=$admin_pw
SESSION_SECRET=$(gen_secret 64)
# 引导发布令牌，供本地 publish.sh 使用；也可在后台“发布令牌”页另建并删除此行
PUBLISH_TOKEN=$publish_token
SECURE_COOKIES=$HTTPS
LOG_LEVEL=info
EOF
    rcp_secret "$envf" "$DEPLOY_DIR/.env"
    rm -f "$envf"
    rsh "chmod 600 '$DEPLOY_DIR/.env'"
    ok "已生成 .env"
  fi

  # 后台来源白名单：以 deploy.env 为准，每次部署同步到服务器 .env；留空则删除（不限制）
  case "$ADMIN_ALLOWED_IPS" in *[!0-9A-Fa-f:.,/\ ]*) die "ADMIN_ALLOWED_IPS 只能包含 IP 地址或网段，用逗号分隔" ;; esac
  rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -v '^ADMIN_ALLOWED_IPS=' .env; ${ADMIN_ALLOWED_IPS:+echo 'ADMIN_ALLOWED_IPS=$ADMIN_ALLOWED_IPS';} } > .env.new && mv .env.new .env && chmod 600 .env"
  if [ -n "$ADMIN_ALLOWED_IPS" ]; then ok "后台来源白名单：$ADMIN_ALLOWED_IPS"; else warn "未设置后台来源白名单，请在后台启用两步验证"; fi

  # 管理员用户名：deploy.env 中设置了才同步（格式已在读取配置时校验）
  if [ -n "$ADMIN_USER" ]; then
    local cur_user
    cur_user=$(rsh "sed -n 's/^ADMIN_USER=//p' '$DEPLOY_DIR/.env'" || true)
    if [ "$cur_user" != "$ADMIN_USER" ]; then
      rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -v '^ADMIN_USER=' .env; printf '%s\\n' 'ADMIN_USER=$ADMIN_USER'; } > .env.new && mv .env.new .env && chmod 600 .env"
      ok "管理员用户名：${cur_user:-（未设置）} → ${ADMIN_USER}（密码不变，下次登录使用新用户名）"
    fi
  fi

  # 标志文字、首页大标题与浏览器标题、统计脚本开关：deploy.env 中设置了才同步（未设置时保留服务器 .env 现有值或程序默认值）
  local k v
  for k in BRAND_NAME BRAND_SUB SITE_HEADLINE SITE_HOME_TITLE CF_WEB_ANALYTICS; do
    v="${!k}"
    [ -n "$v" ] || continue
    case "$v" in *[\'\"\$\`\\]*) die "$k 不能包含引号、\$、反引号或反斜杠" ;; esac
    rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -v '^$k=' .env; printf '%s\\n' '$k=$v'; } > .env.new && mv .env.new .env && chmod 600 .env"
    ok "$k=$v"
  done
  # HTTP 部署也同步对外地址；未配置时站点关闭议题申请与发信（不会改用请求中的主机地址）
  set_env PUBLIC_URL "$PUBLIC_URL" quote

  # 议题申请发信配置：设置了才同步；密码用单引号包裹按字面读取
  for k in SMTP_HOST SMTP_PORT SMTP_SECURE SMTP_USER MAIL_FROM SMTP_PASS; do
    v="${!k}"
    [ -n "$v" ] || continue
    case "$v" in *$'\n'*|*\'*) die "$k 不能包含换行或单引号" ;; esac
    if [ "$k" = "SMTP_PASS" ]; then set_env "$k" "$v" quote; ok "SMTP_PASS=（已同步，不显示）"
    else set_env "$k" "$v"; ok "$k=$v"; fi
  done
  # 报告订阅邮件每日上限：设置了才同步（删除该行不会清除服务器上的值）
  if [ -n "$SUBSCRIPTION_DAILY_MAX" ]; then set_env SUBSCRIPTION_DAILY_MAX "$SUBSCRIPTION_DAILY_MAX"; ok "SUBSCRIPTION_DAILY_MAX=$SUBSCRIPTION_DAILY_MAX"; fi
  # 管理员通知：设置了才同步；令牌按字面读取不回显；显式写 PUSHPLUS_TOKEN= 则清除服务器上的令牌
  if [ "$PUSHPLUS_TOKEN_CLEAR" = "true" ]; then
    rsh "cd '$DEPLOY_DIR' && umask 077 && { grep -Ev '^[[:space:]]*PUSHPLUS_TOKEN[[:space:]]*=' .env || true; } > .env.new && mv .env.new .env && chmod 600 .env"
    ok "已清除服务器上的 PUSHPLUS_TOKEN，PushPlus 通知关闭"
  fi
  for k in PUSHPLUS_TOKEN PUSHPLUS_CHANNEL; do
    v="${!k}"
    [ -n "$v" ] || continue
    case "$v" in *$'\n'*|*\'*) die "$k 不能包含换行或单引号" ;; esac
    if [ "$k" = "PUSHPLUS_TOKEN" ]; then set_env "$k" "$v" quote; ok "PUSHPLUS_TOKEN=（已同步，不显示）"
    else set_env "$k" "$v"; ok "$k=$v"; fi
  done
  # Cloudflare 缓存刷新凭据：显式写空值则清除对应行；非空值按单引号字面同步且不回显明文
  sync_cloudflare_env
  [ -n "$SMTP_HOST" ] || rsh "grep -q '^SMTP_HOST=.' '$DEPLOY_DIR/.env'" || warn "未配置 SMTP_HOST：议题申请入口关闭（需要发送校验邮件）"

  # 讨论执行器令牌：在服务器上生成并只保存在服务器（站点 .env 与执行器环境文件）
  if [ "$DISCUSS_ENABLED" = "true" ]; then
    rsh "cd '$DEPLOY_DIR' && grep -q '^DISCUSS_WORKER_TOKEN=.' .env || { umask 077; printf 'DISCUSS_WORKER_TOKEN=%s\\n' \"\$(head -c 64 /dev/urandom | base64 | tr -dc A-Za-z0-9 | head -c 48)\" >> .env; }"
  fi

  # Compose 启动前先准备普通文件，防止缺失的挂载源被创建为目录。
  rcp "$ROOT/discuss/claude-routes.default.json" "$DEPLOY_DIR/claude-routes.default.json"
  if [ "$DISCUSS_ENABLED" = "true" ]; then
    rsh "if [ ! -e /etc/ai-sota-routes.json ]; then $SUDO install -m 644 '$DEPLOY_DIR/claude-routes.default.json' /etc/ai-sota-routes.json; fi; test -f /etc/ai-sota-routes.json" \
      || die "权威路由登记 /etc/ai-sota-routes.json 不是可用的普通文件"
    rsh "$SUDO python3 -c '
import json, sys, os
default_path, target_path = sys.argv[1], sys.argv[2]
try:
    with open(default_path, \"r\", encoding=\"utf-8\") as f:
        d_data = json.load(f)
    with open(target_path, \"r\", encoding=\"utf-8\") as f:
        t_data = json.load(f)
    t_routes = t_data.get(\"routes\", []) if isinstance(t_data, dict) else []
    existing_by_id = {r.get(\"id\"): r for r in t_routes if isinstance(r, dict) and r.get(\"id\")}
    default_routes = [r for r in d_data.get(\"routes\", []) if isinstance(r, dict) and r.get(\"id\")]
    # 随包曾发布的官方默认端点：仅当现有端点仍是这些已知值时才自动升级，
    # 自定义网关端点保留并告警，避免覆盖运维反代。
    official_endpoints = {
        \"route-opencode-compat\": {
            \"https://opencode.ai/inference/anthropic\",
            \"https://opencode.ai/inference/go\",
            \"https://opencode.ai/inference/go/anthropic\",
        }
    }
    # 随包发布过、又在后续版本移除的模型 ID：仅清理这些已知项，
    # 运维自行添加的模型一律保留。
    deprecated_models = {
        \"route-opencode-compat\": {
            \"claude-sonnet-5-5\", \"claude-opus-5-5\", \"claude-3-7-sonnet-20250219\",
            \"iceman-free\", \"muse-spark-1.3\", \"muse-spark-1.2\",
            \"mimo-v2.5\", \"mimo-v2.5-pro\",
            \"opencode/deepseek-v4-flash-free\", \"opencode/glm-5.1\",
        }
    }
    added = []
    updated = []
    versions = []
    endpoint_updates = []
    removed = []
    drifted = []
    for dr in default_routes:
        rid = dr[\"id\"]
        if rid not in existing_by_id:
            t_routes.append(dr)
            existing_by_id[rid] = dr
            added.append(rid)
        else:
            tr = existing_by_id[rid]
            changed = False
            if str(tr.get(\"version\") or \"1\") != str(dr.get(\"version\") or \"1\"):
                tr[\"version\"] = dr.get(\"version\") or \"1\"
                if dr.get(\"name\"):
                    tr[\"name\"] = dr[\"name\"]
                versions.append(rid)
                changed = True
            if tr.get(\"endpoint\") and dr.get(\"endpoint\") and tr[\"endpoint\"] != dr[\"endpoint\"]:
                if tr[\"endpoint\"] in official_endpoints.get(rid, set()):
                    tr[\"endpoint\"] = dr[\"endpoint\"]
                    endpoint_updates.append(rid)
                    changed = True
                else:
                    drifted.append(rid)
            d_models = dr.get(\"models\")
            if isinstance(d_models, dict):
                t_models = tr.get(\"models\")
                if not isinstance(t_models, dict):
                    t_models = {}
                    tr[\"models\"] = t_models
                dropped = [m for m in list(t_models) if m in deprecated_models.get(rid, set()) and m not in d_models]
                for m in dropped:
                    del t_models[m]
                if dropped:
                    removed.append(\"%s（%s）\" % (rid, \", \".join(dropped)))
                    changed = True
                for m_id, m_spec in d_models.items():
                    if m_id not in t_models or t_models[m_id] != m_spec:
                        t_models[m_id] = m_spec
                        changed = True
            if changed:
                updated.append(rid)
    if added or updated:
        t_data[\"routes\"] = t_routes
        tmp = f\"{target_path}.{os.getpid()}.tmp\"
        try:
            with open(tmp, \"w\", encoding=\"utf-8\") as f:
                json.dump(t_data, f, ensure_ascii=False, indent=2)
                f.write(\"\\n\")
            os.replace(tmp, target_path)
            os.chmod(target_path, 0o644)
        finally:
            if os.path.exists(tmp):
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        msgs = []
        if added:
            msgs.append(\"新增路由 \" + \", \".join(added))
        if updated:
            msgs.append(\"升级同步 \" + \", \".join(updated))
        if versions:
            msgs.append(\"同步版本 \" + \", \".join(versions))
        if endpoint_updates:
            msgs.append(\"同步端点 \" + \", \".join(endpoint_updates))
        if removed:
            msgs.append(\"清理弃用模型 \" + \"；\".join(removed))
        print(\"  ✓ 已自动将随包默认配置合并至 /etc/ai-sota-routes.json：\" + \"；\".join(msgs))
    if drifted:
        print(\"  ⚠ 以下路由的端点与随包默认不同（保留现有值，请人工确认）：\" + \", \".join(drifted))
except Exception as e:
    print(\"路由自动合并跳过：\" + str(e), file=sys.stderr)
' '$DEPLOY_DIR/claude-routes.default.json' /etc/ai-sota-routes.json" || true
    if ! rsh "cmp -s '$DEPLOY_DIR/claude-routes.default.json' /etc/ai-sota-routes.json" 2>/dev/null; then
      warn "服务器 /etc/ai-sota-routes.json 包含与新版随包默认不同的配置（已保留）"
    fi
    set_env CLAUDE_ROUTES_HOST_FILE /etc/ai-sota-routes.json
  else
    set_env CLAUDE_ROUTES_HOST_FILE ./claude-routes.default.json
  fi

  if [ -n "${RELEASE_OWNER:-}" ]; then
    release_db check >/dev/null || die "切换版本前维护归属已变化，停止切换"
  elif rsh "$DOCKER ps --format '{{.Names}}' | grep -qx ai-report-site"; then
    step "升级前备份数据库"
    if ! pre_backup=$(compose exec -T app node src/tasks.js backup 2>/dev/null | tail -1 | tr -d '\r') || [ -z "$pre_backup" ]; then
      die "升级前备份数据库失败，已中止部署"
    fi
    ok "升级前已备份数据库：${pre_backup##*/}"
    pre_schema=$(get_db_schema_version "$IMAGE:latest" || true)
  elif rsh "test -f '$DEPLOY_DIR/data/site.db' 2>/dev/null"; then
    warn "应用容器未在运行，跳过升级前自动备份；若新版本健康检查未通过将无法自动恢复数据库"
  fi

  if [ -n "${AUTO_MERGE_SHA:-}" ]; then
    [ -n "$pre_backup" ] || die "自动部署未取得升级前备份"
    check_auto_maintenance
  fi
  # 异地上传在停止旧执行器和切换站点前完成校验、安装与启停；失败时保留上一份有效配置并中止部署。
  apply_backup_remote
  # 升级前须由运维确认无在途议题并开启维护；切换期间先停止旧 worker，避免版本混用。
  if remote_discussion_installed; then
    rsh "$SUDO systemctl stop ai-sota-discuss.service" || die "无法停止旧执行器，已中止站点切换"
  fi
  if [ -n "${RELEASE_OWNER:-}" ]; then
    release_db check >/dev/null || die "切换前最终维护检查失败，停止切换"
    release_worker_after=$(rsh 'date +%s%3N') || die "无法记录执行器心跳起点"
    [[ "$release_worker_after" =~ ^[0-9]{13}$ ]] || die "执行器心跳起点格式无效"
  fi
  step "启动服务"
  local prev
  prev=$(rsh "tail -1 '$DEPLOY_DIR/releases' 2>/dev/null" || true)
  rsh "$DOCKER tag $IMAGE:$tag $IMAGE:latest"
  if compose up -d --remove-orphans 2>&1 | tail -4 && wait_healthy; then
    ok "服务健康"
    reload_caddy
  else
    warn "新版本健康检查未通过，最近日志："
    compose logs --tail 40 app || true
    if [ -n "$prev" ]; then
      warn "自动回滚到 $prev"
      local cur_schema need_restore=false
      cur_schema=$(get_db_schema_version "$IMAGE:$tag" || true)
      if [ -z "$pre_schema" ]; then
        warn "升级前数据库版本未知，按可能发生迁移保守处理，准备恢复升级前备份"
        need_restore=true
      elif [ -z "$cur_schema" ]; then
        warn "无法确认新版本数据库版本，按已发生迁移保守处理，准备恢复升级前备份"
        need_restore=true
      elif [ "$cur_schema" -gt "$pre_schema" ]; then
        warn "检测到数据库已从 v${pre_schema} 迁移至 v${cur_schema}，旧代码无法在新版本库上运行"
        need_restore=true
      fi
      if $need_restore; then
        if [ -n "$pre_backup" ]; then
          step "自动恢复升级前数据库备份：${pre_backup##*/}"
          if [ -n "${RELEASE_OWNER:-}" ]; then
            compose stop app >/dev/null 2>&1 || die "不能停止站点，未覆盖数据库；请人工回滚"
            rsh "$DOCKER run --rm -i -v '$DEPLOY_DIR/data:/data' '$IMAGE:$prev' node --input-type=module - check '$RELEASE_OWNER' '$RELEASE_SHA' '$release_generation'" \
              < "$ROOT/scripts/ci/deployment-release.mjs" >/dev/null \
              || die "维护归属已变化或无法核对，保留数据库和人工维护，请人工回滚"
          else
            compose stop app >/dev/null 2>&1 || true
          fi
          if ! rsh "$SUDO cp -p '$DEPLOY_DIR/data/backups/${pre_backup##*/}' '$DEPLOY_DIR/data/site.db' && $SUDO chown 1000:1000 '$DEPLOY_DIR/data/site.db' && $SUDO chmod 600 '$DEPLOY_DIR/data/site.db' && $SUDO rm -f '$DEPLOY_DIR/data/site.db-wal' '$DEPLOY_DIR/data/site.db-shm'"; then
            warn "自动恢复数据库失败！应用当前已停止，镜像标签为 $tag"
            warn "请手动登录服务器恢复备份：$SUDO cp -p '$DEPLOY_DIR/data/backups/${pre_backup##*/}' '$DEPLOY_DIR/data/site.db'"
            die "自动恢复数据库失败，已中止自动回滚"
          fi
          ok "已恢复升级前数据库"
        else
          die "可能发生跨版本数据库迁移后部署失败，但无升级前备份可用（例如部署前应用未运行），无法安全自动回滚；请手动登录服务器排查"
        fi
      fi
      rsh "$DOCKER tag $IMAGE:$prev $IMAGE:latest"
      compose up -d --remove-orphans >/dev/null 2>&1
      wait_healthy && die "已回滚到 ${prev}，新版本 $tag 部署失败" || die "回滚后仍不健康，请登录服务器排查"
    fi
    die "部署失败"
  fi

  if [ -n "${RELEASE_OWNER:-}" ]; then
    release_db check >/dev/null || die "执行器切换前维护归属已变化，保留当前维护"
    [ "$DISCUSS_ENABLED" != "true" ] || release_stage worker "安装并启动讨论执行器"
    finish_discussion_release "$tag"
    verify_owned_release_health
    rsh "echo '$tag' >> '$DEPLOY_DIR/releases'"
    finish_owned_release
    ok "发布已验收：$RELEASE_SHA"
    return 0
  fi

  step "清理旧镜像（保留最近 $KEEP_IMAGES 个）"
  rsh "$DOCKER images $IMAGE --format '{{.Tag}}' | grep -v '^latest$' | sort -r | tail -n +$((KEEP_IMAGES + 1)) | xargs -r -I{} $DOCKER rmi $IMAGE:{}" >/dev/null 2>&1 || true
  rsh "$DOCKER image prune -f" >/dev/null 2>&1 || true
  ok "完成"

  step "外部访问检查"
  local url
  if [ -n "$CHECK_URL" ]; then url="${CHECK_URL%/}"
  elif $HTTPS; then url="https://$DOMAIN"; else url="http://$(echo "$DEPLOY_HOST" | sed 's/.*@//')"; fi
  local code=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$url/healthz" || true)
    [ "$code" = "200" ] && break
    sleep 6
  done
  if [ "$code" = "200" ]; then ok "$url/healthz 可访问"
  else warn "暂时无法从本机访问 ${url}（HTTP ${code:-无响应}）。请确认 DNS 已解析到服务器、安全组放行 80/443；首次申请证书可能需要一两分钟"; fi

  finish_discussion_release "$tag"
  rsh "echo '$tag' >> '$DEPLOY_DIR/releases'"

  printf '\n%s部署完成%s  版本 %s\n' "$G$B" "$N" "$tag"
  printf '  站点      %s\n' "$url"
  printf '  后台      %s/admin\n' "$url"
  if $first; then
    printf '\n%s首次部署生成的凭据（只显示这一次，请妥善保存）%s\n' "$Y$B" "$N"
    printf '  管理员    admin / %s\n' "$admin_pw"
    printf '  发布令牌  %s\n' "$publish_token"
    printf '\n  配置本机发布命令：\n    ./cli/publish.sh login %s %s\n' "$url" "$publish_token"
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "$CMD" in
    # 先在本机确定讨论组项目版本（失败时不触碰服务器），再部署
    deploy) check_auto_deploy_inputs; prepare_discuss_repo; cmd_deploy ;;
    verify-release) verify_accepted_release ;;
    rollback) cmd_rollback ;;
    backup) cmd_backup ;;
    status) cmd_status ;;
    logs) cmd_logs ;;
    reset-password) cmd_reset_password ;;
    cert) cmd_cert ;;
    worker) cmd_worker ;;
  esac
fi

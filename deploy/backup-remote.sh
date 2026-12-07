#!/usr/bin/env bash
# 将站点已有的本地 SQLite 快照只读复制、校验、压缩后单向上传到 OCI Object Storage（S3 兼容接口）。
#
# 本脚本由 systemd 定时器以 root 运行，只读取部署目录 data/backups/ 中已有的
# site-YYYYMMDD-HHMMSS.db，不调用应用备份命令，不生成或轮转本地快照。
# 非敏感配置来自 /etc/ai-sota-backup-remote.env（由 deploy.sh 写入），
# 实际 OCI 访问密钥只从 /etc/ai-sota-backup.env（root:root 0600）读取。
#
# 运维子命令（不访问网络、不读取凭据）：
#   backup-remote.sh lifecycle-pattern [前缀]   输出 OCI 完整对象键过滤模式
#   backup-remote.sh object-key <快照名> [前缀] 输出站点快照映射后的对象键
set -euo pipefail
export LC_ALL=C
umask 077

BACKUP_REMOTE_CONFIG="${BACKUP_REMOTE_CONFIG:-/etc/ai-sota-backup-remote.env}"
BACKUP_REMOTE_CREDENTIALS="${BACKUP_REMOTE_CREDENTIALS:-/etc/ai-sota-backup.env}"
BACKUP_REMOTE_ENABLED="${BACKUP_REMOTE_ENABLED:-false}"
BACKUP_REMOTE_BACKUP_DIR="${BACKUP_REMOTE_BACKUP_DIR:-}"
BACKUP_REMOTE_ENDPOINT="${BACKUP_REMOTE_ENDPOINT:-}"
BACKUP_REMOTE_REGION="${BACKUP_REMOTE_REGION:-}"
BACKUP_REMOTE_BUCKET="${BACKUP_REMOTE_BUCKET:-}"
BACKUP_REMOTE_PREFIX="${BACKUP_REMOTE_PREFIX-db/}"
BACKUP_REMOTE_SITE_ENV="${BACKUP_REMOTE_SITE_ENV:-}"
BACKUP_REMOTE_SETTLE_SECONDS="${BACKUP_REMOTE_SETTLE_SECONDS:-2}"
PUSHPLUS_TOKEN="${PUSHPLUS_TOKEN:-}"
PUSHPLUS_CHANNEL="${PUSHPLUS_CHANNEL:-}"
OCI_ACCESS_KEY_ID="${OCI_ACCESS_KEY_ID:-}"
OCI_SECRET_ACCESS_KEY="${OCI_SECRET_ACCESS_KEY:-}"

OBJECT_NAME_PATTERN='ai-sota-db-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].sqlite.gz'
TMP_DIR=""

# 跨平台 stat 封装：GNU stat（Linux）使用 -c，BSD stat（macOS）使用 -f。
stat_size_mtime() {
  if stat -c '%s:%Y' -- "$1" >/dev/null 2>&1; then
    stat -c '%s:%Y' -- "$1"
  else
    stat -f '%z:%m' -- "$1"
  fi
}
stat_size() {
  if stat -c '%s' -- "$1" >/dev/null 2>&1; then
    stat -c '%s' -- "$1"
  else
    stat -f '%z' -- "$1"
  fi
}
stat_owner_group_mode() {
  if stat -c '%U:%G:%a' -- "$1" >/dev/null 2>&1; then
    stat -c '%U:%G:%a' -- "$1"
  else
    stat -f '%Su:%Sg:%Lp' -- "$1"
  fi
}

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
err() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

usage() {
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
}

# 安全读取 KEY=VALUE 文件：不 source、不执行内容，只接受本功能使用的变量前缀。
# 文件不存在时静默跳过；文件存在但不可读时明确报错，避免静默回退默认值。
load_env_file() {
  local file="$1" line key val
  [ -n "$file" ] || return 0
  if [ -e "$file" ] && [ ! -r "$file" ]; then
    err "无法读取配置文件 $file（权限不足）"
    return 1
  fi
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    key="${key//[[:space:]]/}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    case "$key" in
      BACKUP_REMOTE_*|OCI_ACCESS_KEY_ID|OCI_SECRET_ACCESS_KEY|PUSHPLUS_*|RCLONE_CONFIG_OCIBACKUP_*) ;;
      *) continue ;;
    esac
    val="${line#*=}"
    val="${val%$'\r'}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    printf -v "$key" '%s' "$val"
  done < "$file"
}

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf -- "$TMP_DIR"; fi
}
trap cleanup EXIT

# 按 OCI 对象名过滤规则转义前缀：在 * ? [ ] \ 前各加一个反斜杠。
escape_prefix() {
  local prefix="$1" out="" ch i
  for ((i = 0; i < ${#prefix}; i++)); do
    ch="${prefix:i:1}"
    case "$ch" in
      '*'|'?'|'['|']'|\\ ) out+="\\$ch" ;;
      *) out+="$ch" ;;
    esac
  done
  printf '%s' "$out"
}

# 与 deploy.sh 共用同一前缀约束：拒绝 rclone S3 后端会经 path.Join 改写的路径形态。
validate_prefix() {
  local prefix="$1" rest
  case "$prefix" in
    *$'\n'*|*$'\r'*) err "BACKUP_REMOTE_PREFIX 不能包含换行"; return 1 ;;
    /*) err "BACKUP_REMOTE_PREFIX 不能以 / 开头（rclone 会改写对象键）"; return 1 ;;
    *//*) err "BACKUP_REMOTE_PREFIX 不能包含连续斜杠（rclone 会折叠为单个斜杠）"; return 1 ;;
  esac
  rest="${prefix%/}"
  case "/$rest/" in
    */./*|*/../*) err "BACKUP_REMOTE_PREFIX 不能包含 . 或 .. 路径段（rclone 会改写对象键）"; return 1 ;;
  esac
}

normalize_prefix() {
  local prefix="$1"
  if [ -z "$prefix" ]; then
    printf ''
  elif [ "${prefix%/}" = "$prefix" ]; then
    printf '%s/' "$prefix"
  else
    printf '%s' "$prefix"
  fi
}

lifecycle_pattern() {
  local prefix
  # 只有调用方完全省略参数时才回退配置值；显式传入空串表示桶根。
  prefix="${1-$BACKUP_REMOTE_PREFIX}"
  validate_prefix "$prefix" || return 1
  prefix="$(normalize_prefix "$prefix")"
  printf '%s%s\n' "$(escape_prefix "$prefix")" "$OBJECT_NAME_PATTERN"
}

object_key() {
  local name="$1" prefix stamp
  prefix="${2-$BACKUP_REMOTE_PREFIX}"
  validate_prefix "$prefix" || return 1
  prefix="$(normalize_prefix "$prefix")"
  [[ "$name" =~ ^site-([0-9]{8}-[0-9]{6})\.db$ ]] || return 1
  stamp="${BASH_REMATCH[1]}"
  printf '%sai-sota-db-%s.sqlite.gz\n' "$prefix" "$stamp"
}

# 部署预检与失败告警共用此读取方式，只读取指定键，不执行 .env 内容。
read_env_value() {
  local file="$1" key="$2" line value=""
  local assignment="^[[:space:]]*${key}[[:space:]]*=(.*)$"
  local single_quoted="^[[:space:]]*'(([^'\\\\]|\\\\.)*)'[[:space:]]*(#.*)?$"
  local double_quoted='^[[:space:]]*"(([^"\\]|\\.)*)"[[:space:]]*(#.*)?$'
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ $assignment ]] || continue
    value="${BASH_REMATCH[1]}"
    if [[ "$value" =~ $single_quoted ]]; then
      value="${BASH_REMATCH[1]//\\\'/\'}"
    elif [[ "$value" =~ $double_quoted ]]; then
      value="${BASH_REMATCH[1]//\\\"/\"}"
    else
      # 未加引号时只有空白后的 # 才开始注释。
      value="${value%%[[:space:]]#*}"
      value="${value#"${value%%[![:space:]]*}"}"
      value="${value%"${value##*[![:space:]]}"}"
    fi
  done < "$file"
  printf '%s' "$value"
}

# 构造 JSON 字符串值：转义反斜杠、双引号与控制字符，避免令牌/阶段文本破坏请求体。
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# 告警只包含固定阶段和脱敏后的说明；令牌经标准输入发送，不进入命令行或日志。
# PushPlus 业务拒绝也会随 HTTP 200 返回，必须同时检查 HTTP 状态与响应 JSON 的 code。
send_alert() {
  local stage="$1" token channel title content payload response status body last
  token="${PUSHPLUS_TOKEN:-}"
  if [ -z "$token" ]; then token="$(read_env_value "$BACKUP_REMOTE_SITE_ENV" PUSHPLUS_TOKEN)"; fi
  if [ -z "$token" ]; then
    log "未配置 PUSHPLUS_TOKEN，跳过告警"
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1; then
    log "缺少 curl，跳过告警"
    return 0
  fi
  channel="${PUSHPLUS_CHANNEL:-$(read_env_value "$BACKUP_REMOTE_SITE_ENV" PUSHPLUS_CHANNEL)}"
  case "$channel" in cmcc|wechat) ;; *) channel=cmcc ;; esac
  title="AI-SOTA 数据库异地上传失败"
  content="阶段：${stage}。请登录目标主机执行 journalctl -u ai-sota-backup-remote.service 查看脱敏日志。"
  payload="$(printf '{"token":"%s","title":"%s","content":"%s","template":"txt","channel":"%s"}' \
    "$(json_escape "$token")" "$(json_escape "$title")" \
    "$(json_escape "$content")" "$(json_escape "$channel")")"
  if response="$(printf '%s' "$payload" \
      | curl -sS --max-time 15 -w '\n%{http_code}' \
        -H 'Content-Type: application/json' --data-binary @- \
        https://www.pushplus.plus/send 2>/dev/null)"; then
    # 兼容未实现 -w 的替身：只有末行确为 3 位状态码时才拆分，否则按 curl 成功即 HTTP 200 处理。
    status=""
    body="$response"
    if [[ "$response" == *$'\n'* ]]; then
      last="${response##*$'\n'}"
      if [[ "$last" =~ ^[0-9]{3}$ ]]; then
        status="$last"
        body="${response%$'\n'*}"
      fi
    fi
    [ -n "$status" ] || status=200
    if [ "$status" = "200" ] \
      && printf '%s' "$body" | grep -Eq '"code"[[:space:]]*:[[:space:]]*200[[:space:]]*(,|})'; then
      log "PushPlus 告警已受理"
    else
      log "PushPlus 告警发送失败"
    fi
  else
    log "PushPlus 告警发送失败"
  fi
}

fail() {
  local stage="$1"
  err "失败：${stage}"
  send_alert "$stage"
  exit 1
}

validate_config() {
  local missing=()
  [ -n "$BACKUP_REMOTE_BACKUP_DIR" ] || missing+=("BACKUP_REMOTE_BACKUP_DIR")
  [ -n "$BACKUP_REMOTE_ENDPOINT" ] || missing+=("BACKUP_REMOTE_ENDPOINT")
  [ -n "$BACKUP_REMOTE_REGION" ] || missing+=("BACKUP_REMOTE_REGION")
  [ -n "$BACKUP_REMOTE_BUCKET" ] || missing+=("BACKUP_REMOTE_BUCKET")
  if [ "${#missing[@]}" -gt 0 ]; then
    err "异地上传配置不完整：${missing[*]}"
    return 1
  fi
  case "$BACKUP_REMOTE_ENDPOINT" in
    https://?*) ;;
    *) err "BACKUP_REMOTE_ENDPOINT 必须是 HTTPS 地址"; return 1 ;;
  esac
  case "$BACKUP_REMOTE_ENDPOINT" in
    *[[:space:]\'\"]*|*\\*) err "BACKUP_REMOTE_ENDPOINT 含非法字符"; return 1 ;;
  esac
  case "$BACKUP_REMOTE_REGION" in
    *[[:space:]/]*) err "BACKUP_REMOTE_REGION 含非法字符"; return 1 ;;
  esac
  case "$BACKUP_REMOTE_BUCKET" in
    *[[:space:]/]*) err "BACKUP_REMOTE_BUCKET 含非法字符"; return 1 ;;
  esac
  validate_prefix "$BACKUP_REMOTE_PREFIX" || return 1
}

validate_credentials() {
  [ -n "$OCI_ACCESS_KEY_ID" ] && [ -n "$OCI_SECRET_ACCESS_KEY" ] \
    || { err "缺少 OCI_ACCESS_KEY_ID 或 OCI_SECRET_ACCESS_KEY（应仅配置在 $BACKUP_REMOTE_CREDENTIALS）"; return 1; }
}

# 部署通过标准输入执行同一脚本，只返回检查结果，不输出令牌或访问网络。
check_prereqs() {
  local pushplus="$1" site_env="$2"
  local OCI_ACCESS_KEY_ID="" OCI_SECRET_ACCESS_KEY=""
  local RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID="" RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY=""
  load_oci_credentials || return 1
  validate_credentials >/dev/null 2>&1 || return 1
  if [ "$pushplus" = inherit ] && [ -e "$site_env" ]; then
    [ -r "$site_env" ] || return 3
    if [ -n "$(read_env_value "$site_env" PUSHPLUS_TOKEN)" ]; then pushplus=on; fi
  fi
  if [ "$pushplus" = on ]; then command -v curl >/dev/null 2>&1 || return 2; fi
}

load_oci_credentials() {
  load_env_file "$BACKUP_REMOTE_CREDENTIALS" || return 1
  # 兼容直接使用 rclone 环境变量命名的凭据文件。
  [ -n "$OCI_ACCESS_KEY_ID" ] || OCI_ACCESS_KEY_ID="${RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID:-}"
  [ -n "$OCI_SECRET_ACCESS_KEY" ] || OCI_SECRET_ACCESS_KEY="${RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY:-}"
}

check_credentials_permissions() {
  local file="$BACKUP_REMOTE_CREDENTIALS" mode
  [ -n "$file" ] || { err "未配置凭据文件路径"; return 1; }
  [ -e "$file" ] && [ -f "$file" ] && [ ! -L "$file" ] \
    || { err "凭据文件 $file 必须是普通文件（不得为符号链接）"; return 1; }
  # 以 root 运行时凭据文件必须是 root:root 0600；非 root 的本地测试只要求可读。
  if [ "$(id -u)" = "0" ]; then
    mode="$(stat_owner_group_mode "$file" 2>/dev/null || true)"
    [ "$mode" = "root:root:600" ] \
      || { err "凭据文件 $file 必须为 root:root 0600"; return 1; }
  elif [ ! -r "$file" ]; then
    err "无法读取凭据文件 $file"
    return 1
  fi
}

pick_latest_backup() {
  local dir="$1" f name best=""
  for f in "$dir"/site-*.db; do
    [ -e "$f" ] || continue
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    name="${f##*/}"
    [[ "$name" =~ ^site-[0-9]{8}-[0-9]{6}\.db$ ]] || continue
    if [ -z "$best" ] || [[ "$name" > "${best##*/}" ]]; then best="$f"; fi
  done
  [ -n "$best" ] || return 1
  printf '%s\n' "$best"
}

validate_snapshot() {
  local file="$1"
  python3 - "$file" <<'PY'
import sqlite3
import sys

path = sys.argv[1]
try:
    connection = sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)
    try:
        row = connection.execute("PRAGMA integrity_check").fetchone()
        if not row or row[0] != "ok":
            sys.exit(2)
        meta = connection.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
        if not meta or not str(meta[0]).strip():
            sys.exit(3)
    finally:
        connection.close()
except sqlite3.Error:
    sys.exit(4)
except Exception:
    sys.exit(5)
PY
}

run_upload() {
  # 先阻止父进程环境中的凭据被任何子进程继承，再从受控文件读取。
  export -n OCI_ACCESS_KEY_ID OCI_SECRET_ACCESS_KEY \
    RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY 2>/dev/null || true
  load_env_file "$BACKUP_REMOTE_CONFIG" || fail "无法读取异地上传配置"

  if [ "$BACKUP_REMOTE_ENABLED" != "true" ]; then
    log "异地上传未启用，跳过"
    return 0
  fi

  # 先确认凭据文件本身合规，再读取内容；避免把权限已放宽的文件内容提前载入进程环境。
  check_credentials_permissions || fail "凭据文件校验失败"
  load_oci_credentials || fail "无法读取 OCI 凭据"
  [ -n "$BACKUP_REMOTE_ENDPOINT" ] || BACKUP_REMOTE_ENDPOINT="${RCLONE_CONFIG_OCIBACKUP_ENDPOINT:-}"
  [ -n "$BACKUP_REMOTE_REGION" ] || BACKUP_REMOTE_REGION="${RCLONE_CONFIG_OCIBACKUP_REGION:-}"

  validate_config || fail "异地上传配置无效"
  validate_credentials || fail "缺少 OCI 凭据"

  command -v rclone >/dev/null 2>&1 || fail "缺少 rclone，无法上传"
  command -v python3 >/dev/null 2>&1 || fail "缺少 python3，无法校验 SQLite 快照"
  command -v gzip >/dev/null 2>&1 || fail "缺少 gzip，无法压缩快照"
  [ -d "$BACKUP_REMOTE_BACKUP_DIR" ] || fail "没有可用的本地快照（备份目录不存在）"

  local snapshot name settle before after
  snapshot="$(pick_latest_backup "$BACKUP_REMOTE_BACKUP_DIR")" \
    || fail "没有可用的本地快照"
  name="${snapshot##*/}"

  settle="$BACKUP_REMOTE_SETTLE_SECONDS"
  [[ "$settle" =~ ^[0-9]+$ ]] || settle=2
  before="$(stat_size_mtime "$snapshot")" || fail "无法读取最新快照"
  if [ "$settle" -gt 0 ]; then sleep "$settle"; fi
  after="$(stat_size_mtime "$snapshot")" || fail "无法读取最新快照"
  [ "$before" = "$after" ] || fail "最新快照仍在写入"

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ai-sota-backup-remote.XXXXXX")" \
    || fail "无法创建临时目录"
  chmod 700 "$TMP_DIR"

  # 只读取 df -Pk 输出的整数块数，避免 mawk 把大数值打印成科学计数法后无法比较。
  local bytes df_line avail_kb
  local -a df_fields
  bytes="$(stat_size "$snapshot")" || fail "无法读取最新快照大小"
  df_line="$(df -Pk "$TMP_DIR" 2>/dev/null | sed -n '2p')" \
    || fail "无法读取临时磁盘余量"
  [ -n "$df_line" ] || fail "无法读取临时磁盘余量"
  read -r -a df_fields <<< "$df_line"
  [ "${#df_fields[@]}" -ge 4 ] || fail "无法读取临时磁盘余量"
  avail_kb="${df_fields[3]}"
  [[ "$avail_kb" =~ ^[0-9]+$ ]] || fail "临时磁盘余量格式无效"
  if [ "$avail_kb" -lt "$(( (bytes + 1023) / 1024 * 3 ))" ]; then
    fail "临时磁盘余量不足"
  fi

  local copy="$TMP_DIR/$name" object object_path gz
  object="$(object_key "$name")" || fail "快照文件名不符合命名规则"
  cp -- "$snapshot" "$copy" || fail "复制快照失败"
  chmod 600 "$copy"
  after="$(stat_size_mtime "$snapshot")" || fail "无法读取最新快照"
  [ "$before" = "$after" ] || fail "复制期间快照仍在写入"

  validate_snapshot "$copy" 2>/dev/null || fail "快照 SQLite 完整性或站点 schema 校验失败"

  gz="$TMP_DIR/$(basename "$object")"
  gzip -n -c -- "$copy" > "$gz" || fail "压缩快照失败"
  chmod 600 "$gz"
  # 对齐快照 mtime，配合 --no-update-modtime 避免重复上传时回写远端对象元数据。
  touch -r "$snapshot" "$gz" || fail "无法设置压缩文件时间戳"

  object_path="ocibackup:${BACKUP_REMOTE_BUCKET}/${object}"
  local rclone_err="$TMP_DIR/rclone.err" status=0
  (
    export RCLONE_CONFIG=/dev/null
    export RCLONE_CACHE_DIR="$TMP_DIR/rclone-cache"
    export RCLONE_RETRIES=2
    export RCLONE_S3_NO_CHECK_BUCKET=true
    export RCLONE_CONFIG_OCIBACKUP_TYPE=s3
    export RCLONE_CONFIG_OCIBACKUP_PROVIDER=Other
    export RCLONE_CONFIG_OCIBACKUP_ACCESS_KEY_ID="$OCI_ACCESS_KEY_ID"
    export RCLONE_CONFIG_OCIBACKUP_SECRET_ACCESS_KEY="$OCI_SECRET_ACCESS_KEY"
    export RCLONE_CONFIG_OCIBACKUP_ENDPOINT="$BACKUP_REMOTE_ENDPOINT"
    export RCLONE_CONFIG_OCIBACKUP_REGION="$BACKUP_REMOTE_REGION"
    export RCLONE_CONFIG_OCIBACKUP_FORCE_PATH_STYLE=true
    export RCLONE_CONFIG_OCIBACKUP_LEAVE_PARTS_ON_ERROR=true
    rclone copyto "$gz" "$object_path" --no-update-modtime
  ) 2>"$rclone_err" || status=$?
  if [ "$status" -ne 0 ]; then
    fail "上传失败（rclone 退出码 ${status}）"
  fi

  log "已上传 ${object}"
}

main() {
  local command="${1:-run}"
  case "$command" in
    run|'') run_upload ;;
    check-prereqs) check_prereqs "$2" "$3" ;;
    lifecycle-pattern|--lifecycle-pattern|lifecycle-filter|--lifecycle-filter|--print-lifecycle-pattern)
      load_env_file "$BACKUP_REMOTE_CONFIG" || exit 1
      lifecycle_pattern "${2-$BACKUP_REMOTE_PREFIX}" ;;
    object-key|--object-key|--object-name)
      load_env_file "$BACKUP_REMOTE_CONFIG" || exit 1
      [ $# -ge 2 ] || { usage >&2; exit 2; }
      object_key "$2" "${3-$BACKUP_REMOTE_PREFIX}" ;;
    -h|--help|help) usage ;;
    *) usage >&2; exit 2 ;;
  esac
}

if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  main "$@"
fi

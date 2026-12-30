# GitHub 人工发布护栏。由 deploy.sh 加载，日常运维命令不改变维护状态。
release_stage() {
  step "$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf 'stage=%s\n' "$1" >> "$GITHUB_OUTPUT"; fi
}

release_db() {
  rsh "$DOCKER exec -i ai-report-site node --input-type=module - '$1' '$RELEASE_OWNER' '$RELEASE_SHA' '${release_generation:-0}' '${2:-0}' '${3:-}' '${4:-}'" \
    < "$ROOT/scripts/ci/deployment-release.mjs"
}

running_image_revision() {
  local active_image
  active_image=$(rsh "$DOCKER inspect --type container --format '{{.Image}}' ai-report-site") || return 1
  [[ "$active_image" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  rsh "$DOCKER image inspect --format '{{index .Config.Labels \"org.opencontainers.image.revision\"}}' '$active_image'"
}

# ---------- 发布验收：有界只读重试与时间预算 ----------
# 以下默认值仅可由进程环境或测试注入口调整，不写入 deploy.env。
RELEASE_READONLY_MAX_ATTEMPTS="${RELEASE_READONLY_MAX_ATTEMPTS:-4}"
RELEASE_READONLY_RETRY_DELAYS="${RELEASE_READONLY_RETRY_DELAYS-2 4 6}"
RELEASE_ACCEPT_BUDGET_SEC="${RELEASE_ACCEPT_BUDGET_SEC:-70}"
RELEASE_ACCEPT_TERM_GRACE_MS="${RELEASE_ACCEPT_TERM_GRACE_MS:-2000}"

release_now_ms() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    local value="${EPOCHREALTIME/,/.}"
    local seconds="${value%.*}"
    local fraction="${value#*.}"
    fraction="${fraction}000"
    printf '%s\n' "$((10#$seconds * 1000 + 10#${fraction:0:3}))"
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

release_remaining_ms() {
  if [ -z "${RELEASE_ACCEPT_DEADLINE_MS:-}" ]; then
    printf '999999999\n'
    return 0
  fi
  local now
  now=$(release_now_ms)
  printf '%s\n' "$((RELEASE_ACCEPT_DEADLINE_MS - now))"
}

release_descendant_pids() {
  ps -eo pid=,ppid= 2>/dev/null | awk -v root="$1" '
    {
      if ($1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/) parent[$1] = $2
    }
    END {
      list[root] = 1
      changed = 1
      while (changed) {
        changed = 0
        for (p in parent) {
          if (!(p in list) && (parent[p] in list)) {
            list[p] = 1
            changed = 1
          }
        }
      }
      for (p in list) if (p != root) print p
    }'
}

release_delay_ms() {
  awk -v d="$1" 'BEGIN { if (d < 0) d = 0; printf "%d", d * 1000 }'
}

release_stderr_summary() {
  local file="$1"
  [ -s "$file" ] || return 0
  LC_ALL=C tr '\n\r' '  ' < "$file" \
    | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' \
    | LC_ALL=C sed 's/  */ /g; s/^ //; s/ $//' \
    | LC_ALL=C cut -c1-240
}

# 仅退出码 255 且 stderr 命中瞬时白名单、未命中原永久黑名单时返回 transient。
release_ssh_failure_kind() {
  local rc="$1" err="$2"
  if [ "$rc" -ne 255 ]; then
    printf 'not-ssh\n'
    return 0
  fi
  if grep -Eiq 'Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Authentication failed|Too many authentication failures|Unable to negotiate|Bad configuration option' "$err" 2>/dev/null; then
    printf 'permanent\n'
    return 0
  fi
  if grep -Eiq 'kex_exchange_identification|Connection reset by|Connection closed by|Connection timed out|Broken pipe' "$err" 2>/dev/null; then
    printf 'transient\n'
    return 0
  fi
  printf 'unknown\n'
}

# 向调用所在进程组发送 SIGTERM，短暂宽限后 SIGKILL 兜底，避免孤儿 ssh/子进程滞留。
release_kill_process_group() {
  local pid="$1" descendants="${2:-}" grace_ms grace_deadline child
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for child in $descendants; do kill -TERM "$child" 2>/dev/null || true; done
  grace_ms="${RELEASE_ACCEPT_TERM_GRACE_MS:-2000}"
  grace_deadline=$(( $(release_now_ms) + grace_ms ))
  while { kill -0 "$pid" 2>/dev/null || kill -0 -- "-$pid" 2>/dev/null; } \
      && [ "$(release_now_ms)" -lt "$grace_deadline" ]; do
    sleep 0.05
  done
  kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  for child in $descendants; do kill -KILL "$child" 2>/dev/null || true; done
}

# 受整体截止时间保护地运行一个完整调用，stdout/stderr 分别写入给定文件。
# 统一以入口记录的绝对截止时间为准；跨越截止时间（含恰在两次轮询之间成功退出）返回 124。
# 不注册 trap EXIT；临时文件由调用方显式清理。
release_run_with_deadline() {
  local timeout_ms="$1" out="$2" err="$3"
  shift 3
  : > "$out" 2>/dev/null || true
  : > "$err" 2>/dev/null || true
  local rc=0 start_ms now_ms target="" timeout_target
  if [ -z "$timeout_ms" ] && [ -z "${RELEASE_ACCEPT_DEADLINE_MS:-}" ]; then
    "$@" >"$out" 2>"$err" || rc=$?
    return "$rc"
  fi
  start_ms=$(release_now_ms)
  if [ -n "${RELEASE_ACCEPT_DEADLINE_MS:-}" ]; then
    target="$RELEASE_ACCEPT_DEADLINE_MS"
    if [ -n "$timeout_ms" ]; then
      if ! [[ "$timeout_ms" =~ ^[0-9]+$ ]] || [ "$timeout_ms" -le 0 ]; then
        return 124
      fi
      timeout_target=$((start_ms + timeout_ms))
      if [ "$timeout_target" -lt "$target" ]; then target="$timeout_target"; fi
    fi
  else
    if ! [[ "$timeout_ms" =~ ^[0-9]+$ ]] || [ "$timeout_ms" -le 0 ]; then
      return 124
    fi
    target=$((start_ms + timeout_ms))
  fi
  if [ "$start_ms" -ge "$target" ]; then
    return 124
  fi
  local pid grace_ms had_monitor=0 descendants
  case $- in *m*) had_monitor=1 ;; esac
  set -m
  ( set +m; "$@" ) >"$out" 2>"$err" </dev/null &
  pid=$!
  if [ "$had_monitor" = 0 ]; then set +m; else set -m; fi
  while kill -0 "$pid" 2>/dev/null; do
    now_ms=$(release_now_ms)
    if [ "$now_ms" -ge "$target" ]; then
      descendants=$(release_descendant_pids "$pid") || descendants=""
      release_kill_process_group "$pid" "$descendants"
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 0.05
  done
  wait "$pid" || rc=$?
  # 子调用可能在两次轮询之间越过截止时间后成功退出，接纳结果前必须再次核对绝对截止时间。
  if [ "$(release_now_ms)" -ge "$target" ]; then
    descendants=$(release_descendant_pids "$pid") || descendants=""
    release_kill_process_group "$pid" "$descendants"
    return 124
  fi
  return "$rc"
}

# 重试单位是完整只读调用（如 rsh ... 或 release_db <只读 action>）。
# 每次尝试重新执行该调用，release_db 的输入重定向随调用重新打开；不缓存或重放 stdin。
# 不在重试间隔中额外插入 release_db check。
release_readonly_retry() {
  local label="$1"
  shift
  local max_attempts="${RELEASE_READONLY_MAX_ATTEMPTS:-4}"
  local -a retry_delays=()
  IFS=' ' read -r -a retry_delays <<< "${RELEASE_READONLY_RETRY_DELAYS-2 4 6}" || true
  local out err attempt=1 rc=0 kind summary delay delay_ms remaining reserve_ms timeout_ms
  out=$(mktemp) || { printf '  ! %s：无法创建临时文件\n' "$label" >&2; return 1; }
  err=$(mktemp) || { rm -f "$out"; printf '  ! %s：无法创建临时文件\n' "$label" >&2; return 1; }
  while :; do
    timeout_ms=""
    if [ -n "${RELEASE_ACCEPT_DEADLINE_MS:-}" ]; then
      remaining=$(release_remaining_ms)
      if [ "$remaining" -le 0 ]; then
        rm -f "$out" "$err"
        return 124
      fi
      timeout_ms="$remaining"
    fi
    rc=0
    release_run_with_deadline "$timeout_ms" "$out" "$err" "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then
      if [ -n "${RELEASE_ACCEPT_DEADLINE_MS:-}" ] && [ "$(release_remaining_ms)" -le 0 ]; then
        rm -f "$out" "$err"
        return 124
      fi
      cat "$out"
      if [ -s "$err" ]; then cat "$err" >&2; fi
      rm -f "$out" "$err"
      return 0
    fi
    if [ "$rc" -eq 124 ]; then
      rm -f "$out" "$err"
      return 124
    fi
    if [ -n "${RELEASE_ACCEPT_DEADLINE_MS:-}" ] && [ "$(release_remaining_ms)" -le 0 ]; then
      rm -f "$out" "$err"
      return 124
    fi
    kind=$(release_ssh_failure_kind "$rc" "$err")
    if [ "$kind" != "transient" ]; then
      cat "$out"
      cat "$err" >&2
      rm -f "$out" "$err"
      return "$rc"
    fi
    summary=$(release_stderr_summary "$err")
    if [ "$attempt" -ge "$max_attempts" ]; then
      printf '  ! %s：SSH 传输瞬时失败（退出码 255），已尝试 %s 次仍失败：%s\n' "$label" "$attempt" "$summary" >&2
      cat "$out"
      cat "$err" >&2
      rm -f "$out" "$err"
      return 255
    fi
    delay="${retry_delays[$((attempt - 1))]:-0}"
    if [ -n "${RELEASE_ACCEPT_DEADLINE_MS:-}" ]; then
      remaining=$(release_remaining_ms)
      delay_ms=$(release_delay_ms "$delay")
      reserve_ms="${RELEASE_ACCEPT_CONNECT_RESERVE_MS:-$(( ${RELEASE_ACCEPT_CONNECT_RESERVE_SEC:-10} * 1000 ))}"
      if [ "$remaining" -le 0 ] || [ "$remaining" -lt $((delay_ms + reserve_ms)) ]; then
        printf '  ! %s：SSH 瞬时传输失败且 verify-release 时间预算不足，停止重试（剩余 %sms，需至少 %sms）：%s\n' \
          "$label" "$remaining" "$((delay_ms + reserve_ms))" "$summary" >&2
        cat "$out"
        cat "$err" >&2
        rm -f "$out" "$err"
        return 123
      fi
    fi
    printf '  ! %s：SSH 传输瞬时失败（第 %s/%s 次，退出码 255），%s 秒后重试：%s\n' \
      "$label" "$attempt" "$max_attempts" "$delay" "$summary" >&2
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

release_accept_require_budget() {
  local step_name="$1" remaining
  remaining=$(release_remaining_ms)
  if [ "$remaining" -le 0 ]; then
    die "verify-release 整体时间预算耗尽：${step_name}尚未开始"
  fi
}

release_detect_remote_for_accept() {
  local state_file="$1"
  detect_remote
  printf '%s\n%s\n' "${SUDO:-}" "${DOCKER:-}" > "$state_file"
}

verify_running_image() {
  local out rc=0 line_count=0 image="" revision="" health=""
  if [ -z "${DOCKER:-}" ]; then
    printf '  ! 无法确认远端 Docker 调用方式，镜像与容器健康核验失败\n' >&2
    return 1
  fi
  # 单次只读远端命令（纯 POSIX sh，沿用 detect_remote 探测出的 $DOCKER），
  # 让 SSH 传输失败以退出码 255 原样暴露；三项校验在本地完成。
  out=$(release_readonly_retry "镜像与容器健康核验" rsh "img=\$($DOCKER inspect --type container --format '{{.Image}}' ai-report-site) || exit 1
case \"\$img\" in sha256:*) ;; *) exit 1 ;; esac
rev=\$($DOCKER image inspect --format '{{index .Config.Labels \"org.opencontainers.image.revision\"}}' \"\$img\") || exit 1
health=\$($DOCKER inspect --type container --format '{{.State.Health.Status}}' ai-report-site) || exit 1
printf '%s\n%s\n%s\n' \"\$img\" \"\$rev\" \"\$health\"") || rc=$?
  case "$rc" in
    0) ;;
    123|124|255) return "$rc" ;;
    *)
      printf '  ! 镜像或容器状态核验失败（远端只读命令退出码 %s）\n' "$rc" >&2
      return 1
      ;;
  esac
  while IFS= read -r line || [ -n "$line" ]; do
    line_count=$((line_count + 1))
    case "$line_count" in
      1) image="$line" ;;
      2) revision="$line" ;;
      3) health="$line" ;;
      *) line_count=4; break ;;
    esac
  done <<< "$out"
  if [ "$line_count" -ne 3 ]; then
    printf '  ! 镜像与容器健康核验输出行数异常（期望 3 行，实际 %s 行）\n' "$line_count" >&2
    return 1
  fi
  if ! [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    printf '  ! 运行容器镜像 ID 格式无效：%s\n' "$image" >&2
    return 1
  fi
  if [ "$revision" != "$RELEASE_SHA" ]; then
    printf '  ! 运行镜像提交与本次发布不一致（实际 %s，期望 %s）\n' "${revision:-（空）}" "$RELEASE_SHA" >&2
    return 1
  fi
  if [ "$health" != "healthy" ]; then
    printf '  ! 运行容器健康状态不符合发布要求：%s\n' "${health:-（空）}" >&2
    return 1
  fi
  return 0
}

release_http_health() {
  local timeout_ms="${1:-10000}"
  node --input-type=module -e '
    const target = `${process.argv[1].replace(/\/+$/, "")}/healthz`;
    const timeout = Number(process.argv[2]);
    const response = await fetch(target, {
      signal: AbortSignal.timeout(Number.isFinite(timeout) && timeout > 0 ? Math.max(1, Math.floor(timeout)) : 10_000),
      cache: "no-store",
      headers: { "Cache-Control": "no-cache", "user-agent": "ai-sota-release-guard" },
    });
    if (response.status !== 200) process.exit(1);
    const body = await response.json();
    if (body?.ok !== true) process.exit(1);
  ' "$RELEASE_URL" "$timeout_ms" >/dev/null 2>&1
}

backup_release_components() {
  local archive="$DEPLOY_DIR/release-backups/$RELEASE_OWNER.tar.gz"
  # 仅归档本次会覆盖的站点配置和已部署组件，排除讨论归档、模型订阅与运行目录。
  rsh "$SUDO bash -se -- '$DEPLOY_DIR' '$DISCUSS_DIR' '$archive'" <<'REMOTE'
set -euo pipefail
umask 077
cd /
base=$1
project=$2
archive=$3
mkdir -p -m 700 "$base/release-backups"
chmod 700 "$base/release-backups"
files=("${base#/}/.env" "${base#/}/Caddyfile" "${base#/}/docker-compose.yml")
for path in "$base/data/site.local.json" "$base/claude-routes.default.json" "$base/releases" \
    /etc/ai-sota-routes.json /etc/ai-sota-discuss.env /etc/systemd/system/ai-sota-discuss.service \
    /etc/sudoers.d/ai-sota-discuss /opt/ai-sota-discuss; do
  if [ -e "$path" ]; then files+=("${path#/}"); fi
done
if [ -n "$project" ]; then
  for path in "$project/.claude" "$project/scripts" "$project/CLAUDE.md"; do
    if [ -e "$path" ]; then files+=("${path#/}"); fi
  done
fi
[ ! -e "$archive" ]
tar -czf "$archive.tmp" -- "${files[@]}"
tar -tzf "$archive.tmp" >/dev/null
mv "$archive.tmp" "$archive"
REMOTE
}

begin_owned_release() {
  release_stage maintenance "原子检查在途议题并建立本次维护"
  release_generation=$(release_db acquire "${1:-}") || die "无法建立发布维护，现有状态未由本运行接管"
  [[ "$release_generation" =~ ^[1-9][0-9]*$ ]] || die "未获得本次维护代次，请核对归属 $RELEASE_OWNER"
  ok "维护归属：$RELEASE_OWNER，代次：$release_generation"
  release_stage backup "备份并核验数据库与部署组件"
  pre_backup=$(release_db backup) || die "数据库备份或完整性核验失败，保持维护"
  [ "$pre_backup" = "release-$RELEASE_OWNER.db" ] || die "数据库备份路径无法确认，保持维护"
  backup_release_components || die "组件备份或完整性核验失败，保持维护"
  ok "数据库备份 $DEPLOY_DIR/data/backups/$pre_backup，组件备份 $DEPLOY_DIR/release-backups/$RELEASE_OWNER.tar.gz"
  release_db check >/dev/null || die "备份后维护归属已变化，停止切换"
}

verify_owned_release_health() {
  release_stage health "核验实际部署提交及站点健康"
  local image_rc=0
  verify_running_image || image_rc=$?
  case "$image_rc" in
    0) ;;
    255) die "首次镜像与容器健康核验 SSH 传输失败，保持维护" ;;
    *) die "实际镜像提交或容器健康不符合本次发布，保持维护" ;;
  esac
  local i
  for i in 1 2 3 4 5; do
    if release_http_health; then break; fi
    [ "$i" != 5 ] || die "独立站点健康检查失败，保持维护"
    sleep 3
  done
  if [ "${DISCUSS_ENABLED:-false}" = true ]; then
    release_stage worker "核对执行器服务、全新心跳、执行器版本和锁定提交"
    local version
    version=$(sed -n 's/^VERSION = "\([0-9.]*\)"$/\1/p' "$ROOT/discuss/worker.py")
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "无法确定执行器版本，保持维护"
    local check_rc systemd_rc worker_rc worker_err worker_err_summary last_worker_summary=""
    for i in $(seq 1 18); do
      check_rc=0
      release_readonly_retry "执行器验收期间维护归属检查" release_db check >/dev/null || check_rc=$?
      if [ "$check_rc" -eq 255 ]; then
        die "执行器验收期间维护归属检查 SSH 传输失败，保持维护"
      elif [ "$check_rc" -ne 0 ]; then
        die "执行器验收期间维护归属已变化"
      fi
      systemd_rc=0
      release_readonly_retry "执行器服务状态检查" rsh 'systemctl is-active --quiet ai-sota-discuss.service' || systemd_rc=$?
      if [ "$systemd_rc" -eq 255 ]; then
        die "执行器服务状态检查 SSH 传输失败，保持维护"
      fi
      if [ "$systemd_rc" -eq 0 ]; then
        worker_err=$(mktemp) || die "无法创建执行器心跳检查临时文件，保持维护"
        worker_rc=0
        release_readonly_retry "执行器心跳验收" release_db worker "$release_worker_after" "$version" "$DISCUSS_PINNED" >/dev/null 2>"$worker_err" || worker_rc=$?
        if [ "$worker_rc" -eq 255 ]; then
          cat "$worker_err" >&2
          rm -f "$worker_err"
          die "执行器心跳验收 SSH 传输失败，保持维护"
        elif [ "$worker_rc" -ne 0 ]; then
          if [ "$worker_rc" -ne 1 ]; then
            worker_err_summary=$(release_stderr_summary "$worker_err")
            cat "$worker_err" >&2
            rm -f "$worker_err"
            die "执行器心跳验收远端执行异常（退出码 $worker_rc），保持维护${worker_err_summary:+（原因：$worker_err_summary）}"
          fi
          if grep -Eq '维护归属或代次已变化|现有维护状态无法确认|仍有正在讨论的议题' "$worker_err"; then
            cat "$worker_err" >&2
            rm -f "$worker_err"
            die "执行器验收期间维护控制状态异常，保持维护"
          fi
          last_worker_summary=$(release_stderr_summary "$worker_err")
          rm -f "$worker_err"
        else
          cat "$worker_err" >&2
          rm -f "$worker_err"
          break
        fi
      fi
      [ "$i" != 18 ] || die "执行器心跳未通过验收，保持维护${last_worker_summary:+（末次原因：$last_worker_summary）}"
      sleep 5
    done
  fi
  release_stage health "最终核验实际部署提交及站点健康"
  image_rc=0
  verify_running_image || image_rc=$?
  case "$image_rc" in
    0) ;;
    123|124) die "最终镜像与容器健康核验因 verify-release 时间预算耗尽而中止，保持维护" ;;
    255) die "最终镜像与容器健康核验 SSH 传输失败，保持维护" ;;
    *) die "最终镜像提交或容器健康不符合本次发布，保持维护" ;;
  esac
  release_http_health || die "最终独立站点健康检查失败，保持维护"
}

finish_owned_release() {
  release_stage release "按归属及代次解除本次维护"
  [ "$(release_db release)" = "$RELEASE_SHA" ] || die "未能确认本次维护已解除，保持其他维护及关联 Issue"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    local baseline
    baseline=$(release_db accepted-baseline) || warn "无法核对上次验收提交，跳过自动识别 Issue"
    [[ "$baseline" =~ ^[0-9a-f]{40}$ ]] || baseline=""
    printf 'accepted_sha=%s\nprevious_accepted_sha=%s\n' "$RELEASE_SHA" "$baseline" >> "$GITHUB_OUTPUT"
  fi
}

verify_accepted_release() {
  local budget_ms="${RELEASE_ACCEPT_BUDGET_MS:-}"
  if [ -z "$budget_ms" ]; then
    budget_ms=$(( ${RELEASE_ACCEPT_BUDGET_SEC:-70} * 1000 ))
  fi
  RELEASE_ACCEPT_DEADLINE_MS=$(( $(release_now_ms) + budget_ms ))
  local state_file out_file err_file rc=0 remaining timeout_ms
  state_file=$(mktemp) || die "无法创建远端环境探测临时文件"
  out_file=$(mktemp) || { rm -f "$state_file"; die "无法创建远端环境探测临时文件"; }
  err_file=$(mktemp) || { rm -f "$state_file" "$out_file"; die "无法创建远端环境探测临时文件"; }
  remaining=$(release_remaining_ms)
  if [ "$remaining" -le 0 ]; then
    rm -f "$state_file" "$out_file" "$err_file"
    die "verify-release 整体时间预算耗尽：尚未探测远端环境"
  fi
  release_run_with_deadline "$remaining" "$out_file" "$err_file" release_detect_remote_for_accept "$state_file" || rc=$?
  if [ "$rc" -eq 124 ]; then
    rm -f "$state_file" "$out_file" "$err_file"
    die "verify-release 整体时间预算耗尽：远端环境探测（detect_remote）执行中超出截止时间并已终止"
  fi
  if [ "$rc" -ne 0 ]; then
    cat "$out_file"
    cat "$err_file" >&2
    rm -f "$state_file" "$out_file" "$err_file"
    exit "$rc"
  fi
  local saved_sudo="" saved_docker=""
  if ! { IFS= read -r saved_sudo && IFS= read -r saved_docker; } < "$state_file"; then
    rm -f "$state_file" "$out_file" "$err_file"
    die "远端环境探测结果无法解析"
  fi
  rm -f "$state_file" "$out_file" "$err_file"
  SUDO="$saved_sudo"
  DOCKER="$saved_docker"
  if [ -z "${DOCKER:-}" ]; then
    die "当前部署镜像提交、站点健康或本次验收记录无法确认（远端 Docker 不可用）"
  fi

  release_accept_require_budget "镜像与容器健康核验"
  local image_rc=0
  verify_running_image || image_rc=$?
  case "$image_rc" in
    0) ;;
    123) die "verify-release 整体时间预算不足：镜像与容器健康核验的 SSH 瞬时传输失败重试已停止" ;;
    124) die "verify-release 整体时间预算耗尽：镜像与容器健康核验执行中超出截止时间并已终止" ;;
    255) die "站点验收 SSH 传输失败：镜像与容器健康核验无法完成" ;;
    *) die "当前部署镜像提交或容器健康状态不符合验收要求" ;;
  esac

  release_accept_require_budget "独立站点健康检查"
  remaining=$(release_remaining_ms)
  timeout_ms=$(( remaining < 10000 ? remaining : 10000 ))
  local http_rc=0
  release_run_with_deadline "$remaining" /dev/null /dev/null release_http_health "$timeout_ms" || http_rc=$?
  if [ "$http_rc" -eq 124 ]; then
    die "verify-release 整体时间预算耗尽：独立站点健康检查（/healthz）执行中超出截止时间并已终止"
  fi
  if [ "$http_rc" -ne 0 ]; then
    remaining=$(release_remaining_ms)
    if [ "$remaining" -le 0 ]; then
      die "verify-release 整体时间预算耗尽：独立站点健康检查（/healthz）超出截止时间"
    fi
    die "独立站点健康检查失败（/healthz 非 200 或 ok 不为 true）"
  fi

  release_accept_require_budget "本次验收记录核验"
  local accepted_rc=0 accepted_out=""
  accepted_out=$(release_readonly_retry "本次验收记录核验" release_db accepted) || accepted_rc=$?
  case "$accepted_rc" in
    0) ;;
    123) die "verify-release 整体时间预算不足：本次验收记录核验的 SSH 瞬时传输失败重试已停止" ;;
    124) die "verify-release 整体时间预算耗尽：本次验收记录核验执行中超出截止时间并已终止" ;;
    255) die "站点验收 SSH 传输失败：本次验收记录核验无法完成" ;;
    *) die "本次验收记录无法确认" ;;
  esac
  [ "$accepted_out" = "$RELEASE_SHA" ] || die "本次验收记录与目标提交不一致"

  if [ "${DISCUSS_ENABLED:-false}" = true ]; then
    local version
    version=$(sed -n 's/^VERSION = "\([0-9.]*\)"$/\1/p' "$ROOT/discuss/worker.py")
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "无法确定执行器版本"

    release_accept_require_budget "执行器服务状态检查"
    local systemd_rc=0
    release_readonly_retry "执行器服务状态检查" rsh 'systemctl is-active --quiet ai-sota-discuss.service' || systemd_rc=$?
    case "$systemd_rc" in
      0) ;;
      123) die "verify-release 整体时间预算不足：执行器服务状态检查的 SSH 瞬时传输失败重试已停止" ;;
      124) die "verify-release 整体时间预算耗尽：执行器服务状态检查执行中超出截止时间并已终止" ;;
      255) die "站点验收 SSH 传输失败：执行器服务状态检查无法完成" ;;
      *) die "讨论执行器服务未处于活跃状态" ;;
    esac

    release_accept_require_budget "执行器实时心跳核验"
    local live_rc=0
    release_readonly_retry "执行器实时心跳核验" release_db worker-live 0 "$version" "$DISCUSS_PINNED" >/dev/null || live_rc=$?
    case "$live_rc" in
      0) ;;
      123) die "verify-release 整体时间预算不足：执行器实时心跳核验的 SSH 瞬时传输失败重试已停止" ;;
      124) die "verify-release 整体时间预算耗尽：执行器实时心跳核验执行中超出截止时间并已终止" ;;
      255) die "站点验收 SSH 传输失败：执行器实时心跳核验无法完成" ;;
      *) die "讨论执行器实时心跳、版本或锁定提交不符合验收要求" ;;
    esac
  fi
  if [ "$(release_remaining_ms)" -le 0 ]; then
    die "verify-release 整体时间预算耗尽：验收完成前超出截止时间"
  fi
  RELEASE_ACCEPT_DEADLINE_MS=""
}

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

verify_running_image() {
  local revision
  revision=$(running_image_revision) && [ "$revision" = "$RELEASE_SHA" ] \
    && [ "$(rsh "$DOCKER inspect --type container --format '{{.State.Health.Status}}' ai-report-site")" = healthy ]
}

release_http_health() {
  node --input-type=module -e '
    const target = `${process.argv[1].replace(/\/+$/, "")}/healthz`;
    const response = await fetch(target, {
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
      headers: { "Cache-Control": "no-cache", "user-agent": "ai-sota-release-guard" },
    });
    if (response.status !== 200) process.exit(1);
    const body = await response.json();
    if (body?.ok !== true) process.exit(1);
  ' "$RELEASE_URL" >/dev/null 2>&1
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
  verify_running_image || die "实际镜像提交或容器健康不符合本次发布，保持维护"
  local i
  for i in 1 2 3 4 5; do
    if release_http_health; then break; fi
    [ "$i" != 5 ] || die "独立站点健康检查失败，保持维护"
    sleep 3
  done
  if [ "$DISCUSS_ENABLED" = true ]; then
    release_stage worker "核对执行器服务、全新心跳、执行器版本和锁定提交"
    local version
    version=$(sed -n 's/^VERSION = "\([0-9.]*\)"$/\1/p' "$ROOT/discuss/worker.py")
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "无法确定执行器版本，保持维护"
    for i in $(seq 1 18); do
      release_db check >/dev/null || die "执行器验收期间维护归属已变化"
      if rsh 'systemctl is-active --quiet ai-sota-discuss.service' \
          && release_db worker "$release_worker_after" "$version" "$DISCUSS_PINNED" >/dev/null; then break; fi
      [ "$i" != 18 ] || die "执行器心跳未通过验收，保持维护"
      sleep 5
    done
    if [ "$release_review_required" = true ]; then
      release_stage review "运行终审自检"
      release_db check >/dev/null || die "终审自检前维护归属已变化"
      rsh "$SUDO systemd-run --quiet --wait --pipe --collect --uid='$DISCUSS_WORKER_USER' -p Delegate=yes -p RuntimeMaxSec=12min -p EnvironmentFile=/etc/ai-sota-discuss.env -p WorkingDirectory='$DISCUSS_DIR' /usr/bin/python3 /opt/ai-sota-discuss/worker.py --self-test-review --expect valid" \
        || die "终审自检未通过，保持维护"
      rsh 'systemctl is-active --quiet ai-sota-discuss.service' \
        && release_db worker "$release_worker_after" "$version" "$DISCUSS_PINNED" >/dev/null \
        || die "终审后执行器健康未确认，保持维护"
    fi
  fi
  verify_running_image && release_http_health || die "最终健康核验失败，保持维护"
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
  detect_remote
  verify_running_image && release_http_health \
    && [ "$(release_db accepted)" = "$RELEASE_SHA" ] \
    || die "当前部署提交、站点健康或本次验收记录无法确认"
  if [ "$DISCUSS_ENABLED" = true ]; then
    local version
    version=$(sed -n 's/^VERSION = "\([0-9.]*\)"$/\1/p' "$ROOT/discuss/worker.py")
    rsh 'systemctl is-active --quiet ai-sota-discuss.service' \
      && release_db worker-live 0 "$version" "$DISCUSS_PINNED" >/dev/null \
      || die "讨论执行器服务或版本心跳无法再次确认"
  fi
}

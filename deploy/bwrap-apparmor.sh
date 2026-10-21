#!/usr/bin/env bash
# Codex 只读沙箱所需的 AppArmor 配置：加载 Ubuntu 官方为 bubblewrap 提供的 bwrap-userns-restrict，按部署前基线撤销。
# 由 discuss-setup.sh 以 root 调用，不要手工执行（排查时可用 status 查看）。
#
# 背景：Ubuntu 24.04 开启 kernel.apparmor_restrict_unprivileged_userns 后，未受 profile 约束的 /usr/bin/bwrap 创建用户命名空间时
# 会被切换到 unprivileged_userns 配置，命名空间内的能力全部被拒，Codex 只读沙箱配置网络时失败。官方处理办法见 Codex 文档
# https://learn.chatgpt.com/docs/sandboxing（安装 apparmor-profiles 与 apparmor-utils，复制 extra-profiles 中的
# bwrap-userns-restrict 并用 apparmor_parser -r 加载）；关闭全局限制只作最后手段，本脚本不这样做。
# 与官方步骤的差异：不安装 apparmor-profiles。该包会把约 20 个与本项目无关的配置（ping、php-fpm、samba 等）装进
# /etc/apparmor.d 并立即以强制模式加载；这里只从该包中取出 bwrap-userns-restrict 一个文件（fetch），其余不动。
#
# 用法：bwrap-apparmor.sh fetch|apply|rollback|status
#   fetch     取得官方配置副本，存到 <状态目录>/dist/：系统已装 apparmor-profiles 时复制其中的文件，否则用 apt-get download
#             下载该包、只解出这一个文件（不安装）；取得失败时保留已有副本。
#   apply     首次运行时记录基线（配置文件是否存在、内核中是否已加载、沙箱探测结果）并备份原文件；
#             复制官方配置并加载，核对内核已加载；失败则按基线撤销并以非零退出。
#   rollback  按基线撤销：原本没有配置文件的，趁文件还在先用 apparmor_parser -R 从内核卸载再删除；原本已有的，恢复备份并重新加载。
#             撤销后核对内核状态与沙箱探测结果都回到基线，否则告警并以非零退出（不宣称撤销完成）。
#   status    显示基线、配置文件与内核状态。
# 可覆盖的环境变量（测试用）：AA_ETC AA_EXTRA AA_SYSTEM_EXTRA AA_KERNEL AA_PARSER APT_GET DPKG_DEB BWRAP_STATE_DIR PROBE_CMD
set -uo pipefail
export LC_ALL=C
# shellcheck disable=SC2086 # 下文 $names 为空白分隔的 profile 名称，有意按词展开

PROFILE=bwrap-userns-restrict
AA_ETC="${AA_ETC:-/etc/apparmor.d}"
STATE="${BWRAP_STATE_DIR:-/opt/ai-sota-discuss/apparmor}"
# 官方配置副本（fetch 取得）；系统中 apparmor-profiles 的安装位置只作为 fetch 的来源之一
AA_EXTRA="${AA_EXTRA:-$STATE/dist}"
AA_SYSTEM_EXTRA="${AA_SYSTEM_EXTRA:-/usr/share/apparmor/extra-profiles}"
AA_KERNEL="${AA_KERNEL:-/sys/kernel/security/apparmor/profiles}"
AA_PARSER="${AA_PARSER:-apparmor_parser}"
APT_GET="${APT_GET:-apt-get}"
DPKG_DEB="${DPKG_DEB:-dpkg-deb}"
# 沙箱探测：以模型用户在 bubblewrap 中建立用户与网络命名空间（与 Codex 只读沙箱相同的步骤），成功退出 0
PROBE_CMD="${PROBE_CMD:-}"
ETC_FILE="$AA_ETC/$PROFILE"
EXTRA_FILE="$AA_EXTRA/$PROFILE"
BASELINE="$STATE/baseline"
BACKUP="$STATE/$PROFILE.orig"

ok()   { printf '  ✓ %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*"; }

# 配置文件中的 profile 名称（apparmor_parser -N 只解析、不加载）
profile_names() { "$AA_PARSER" -N "$1" 2>/dev/null | sort -u; }
# 内核中已加载的 profile 名称（aa-status 读取的也是这份列表）
kernel_names() { sed -n 's/^\(.*\) ([a-z]*)$/\1/p' "$AA_KERNEL" 2>/dev/null | sort -u; }
# 参数中已加载的名称（空格分隔）；参数为空时为空
loaded_of() { [ "$#" -gt 0 ] || return 0; comm -12 <(printf '%s\n' "$@" | sort -u) <(kernel_names) | tr '\n' ' ' | sed 's/ $//'; }
probe() {
  [ -n "$PROBE_CMD" ] || { echo "skip"; return; }
  if bash -c "$PROBE_CMD" >/dev/null 2>&1; then echo "ok"; else echo "fail"; fi
}

names_ref() {
  # 判断加载状态用的名称：优先取官方配置，其次取现有文件
  if [ -f "$EXTRA_FILE" ]; then profile_names "$EXTRA_FILE"; elif [ -f "$ETC_FILE" ]; then profile_names "$ETC_FILE"; fi
}

record_baseline() {
  [ -f "$BASELINE" ] && return 0
  mkdir -p "$STATE" && chmod 700 "$STATE" || return 1
  local existed=0 names
  if [ -e "$ETC_FILE" ]; then
    existed=1
    cp -p "$ETC_FILE" "$BACKUP" || return 1
  fi
  names=$(names_ref)
  {
    echo "file_existed=$existed"
    # shellcheck disable=SC2086 # profile 名称不含空白，按词展开
    echo "loaded=$(loaded_of $names)"
    echo "probe=$(probe)"
    echo "recorded_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$BASELINE.tmp" && mv "$BASELINE.tmp" "$BASELINE"
}

baseline_get() { sed -n "s/^$1=//p" "$BASELINE" 2>/dev/null | tail -1; }

cmd_rollback() {
  if [ ! -f "$BASELINE" ]; then
    ok "bwrap AppArmor 配置：没有部署前基线记录，无需撤销"
    return 0
  fi
  local existed want names now probe_now probe_base rc=0
  existed=$(baseline_get file_existed)
  want=$(baseline_get loaded)
  probe_base=$(baseline_get probe)
  names=$(names_ref)
  if [ "$existed" = "0" ]; then
    if [ -f "$ETC_FILE" ]; then
      # 必须趁文件还在从内核卸载：先删文件再重载并不会卸载内核中已加载的 profile
      "$AA_PARSER" -R "$ETC_FILE" >/dev/null 2>&1 || { [ -n "$(loaded_of $names)" ] && warn "从内核卸载 $PROFILE 失败"; }
      rm -f "$ETC_FILE"
    elif [ -n "$(loaded_of $names)" ] && [ -f "$EXTRA_FILE" ]; then
      "$AA_PARSER" -R "$EXTRA_FILE" >/dev/null 2>&1 || warn "从内核卸载 $PROFILE 失败"
    fi
  else
    if [ -f "$BACKUP" ]; then
      # 先卸载当前文件中的 profile（官方配置比原配置多出的 profile 不会因重新加载原配置而消失），再恢复原配置并加载
      if [ -f "$ETC_FILE" ] && ! cmp -s "$ETC_FILE" "$BACKUP"; then
        "$AA_PARSER" -R "$ETC_FILE" >/dev/null 2>&1 || warn "从内核卸载当前 $PROFILE 失败"
      fi
      install -m 0644 "$BACKUP" "$ETC_FILE" && "$AA_PARSER" -r "$ETC_FILE" >/dev/null 2>&1 || { warn "恢复并重新加载原配置失败"; rc=1; }
    else
      warn "缺少原配置备份 $BACKUP，无法恢复"; rc=1
    fi
  fi
  now=$(loaded_of $names)
  if [ "$now" != "$want" ]; then
    warn "撤销后内核中已加载的 profile 为「${now:-无}」，基线为「${want:-无}」，与基线不一致：请人工核对 aa-status"
    rc=1
  fi
  probe_now=$(probe)
  if [ "$probe_base" != "skip" ] && [ "$probe_now" != "skip" ] && [ "$probe_now" != "$probe_base" ]; then
    warn "撤销后模型用户新启动进程的沙箱探测为 $probe_now，基线为 $probe_base，与基线不一致"
    rc=1
  fi
  if [ "$rc" = 0 ]; then
    rm -f "$BASELINE" "$BACKUP"
    ok "bwrap AppArmor 配置已按部署前基线撤销（内核与沙箱探测均与基线一致）"
  else
    warn "bwrap AppArmor 配置未能确认撤销完成，基线记录保留在 $STATE"
  fi
  return "$rc"
}

cmd_fetch() {
  local tmp deb got=""
  tmp=$(mktemp -d) || return 1
  if [ -f "$AA_SYSTEM_EXTRA/$PROFILE" ]; then
    cp "$AA_SYSTEM_EXTRA/$PROFILE" "$tmp/$PROFILE" && got="系统已安装的 apparmor-profiles"
  else
    # 只下载、不安装；索引过旧时更新一次再试
    if ! (cd "$tmp" && "$APT_GET" download -qq apparmor-profiles >/dev/null 2>&1); then
      "$APT_GET" update -qq >/dev/null 2>&1
      (cd "$tmp" && "$APT_GET" download -qq apparmor-profiles >/dev/null 2>&1)
    fi
    deb=$(ls "$tmp"/apparmor-profiles_*.deb 2>/dev/null | head -1)
    if [ -n "$deb" ] && "$DPKG_DEB" --fsys-tarfile "$deb" | tar -x -C "$tmp" "./usr/share/apparmor/extra-profiles/$PROFILE" 2>/dev/null; then
      mv "$tmp/usr/share/apparmor/extra-profiles/$PROFILE" "$tmp/$PROFILE" && got="$(basename "$deb")（只解出该文件，未安装）"
    fi
  fi
  if [ -n "$got" ] && [ -s "$tmp/$PROFILE" ]; then
    mkdir -p "$AA_EXTRA" && install -m 0644 "$tmp/$PROFILE" "$EXTRA_FILE"
    ok "已取得官方配置 $PROFILE：$got"
    rm -rf "$tmp"
    return 0
  fi
  rm -rf "$tmp"
  if [ -f "$EXTRA_FILE" ]; then warn "未能取得新的官方配置，沿用已有副本 $EXTRA_FILE"; return 0; fi
  warn "未能取得官方配置 $PROFILE（apt-get download apparmor-profiles 失败）"
  return 1
}

cmd_apply() {
  [ -f "$EXTRA_FILE" ] || { warn "缺少官方配置副本 $EXTRA_FILE（先运行 fetch）"; return 1; }
  record_baseline || { warn "记录部署前基线失败，未改动 AppArmor 配置"; return 1; }
  local names now
  names=$(profile_names "$EXTRA_FILE")
  [ -n "$names" ] || { warn "无法解析官方配置中的 profile 名称"; return 1; }
  if ! cmp -s "$EXTRA_FILE" "$ETC_FILE"; then
    install -m 0644 "$EXTRA_FILE" "$ETC_FILE" || { warn "复制官方配置失败，按基线撤销"; cmd_rollback; return 1; }
  fi
  if ! "$AA_PARSER" -r "$ETC_FILE" >/dev/null 2>&1; then
    warn "apparmor_parser -r 加载 $PROFILE 失败，按基线撤销"
    cmd_rollback
    return 1
  fi
  now=$(loaded_of $names)
  if [ "$now" != "$(printf '%s\n' $names | tr '\n' ' ' | sed 's/ $//')" ]; then
    warn "加载后内核中只有「${now:-无}」，与配置中的 profile 不符，按基线撤销"
    cmd_rollback
    return 1
  fi
  ok "已加载 Ubuntu 官方 $PROFILE（profile：$now）"
}

cmd_status() {
  local names
  names=$(names_ref)
  printf '  配置文件：%s\n' "$([ -f "$ETC_FILE" ] && echo "存在（$ETC_FILE）" || echo 不存在)"
  printf '  内核已加载：%s\n' "$(loaded_of $names | sed 's/^$/无/')"
  if [ -f "$BASELINE" ]; then sed 's/^/  基线 /' "$BASELINE"; else echo "  基线：未记录"; fi
}

case "${1:-}" in
  fetch) cmd_fetch ;;
  apply) cmd_apply ;;
  rollback) cmd_rollback ;;
  status) cmd_status ;;
  *) echo "用法：$0 fetch|apply|rollback|status" >&2; exit 2 ;;
esac

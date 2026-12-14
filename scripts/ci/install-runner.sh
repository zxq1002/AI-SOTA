#!/usr/bin/env bash
# 安装 AI-SOTA 三工具流水线的 GitHub 仓库级自托管 Runner。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

account=ai-sota-runner
runner_home=/home/$account
settings=/etc/ai-sota-runner
models_file="$settings/models.env"
default_opencode_model=opencode-go/deepseek-v4.1-flash
# 与 run-agent.sh 和 runner-model-catalog.py 的 Codex 档位格式保持一致。
codex_effort_pattern='^[a-z][a-z0-9_-]{0,31}$'
opencode_model_pattern='^opencode-go/[A-Za-z0-9][A-Za-z0-9_.-]*([#][A-Za-z0-9][A-Za-z0-9_.-]*)?$'
libexec=/usr/local/libexec/ai-sota-runner
control=/usr/local/sbin/ai-sota-runner
service=ai-sota-runner.service
keyring=ai-sota-runner-keyring.service
runtime=/run/ai-sota-runner-keyring
swapfile=/swap-ai-sota-runner
node_version=26.13.1
codex_version=0.177.4
opencode_version=2.5.1
node_home="$runner_home/.local/tri-agent/node"
agent_home="$runner_home/.local/tri-agent/agents"
agent_bin="$agent_home/node_modules/.bin"
agy_bin="$runner_home/.local/bin/agy"
tool_path="$node_home/bin:$agent_bin:$PATH"
inaccessible_paths='-/opt/ai-report-site -/opt/ai-sota-discuss -/etc/ai-sota-discuss.env -/etc/ai-sota-discuss-agent.env -/etc/ai-sota-routes.json -/etc/ai-sota-routes.secrets.json -/run/docker.sock -/run/podman/podman.sock'

die() { printf '错误：%s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'HELP'
用法
  sudo bash scripts/ci/install-runner.sh install --repo OWNER/REPO [--name NAME]
      [--cpu-percent N] [--memory-high-mib N] [--memory-max-mib N]
      [--swap-gib N] [--token-stdin] [模型选项]
  sudo ai-sota-runner login codex|antigravity|opencode
  sudo ai-sota-runner models [--list [codex|antigravity|opencode] | --interactive | 模型选项]
  sudo ai-sota-runner verify|start|status|stop

模型选项（default 恢复安装默认值）
  --codex-model MODEL|default
  --codex-effort LEVEL|default
  --antigravity-model MODEL|default
  --opencode-model opencode-go/MODEL[#VARIANT]|default

install 安装工具、服务并注册 Runner。首次注册默认从终端读取短效令牌。
start 在冷安装和三家短调用均通过后，启动 Runner 并设为开机启动。
stop 停止 Runner 并撤销开机启动，请在无任务时执行。
models 无参数时显示当前模型和 Codex 思考等级；--list 查询可用模型目录与 Codex 档位；
       --interactive/-i 交互选择并保存；带选项时只修改指定配置。
       修改或交互保存前须先停止 Runner。
资源默认按本机配置生成，--swap-gib 0 禁用 Runner Swap，保留系统现有 Swap。
HELP
}

as_runner() {
  runuser -u "$account" -- env -i HOME="$runner_home" USER="$account" LOGNAME="$account" \
    PATH="$tool_path" LANG=C.UTF-8 TERM="${TERM:-dumb}" \
    SSH_CONNECTION="${SSH_CONNECTION:-}" XDG_RUNTIME_DIR="$runtime" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" "$@" 9>&-
}

download() {
  curl -fsSL --retry 2 --connect-timeout 10 --max-time 300 "$@"
}

locked_cli_versions_match() {
  local codex_actual opencode_actual
  [[ -x "$agent_bin/codex" && -x "$agent_bin/opencode" ]] || return 1
  codex_actual="$("$agent_bin/codex" --version)" || return 1
  opencode_actual="$("$agent_bin/opencode" --version)" || return 1
  [[ "$codex_actual" == "codex-cli $codex_version" && "$opencode_actual" == "opencode v$opencode_version" ]]
}

check_managed_cli() {
  export PATH="$tool_path"
  locked_cli_versions_match || die "专用目录的 Codex/OpenCode 须为 $codex_version / $opencode_version，请重跑 install"
  [[ -x "$agy_bin" ]] || die "专用 Antigravity CLI 缺失，请重跑 install"
}

# Antigravity 不锁精确版本，安装时用官方自更新检查最新版；旧版本缺少 update 或自更新失败时，
# 回退到官方安装脚本的暂存目录安装，避免受“目标已存在即退出”限制，并保留官方校验和验证。
install_antigravity() {
  local stage="$1/agy-stage"
  if [[ -x "$agy_bin" ]] && "$agy_bin" update; then
    return 0
  fi
  mkdir -p "$stage/home"
  download https://antigravity.google/cli/install.sh -o "$stage/install.sh"
  HOME="$stage/home" bash "$stage/install.sh" --dir "$stage"
  mkdir -p "$(dirname "$agy_bin")"
  chmod 0755 "$stage/agy"
  mv -f -- "$stage/agy" "$agy_bin"
}

toolchain() {
  local arch="$1" tmp archive release tag asset checksum
  export PATH="$tool_path"
  tmp="$(mktemp -d "$HOME/.runner-install.XXXXXX")"
  install_temp="$tmp"
  trap 'rm -rf -- "$install_temp"' EXIT
  mkdir -p "$HOME/.local/tri-agent" "$HOME/actions-runner"
  if [[ ! -x "$node_home/bin/node" ]]; then
    archive="node-v$node_version-linux-$arch.tar.xz"
    download "https://nodejs.org/dist/v$node_version/$archive" -o "$tmp/$archive"
    download "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" -o "$tmp/node.sha256"
    (cd "$tmp"; awk -v file="$archive" '$2==file {print}' node.sha256 | sha256sum -c -)
    mkdir "$tmp/node"
    tar -xJf "$tmp/$archive" --strip-components=1 -C "$tmp/node"
    mv -T "$tmp/node" "$node_home"
  fi
  if ! locked_cli_versions_match; then
    npm install --prefix "$agent_home" --save-exact --no-fund --no-audit \
      "@openai/codex@$codex_version" "@opencode/cli@$opencode_version"
  fi
  install_antigravity "$tmp"
  check_managed_cli
  "$agent_bin/opencode" service set disabled true
  node --version
  "$agent_bin/codex" --version
  "$agy_bin" --version
  "$agent_bin/opencode" --version
  if [[ ! -x "$HOME/actions-runner/config.sh" ]]; then
    release="$(download https://api.github.com/repos/actions/runner/releases/latest)"
    tag="$(jq -er .tag_name <<<"$release")"
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "无法识别 GitHub Runner 版本"
    archive="actions-runner-linux-$arch-${tag#v}.tar.gz"
    asset="https://github.com/actions/runner/releases/download/$tag/$archive"
    checksum="$(jq -er --arg file "$archive" --arg url "$asset" \
      '.assets[] | select(.name==$file and .browser_download_url==$url) | .digest | select(type=="string")' <<<"$release")" ||
      die "官方 Runner 发布未提供此架构的 SHA-256"
    [[ "$checksum" =~ ^sha256:[a-f0-9]{64}$ ]] || die "官方 Runner 摘要格式无效"
    download "$asset" -o "$tmp/$archive"
    (cd "$tmp"; printf '%s  %s\n' "${checksum#sha256:}" "$archive" | sha256sum -c -)
    mkdir "$tmp/runner"
    tar -xzf "$tmp/$archive" -C "$tmp/runner"
    cp -a "$tmp/runner/." "$HOME/actions-runner/"
  fi
  for binary in Runner.Listener Runner.Worker; do
    local libraries
    libraries="$(ldd "$HOME/actions-runner/bin/$binary")"
    [[ "$libraries" != *'not found'* ]] || die "$binary 缺少系统库：$libraries"
  done
}

wait_keyring() {
  local attempt
  for attempt in {1..25}; do
    if dbus-send --session --dest=org.freedesktop.secrets --print-reply \
      /org/freedesktop/secrets org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  die "Antigravity 专用密钥环未就绪"
}

serve_keyring() {
  dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork
  gnome-keyring-daemon --unlock --components=secrets --control-directory="$runtime/keyring" \
    < "$settings/keyring-password" >/dev/null
  wait_keyring
  exec sleep infinity
}

check_bwrap() {
  /usr/bin/bwrap --unshare-user --unshare-net --ro-bind / / --proc /proc --dev /dev -- /usr/bin/true ||
    die "Bubblewrap 预检失败。Ubuntu 24.04 请按手册检查 /usr/bin/bwrap 的 bwrap-userns-restrict AppArmor 配置，保留全局用户命名空间限制。"
}

preflight() {
  local temp agent rc group
  export TRI_AGENT_MANAGED_CLI=1 TRI_AGENT_TIMEOUT_SECONDS=90
  check_managed_cli
  temp="$(mktemp -d "$HOME/preflight.XXXXXX")"
  preflight_temp="$temp"
  trap 'result=$?; if (( result == 0 )); then rm -rf -- "$preflight_temp"; else printf "预检日志保留在 %s（专用用户可读）\n" "$preflight_temp" >&2; fi' EXIT
  wait_keyring
  check_bwrap
  mkdir "$temp/work"
  cp "$libexec/package.json" "$libexec/package-lock.json" "$temp/work/"
  (cd "$temp/work"; /usr/bin/time -f '冷安装耗时 %e 秒，进程峰值 RSS %M KiB' \
    npm ci --ignore-scripts --no-fund --no-audit --cache "$temp/npm-cache")
  git init -q "$temp/work"
  "$agent_bin/codex" login status 2>&1 | grep -Fi 'Logged in using ChatGPT' >/dev/null ||
    die "请先在专用账号完成 Codex ChatGPT 登录"
  [[ "$("$agent_bin/opencode" service get disabled)" == true ]] || die "OpenCode 共享后台须保持关闭"
  printf '%s\n' 'Reply with exactly AI_SOTA_RUNNER_READY. Do not call any tools.' > "$temp/prompt.txt"
  for agent in codex antigravity opencode; do
    rc=0
    /usr/bin/time -f "$agent 耗时 %e 秒，进程峰值 RSS %M KiB" \
      bash "$libexec/run-agent.sh" "$agent" reviewer "$temp/prompt.txt" "$temp/work" "$temp/$agent.out" \
      > "$temp/$agent.log" 2>&1 || rc=$?
    (( rc == 0 )) || die "$agent 短调用失败，退出码 $rc"
    tr -d '\r' < "$temp/$agent.out" | grep -Fxq AI_SOTA_RUNNER_READY || die "$agent 未返回验收文本"
    tail -n 1 "$temp/$agent.log"
  done
  group="$(awk -F: '$1=="0" {print $3}' /proc/self/cgroup)"
  if [[ -r "/sys/fs/cgroup$group/memory.peak" ]]; then
    awk '{printf "预检资源组内存峰值 %.1f MiB\n",$1/1048576}' "/sys/fs/cgroup$group/memory.peak"
  fi
  awk '$1=="oom" || $1=="oom_kill" {print; failed+=($2!=0)} END{exit (failed!=0)}' \
    "/sys/fs/cgroup$group/memory.events"
}

list_models_inner() {
  local target="${1:-all}"
  export PATH="$tool_path"
  [[ -f "$libexec/runner-model-catalog.py" ]] || die "缺少模型目录查询脚本，请用原仓库重新运行 install"
  RUNNER_CODEX_BIN="$agent_bin/codex" \
    RUNNER_AGY_BIN="$agy_bin" \
    RUNNER_OPENCODE_BIN="$agent_bin/opencode" \
    python3 "$libexec/runner-model-catalog.py" "$target"
}

case "${1:-}" in
  --help|-h|"") usage; exit 0 ;;
  _toolchain) [[ "$(id -un)" == "$account" ]] || die "工具链应以专用用户运行"; toolchain "$2"; exit ;;
  _keyring) [[ "$(id -un)" == "$account" ]] || die "密钥环应以专用用户运行"; serve_keyring; exit ;;
  _check-cli) [[ "$(id -un)" == "$account" ]] || die "CLI 校验应以专用用户运行"; check_managed_cli; exit ;;
  _wait-keyring) wait_keyring; exit ;;
  _preflight) [[ "$(id -un)" == "$account" ]] || die "短调用应以专用用户运行"; preflight; exit ;;
  _list-models) [[ "$(id -un)" == "$account" ]] || die "模型目录查询应以专用用户运行"; list_models_inner "${2:-all}"; exit ;;
esac
[[ "$EUID" == 0 ]] || die "请使用 sudo 执行"
[[ -r /sys/fs/cgroup/cgroup.controllers && -d /run/systemd/system ]] ||
  die "需要 systemd 和 cgroup v2 的 Linux 主机"

read_setting() { cat "$settings/$1"; }

lock_runner() {
  exec 9>/run/lock/ai-sota-runner-install.lock
  flock -n 9 || die "正在安装、调整模型或运行预检，请稍后重试"
}

idle_service() {
  if systemctl is-active --quiet "$service"; then
    die "Runner 服务仍在运行，请确认 GitHub 上无作业后执行 ai-sota-runner stop"
  fi
}

validate_models() {
  local id_pattern='^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'
  [[ -z "$codex_model" || ( "$codex_model" != default && "$codex_model" != auto && "$codex_model" =~ $id_pattern ) ]] || die "Codex 模型 ID 无效"
  [[ -z "$codex_effort" || ( "$codex_effort" != default && "$codex_effort" =~ $codex_effort_pattern ) ]] || die "Codex 思考等级无效，请使用模型支持的档位或 default"
  [[ -z "$antigravity_model" || ( "$antigravity_model" != default && "$antigravity_model" != auto && "$antigravity_model" =~ $id_pattern ) ]] || die "Antigravity 模型 ID 无效"
  [[ ${#opencode_model} -le 128 && "$opencode_model" =~ $opencode_model_pattern ]] ||
    die "OpenCode 仅支持 opencode-go/MODEL 及可选的 #VARIANT，总长度不能超过 128 字符"
}

read_models() {
  local codex_line agy_line opencode_line effort_line extra
  [[ -f "$models_file" ]] || die "缺少模型配置，请用原仓库重新运行 install"
  {
    IFS= read -r codex_line && [[ "$codex_line" = TRI_AGENT_CODEX_MODEL=* ]] &&
      IFS= read -r agy_line && [[ "$agy_line" = TRI_AGENT_AGY_MODEL=* ]] &&
      IFS= read -r opencode_line && [[ "$opencode_line" = TRI_AGENT_OPENCODE_MODEL=* ]] &&
      { if IFS= read -r effort_line || [[ -n "$effort_line" ]]; then
          [[ "$effort_line" = TRI_AGENT_CODEX_EFFORT=* ]]
        fi; } &&
      ! IFS= read -r extra && [[ -z "$extra" ]]
  } < "$models_file" || die "模型配置格式错误：$models_file"
  codex_model="${codex_line#*=}"
  codex_effort="${effort_line#*=}"
  antigravity_model="${agy_line#*=}"
  opencode_model="${opencode_line#*=}"
  validate_models
}

apply_model_options() {
  local option value
  while (($#)); do
    option="$1"
    shift
    [[ -n "${1:-}" ]] || die "$option 缺少值，请用 default 恢复默认值"
    value="$1"
    shift
    [[ "$value" != default ]] || value=
    case "$option" in
      --codex-model) codex_model="$value" ;;
      --codex-effort) codex_effort="$value" ;;
      --antigravity-model) antigravity_model="$value" ;;
      --opencode-model) opencode_model="${value:-$default_opencode_model}" ;;
      *) die "未知模型选项 $option" ;;
    esac
  done
  validate_models
}

write_models() {
  local temp
  temp="$(mktemp "$settings/.models.XXXXXX")"
  if ! printf 'TRI_AGENT_CODEX_MODEL=%s\nTRI_AGENT_AGY_MODEL=%s\nTRI_AGENT_OPENCODE_MODEL=%s\nTRI_AGENT_CODEX_EFFORT=%s\n' \
    "$codex_model" "$antigravity_model" "$opencode_model" "$codex_effort" > "$temp" ||
    ! mv -f -- "$temp" "$models_file"; then
    rm -f -- "$temp"
    die "无法保存模型配置"
  fi
}

print_model_settings() {
  printf 'Codex: %s（思考等级：%s）\nAntigravity: %s\nOpenCode: %s\n' \
    "${codex_model:-CLI 默认}" "${codex_effort:-CLI 默认}" "${antigravity_model:-CLI 默认}" "$opencode_model"
}

fetch_model_catalog() {
  local target="${1:-all}"
  case "$target" in
    all|codex|antigravity|opencode) ;;
    *) die "未知查询目标 $target（可选 codex、antigravity 或 opencode）" ;;
  esac
  if [[ "$target" == all || "$target" == antigravity ]]; then
    systemctl start "$keyring" >/dev/null 2>&1 || true
    as_runner "$control" _wait-keyring >/dev/null 2>&1 || true
  fi
  cpu="$(read_setting cpu)"
  memory_high="$(read_setting memory-high)"
  memory_max="$(read_setting memory-max)"
  runner_swap=$(( $(read_setting swap-gib) * 768 ))
  run_limited "ai-sota-runner-models-$$" _list-models "$target"
}

print_model_catalog() {
  local catalog_json="$1" py_script
  IFS= read -r -d '' py_script <<'PY' || true
import json, sys

data = json.load(sys.stdin)
current = {
    'codex': sys.argv[1],
    'antigravity': sys.argv[2],
    'opencode': sys.argv[3],
}
default_opencode = sys.argv[4]
codex_effort = sys.argv[5]
titles = {
    'codex': 'Codex',
    'antigravity': 'Antigravity',
    'opencode': 'OpenCode (opencode-go/)',
}

def current_mark(mid, cur, exact_ids, allow_variant):
    if mid == cur:
        return ' *'
    if not allow_variant:
        return ''
    base, sep, variant = cur.partition('#')
    if sep and cur not in exact_ids and mid == base:
        return f' * (#{variant})'
    return ''

providers = data.get('providers', {})
for key in ('codex', 'antigravity', 'opencode'):
    if key not in providers:
        continue
    info = providers[key]
    cur = current[key]
    cur_label = cur or 'CLI 默认'
    if key == 'codex':
        cur_label += f'，思考等级：{codex_effort or "CLI 默认"}'
    if key == 'opencode' and cur == default_opencode:
        cur_label = f'{cur}（安装默认）'
    print(f'=== {titles[key]}（当前配置：{cur_label}）===')
    if info.get('status') != 'ok':
        err = info.get('error') or '查询失败'
        print(f'  [不可用] {err}')
        continue
    exact_ids = {item.get('id', '') for item in info.get('models', [])}
    for idx, item in enumerate(info.get('models', []), 1):
        mid = item.get('id', '')
        name = item.get('name', '') or mid
        mark = current_mark(mid, cur, exact_ids, key == 'opencode')
        if key == 'codex':
            if item.get('is_default'):
                mark += ' [目录默认模型]'
            default = item.get('default_effort') or '未提供'
            efforts = item.get('supported_efforts', [])
            mark += f' [默认档位：{default}；支持：{"/".join(efforts) or "未提供"}]'
            if mid == cur and codex_effort and efforts and codex_effort not in efforts:
                mark += f' [目录未列出已配置档位：{codex_effort}]'
        if name != mid:
            print(f'  {idx}. {mid}  ({name}){mark}')
        else:
            print(f'  {idx}. {mid}{mark}')
PY
  python3 -c "$py_script" "$codex_model" "$antigravity_model" "$opencode_model" "$default_opencode_model" "$codex_effort" <<<"$catalog_json"
}

cleanup_interactive_files() {
  rm -f -- "${interactive_catalog_file:-}" "${interactive_result_file:-}"
}

interactive_models() {
  local catalog_json="$1" line rc py_script
  interactive_catalog_file=
  interactive_result_file=
  trap 'cleanup_interactive_files' RETURN INT TERM EXIT
  interactive_catalog_file="$(mktemp "$settings/.catalog.XXXXXX")"
  interactive_result_file="$(mktemp "$settings/.interactive-models.XXXXXX")"
  printf '%s\n' "$catalog_json" > "$interactive_catalog_file"
  IFS= read -r -d '' py_script <<'PY' || true
import json, re, sys

with open(sys.argv[1], encoding='utf-8') as fh:
    data = json.load(fh)
current = {
    'codex': sys.argv[2],
    'antigravity': sys.argv[3],
    'opencode': sys.argv[4],
}
default_opencode = sys.argv[5]
result_file = sys.argv[6]
providers = data.get('providers', {})
generic_re = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$')
opencode_re = re.compile(sys.argv[7])
codex_effort = sys.argv[8]
codex_effort_re = re.compile(sys.argv[9])
titles = {
    'codex': 'Codex',
    'antigravity': 'Antigravity',
    'opencode': 'OpenCode (opencode-go/)',
}

def fmt_val(key, val):
    if not val:
        return 'CLI 默认'
    if key == 'opencode' and val == default_opencode:
        return f'{val}（安装默认）'
    return val

def valid_manual(key, val):
    if key == 'opencode':
        return len(val) <= 128 and bool(opencode_re.fullmatch(val))
    return bool(generic_re.fullmatch(val)) and val not in ('default', 'auto')

def current_mark(mid, cur, exact_ids, allow_variant):
    if mid == cur:
        return ' *'
    if not allow_variant:
        return ''
    base, sep, variant = cur.partition('#')
    if sep and cur not in exact_ids and mid == base:
        return f' * (#{variant})'
    return ''

selected = dict(current)
try:
    for key in ('codex', 'antigravity', 'opencode'):
        info = providers.get(key, {'status': 'error', 'models': [], 'error': '未查询'})
        models = info.get('models', []) if info.get('status') == 'ok' else []
        cur = current[key]
        print(f'\n=== {titles[key]}（当前：{fmt_val(key, cur)}）===')
        if info.get('status') != 'ok':
            err = info.get('error') or '查询失败'
            print(f'  [不可用] {err}')
        else:
            exact_ids = {item.get('id', '') for item in models}
            for idx, item in enumerate(models, 1):
                mid = item.get('id', '')
                name = item.get('name', '') or mid
                mark = current_mark(mid, cur, exact_ids, key == 'opencode')
                if name != mid:
                    print(f'  {idx}. {mid}  ({name}){mark}')
                else:
                    print(f'  {idx}. {mid}{mark}')
        default_hint = default_opencode if key == 'opencode' else 'CLI 默认'
        print(f'  0. 保持当前（{fmt_val(key, cur)}）')
        print(f'  d. 恢复默认（{default_hint}）')
        print('  m. 手工输入模型 ID')
        while True:
            range_hint = f'/1-{len(models)}' if models else ''
            choice = input(f'请选择 {titles[key]} [0/d/m{range_hint}]（回车保持当前）：').strip()
            if choice in ('', '0'):
                selected[key] = cur
                break
            if choice.lower() == 'd':
                selected[key] = default_opencode if key == 'opencode' else ''
                break
            if choice.lower() == 'm':
                manual = input(f'请输入 {titles[key]} 模型 ID：').strip()
                if valid_manual(key, manual):
                    selected[key] = manual
                    break
                if key == 'opencode':
                    print('输入无效：请用 opencode-go/MODEL，可加 #VARIANT，总长度不超过 128 字符。')
                else:
                    print('输入无效：仅允许字母、数字及 ._:/-，长度不超过 128，且不能为 default/auto。')
                continue
            if choice.isdigit():
                idx = int(choice)
                if 1 <= idx <= len(models):
                    chosen = models[idx - 1]['id']
                    base, sep, variant = cur.partition('#')
                    if key == 'opencode' and sep and chosen == base:
                        selected[key] = f'{chosen}#{variant}'
                    else:
                        selected[key] = chosen
                    break
            print('无效选择，请重新输入。')

    codex_models = providers.get('codex', {}).get('models', [])
    codex_choice = next((item for item in codex_models
                        if item['id'] == selected['codex'] or (not selected['codex'] and item.get('is_default'))), {})
    default = codex_choice.get('default_effort') or '未提供'
    efforts = codex_choice.get('supported_efforts', [])
    print(f'\nCodex 目录默认档位：{default}，支持：{"/".join(efforts) or "未提供"}')
    while True:
        effort = input(f'Codex 思考等级（当前：{codex_effort or "CLI 默认"}，回车保留，输入 default 恢复默认）：').strip()
        effort = effort or codex_effort
        if effort == 'default':
            effort = ''
        if effort and not codex_effort_re.fullmatch(effort):
            print('输入无效：请输入模型支持的档位或 default。')
            continue
        if effort and selected['codex'] and efforts and effort not in efforts:
            print(f'当前模型的目录未列出档位 {effort}，请从支持档位中选择或输入 default。')
            continue
        codex_effort = effort
        break

    print('\n即将保存以下模型配置：')
    for key in ('codex', 'antigravity', 'opencode'):
        print(f'  {titles[key]}: {fmt_val(key, selected[key])}')
    print(f'  Codex 思考等级：{codex_effort or "CLI 默认"}')
    confirm = input('确认保存？[y/N]：').strip().lower()
    if confirm not in ('y', 'yes'):
        print('已取消，未修改配置。')
        sys.exit(10)
    with open(result_file, 'w', encoding='utf-8') as fh:
        fh.write(f"codex={selected['codex']}\n")
        fh.write(f"codex_effort={codex_effort}\n")
        fh.write(f"antigravity={selected['antigravity']}\n")
        fh.write(f"opencode={selected['opencode']}\n")
except (EOFError, KeyboardInterrupt):
    print('\n已取消，未修改配置。')
    sys.exit(10)
PY
  rc=0
  python3 -c "$py_script" "$interactive_catalog_file" "$codex_model" "$antigravity_model" "$opencode_model" \
    "$default_opencode_model" "$interactive_result_file" "$opencode_model_pattern" "$codex_effort" "$codex_effort_pattern" || rc=$?
  if (( rc != 0 )); then
    (( rc == 10 )) && return 10
    die "交互式模型配置失败"
  fi
  while IFS= read -r line; do
    case "$line" in
      codex=*) codex_model="${line#codex=}" ;;
      codex_effort=*) codex_effort="${line#codex_effort=}" ;;
      antigravity=*) antigravity_model="${line#antigravity=}" ;;
      opencode=*) opencode_model="${line#opencode=}" ;;
    esac
  done < "$interactive_result_file"
  validate_models
}

check_runner_boundary() {
  local properties required
  properties="$(systemctl show "$service" -p User -p NoNewPrivileges -p ProtectHome -p ProtectSystem -p PrivateTmp)"
  for required in "User=$account" NoNewPrivileges=yes ProtectHome=tmpfs ProtectSystem=strict PrivateTmp=yes; do
    grep -Fx "$required" <<<"$properties" >/dev/null ||
      die "systemd 未应用 $required；当前主机不满足 Runner 文件与权限隔离要求"
  done
}

run_limited() {
  local unit="$1"
  shift
  systemd-run --collect --wait --pipe --unit="$unit" --uid="$account" --gid="$account" \
    --working-directory="$runner_home" --setenv="HOME=$runner_home" \
    -p "EnvironmentFile=$models_file" \
    --setenv="DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus" --setenv="XDG_RUNTIME_DIR=$runtime" \
    -p "CPUQuota=$cpu%" -p "MemoryHigh=${memory_high}M" -p "MemoryMax=${memory_max}M" \
    -p "MemorySwapMax=${runner_swap}M" -p CPUWeight=10 -p TasksMax=192 \
    -p NoNewPrivileges=yes -p PrivateTmp=yes -p ProtectProc=invisible -p ProtectSystem=strict \
    -p ProtectHome=tmpfs -p "BindPaths=$runner_home" \
    -p "ReadWritePaths=$runner_home" -p "InaccessiblePaths=$inaccessible_paths" \
    -p UMask=0077 -p RuntimeMaxSec=30min "$control" "$@"
}

configure_swap() {
  (( swap_gib > 0 )) || return 0
  local requested_mib=$((swap_gib * 1024)) active_kib file_bytes filesystem
  active_kib="$(awk '$1=="SwapTotal:" {print $2}' /proc/meminfo)"
  if [[ ! -e "$swapfile" && ! -L "$swapfile" ]]; then
    (( active_kib >= requested_mib * 1024 - 64 )) && return 0
    filesystem="$(findmnt -n -o FSTYPE -T /)"
    [[ "$filesystem" == ext4 || "$filesystem" == xfs ]] ||
      die "自动 Swap 支持 ext4/xfs，请先手工配置此文件系统的 Swap"
    local temporary_swap
    temporary_swap="$(mktemp /${swapfile#/}.XXXXXX)"
    if ! dd if=/dev/zero of="$temporary_swap" bs=1M count="$requested_mib" status=none ||
       ! mkswap "$temporary_swap" >/dev/null; then
      rm -f -- "$temporary_swap"
      die "创建 Swap 失败，检查磁盘空间"
    fi
    mv -T -- "$temporary_swap" "$swapfile"
  fi
  [[ -f "$swapfile" && ! -L "$swapfile" && "$(stat -c '%u:%a' "$swapfile")" == 0:600 ]] ||
    die "现有 $swapfile 必须是 root:0600 的普通文件"
  file_bytes="$(stat -c %s "$swapfile")"
  (( file_bytes == requested_mib * 1048576 )) ||
    die "现有 $swapfile 大小与请求不同，请先按手册处理"
  if ! swapon --noheadings --raw --show=NAME | grep -Fx "$swapfile" >/dev/null; then
    swapon "$swapfile"
  fi
  if ! awk -v file="$swapfile" '$1==file && $3=="swap" {found=1} END{exit !found}' /etc/fstab; then
    printf '\n%s none swap sw 0 0\n' "$swapfile" >> /etc/fstab
  fi
}

write_units() {
  cat > "/etc/systemd/system/$keyring" <<UNIT
[Unit]
Description=Private Secret Service for AI-SOTA Runner

[Service]
User=$account
Group=$account
WorkingDirectory=$runner_home
RuntimeDirectory=ai-sota-runner-keyring
RuntimeDirectoryMode=0700
Environment=HOME=$runner_home
Environment=XDG_RUNTIME_DIR=$runtime
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus
ExecStart=$control _keyring
Restart=on-failure
RestartSec=5s
MemoryMax=64M
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=tmpfs
BindPaths=$runner_home
ReadWritePaths=$runner_home
UMask=0077
UNIT
  cat > "/etc/systemd/system/$service" <<UNIT
[Unit]
Description=AI-SOTA GitHub Actions Runner
AssertPathExists=$settings/ready
After=network-online.target $keyring
Wants=network-online.target
Requires=$keyring

[Service]
User=$account
Group=$account
WorkingDirectory=$runner_home/actions-runner
Environment=HOME=$runner_home
Environment=PATH=$tool_path
Environment=XDG_RUNTIME_DIR=$runtime
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus
Environment=TRI_AGENT_MANAGED_CLI=1
EnvironmentFile=$models_file
ExecStartPre=$control _check-cli
ExecStartPre=$control _wait-keyring
ExecStart=$runner_home/actions-runner/run.sh
Restart=on-failure
RestartSec=5s
CPUWeight=10
CPUQuota=$cpu%
MemoryHigh=${memory_high}M
MemoryMax=${memory_max}M
MemorySwapMax=${runner_swap}M
TasksMax=192
NoNewPrivileges=yes
PrivateTmp=yes
ProtectProc=invisible
ProtectSystem=strict
ProtectHome=tmpfs
BindPaths=$runner_home
ReadWritePaths=$runner_home
InaccessiblePaths=$inaccessible_paths
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
  chmod 0644 "/etc/systemd/system/$keyring" "/etc/systemd/system/$service"
  systemd-analyze verify "/etc/systemd/system/$keyring" "/etc/systemd/system/$service"
  systemctl daemon-reload
}

install_runner() {
  local repo= name= cpu= memory_high= memory_max= swap_gib= token_stdin=false
  local codex_model= codex_effort= antigravity_model= opencode_model="$default_opencode_model"
  local model_options=()
  local option ram_mib cpus arch token config_url source_dir icu value previous_keyring=
  while (($#)); do
    option="$1"
    shift
    case "$option" in
      --token-stdin) token_stdin=true ;;
      --repo|--name|--cpu-percent|--memory-high-mib|--memory-max-mib|--swap-gib|--codex-model|--codex-effort|--antigravity-model|--opencode-model)
        (($#)) || die "$option 缺少值"
        case "$option" in
          --repo) repo="$1" ;;
          --name) name="$1" ;;
          --cpu-percent) cpu="$1" ;;
          --memory-high-mib) memory_high="$1" ;;
          --memory-max-mib) memory_max="$1" ;;
          --swap-gib) swap_gib="$1" ;;
          --codex-model|--codex-effort|--antigravity-model|--opencode-model) model_options+=("$option" "$1") ;;
        esac
        shift ;;
      *) die "未知选项 $option" ;;
    esac
  done
  [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$ && "${repo#*/}" != . && "${repo#*/}" != .. ]] ||
    die "请使用 --repo OWNER/REPO"
  command -v apt-get >/dev/null || die "安装支持 Debian/Ubuntu"
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "仅支持 x86_64 和 arm64" ;; esac
  source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  [[ -f "$source_dir/run-agent.sh" && -f "$source_dir/runner-model-catalog.py" && -f "$source_dir/../../package-lock.json" && -f "$source_dir/../../package.json" ]] ||
    die "请从 AI-SOTA checkout 执行安装"
  lock_runner
  idle_service
  if [[ -f "$settings/repo" ]]; then
    [[ "$(read_setting repo)" == "$repo" ]] || die "已配置仓库不同，请先按手册注销原 Runner"
    name="${name:-$(read_setting name)}"
    [[ "$name" == "$(read_setting name)" ]] || die "已注册 Runner 名称不可通过重装修改"
    if [[ -f "$models_file" ]]; then
      read_models
    elif [[ -s "$settings/model" ]]; then
      opencode_model="$(read_setting model)"
    fi
    cpu="${cpu:-$(read_setting cpu)}"
    memory_high="${memory_high:-$(read_setting memory-high)}"
    memory_max="${memory_max:-$(read_setting memory-max)}"
    swap_gib="${swap_gib:-$(read_setting swap-gib)}"
  elif id "$account" >/dev/null 2>&1 || [[ -e "/etc/systemd/system/$service" || -e "/etc/systemd/system/$keyring" ]]; then
    die "已有同名用户或服务且不属于本脚本，请保留原环境并选择新主机"
  fi
  name="${name:-$(hostname -s)-ai-sota-agent}"
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$ ]] || die "Runner 名称无效，请使用 --name"
  apply_model_options ${model_options[@]+"${model_options[@]}"}
  for value in "$cpu" "$memory_max" "$memory_high" "$swap_gib"; do
    [[ -z "$value" || "$value" =~ ^(0|[1-9][0-9]{0,6})$ ]] || die "资源参数必须为非负整数"
  done
  ram_mib="$(awk '$1=="MemTotal:" {print int($2/1024)}' /proc/meminfo)"
  cpus="$(nproc)"
  if (( ram_mib < 2048 )); then
    cpu="${cpu:-100}"
    memory_max="${memory_max:-$((ram_mib > 912 ? 784 : ram_mib - 128))}"
    memory_high="${memory_high:-$((memory_max >= 784 ? 640 : memory_max * 4 / 5))}"
    swap_gib="${swap_gib:-2}"
  else
    cpu="${cpu:-$((cpus >= 4 ? 200 : 100))}"
    memory_max="${memory_max:-$((ram_mib / 2 < 4096 ? ram_mib / 2 : 4096))}"
    memory_high="${memory_high:-$((memory_max * 3 / 4))}"
    swap_gib="${swap_gib:-0}"
  fi
  (( cpu >= 1 && cpu <= cpus * 100 && memory_high >= 256 &&
     memory_high <= memory_max && memory_max < ram_mib && swap_gib <= 64 )) ||
    die "资源参数超出本机范围"
  runner_swap=$((swap_gib * 768))
  printf 'Runner 资源：CPUQuota=%s%% MemoryHigh=%s MiB MemoryMax=%s MiB Swap 配额=%s MiB\n' \
    "$cpu" "$memory_high" "$memory_max" "$runner_swap"

  if "$token_stdin" && [[ ! -s "$runner_home/actions-runner/.runner" ]]; then
    IFS= read -r token || [[ -n "${token:-}" ]] || die "未收到注册令牌"
    [[ "$token" =~ ^[A-Za-z0-9_-]{10,512}$ ]] || die "注册令牌格式无效"
  fi
  exec </dev/null

  install -d -m 0700 "$settings"
  rm -f -- "$settings/ready"
  printf '%s\n' "$name" > "$settings/name"
  write_models
  printf '%s\n' "$cpu" > "$settings/cpu"
  printf '%s\n' "$memory_high" > "$settings/memory-high"
  printf '%s\n' "$memory_max" > "$settings/memory-max"
  printf '%s\n' "$swap_gib" > "$settings/swap-gib"
  printf '%s\n' "$repo" > "$settings/repo"
  if ! id "$account" >/dev/null 2>&1; then
    [[ ! -e "$runner_home" && ! -L "$runner_home" ]] || die "预期用户家目录已存在"
    useradd --create-home --user-group --home-dir "$runner_home" --shell /usr/sbin/nologin "$account"
  fi
  [[ "$(getent passwd "$account" | cut -d: -f6)" == "$runner_home" &&
     "$(id -Gn "$account")" == "$account" &&
     "$(passwd -S "$account" | awk '{print $2}')" == L &&
     -d "$runner_home" && ! -L "$runner_home" ]] ||
    die "Runner 账号须使用独立家目录、锁定密码且仅属同名组"
  chmod 0700 "$runner_home"
  if as_runner sudo -n -- id -u >/dev/null 2>&1; then
    die "Runner 账号可以 sudo"
  fi
  configure_swap
  apt-get -q update
  apt-get install -y --no-upgrade --no-install-recommends ca-certificates curl git jq xz-utils \
    libatomic1 bubblewrap dbus gnome-keyring openssl python3 ripgrep time
  if ! ldconfig -p | grep 'libicuuc.so' >/dev/null; then
    icu="$(apt-cache search --names-only '^libicu[0-9]+$' | awk '{print $1}' | sort -V | tail -n 1)"
    [[ -n "$icu" ]] || die "找不到 ICU 运行库"
    apt-get install -y --no-upgrade --no-install-recommends "$icu"
  fi

  install -d -m 0755 "$libexec"
  install -m 0755 "${BASH_SOURCE[0]}" "$control"
  install -m 0755 "$source_dir/run-agent.sh" "$libexec/run-agent.sh"
  install -m 0755 "$source_dir/runner-model-catalog.py" "$libexec/runner-model-catalog.py"
  install -m 0644 "$source_dir/../../package.json" "$source_dir/../../package-lock.json" "$libexec/"
  if [[ ! -s "$settings/keyring-password" ]]; then
    openssl rand -hex 32 > "$settings/keyring-password"
  fi
  chgrp "$account" "$settings" "$settings/keyring-password"
  chmod 0710 "$settings"
  chmod 0640 "$settings/keyring-password"

  run_limited ai-sota-runner-toolchain _toolchain "$arch"
  if as_runner test -s "$runner_home/actions-runner/.runner"; then
    config_url="$(as_runner jq -er '.GitHubUrl // .gitHubUrl' "$runner_home/actions-runner/.runner")"
    [[ "${config_url%/}" == "https://github.com/$repo" ]] || die "已登记仓库与请求不一致"
  else
    if ! "$token_stdin"; then
      [[ -r /dev/tty ]] || die "无终端，请使用 --token-stdin"
      IFS= read -rs -p '请输入 GitHub 仓库 Runner 短效注册令牌：' token </dev/tty || die "未收到注册令牌"
      printf '\n' >&2
    fi
    [[ "$token" =~ ^[A-Za-z0-9_-]{10,512}$ ]] || die "注册令牌格式无效"
    as_runner /bin/bash -c 'cd "$HOME/actions-runner"; exec ./config.sh "$@"' runner \
      --url "https://github.com/$repo" --token "$token" --name "$name" \
      --labels ai-sota-agent --unattended --work _work
    unset token
  fi
  if [[ -f "/etc/systemd/system/$keyring" ]]; then
    previous_keyring="$(<"/etc/systemd/system/$keyring")"
  fi
  write_units
  if [[ -n "$previous_keyring" && "$previous_keyring" != "$(<"/etc/systemd/system/$keyring")" ]]; then
    systemctl restart "$keyring"
  else
    systemctl start "$keyring"
  fi
  as_runner "$control" _wait-keyring
  touch "$settings/ready"
  printf '安装完成。用 sudo %s login 登录三家订阅，再执行 start。\n' "$control"
}

command_name="$1"
shift
if [[ "$command_name" == install ]]; then
  install_runner "$@"
  exit
fi
[[ -s "$settings/repo" && -x "$control" ]] || die "请先执行 install"
if [[ "$command_name" == login || "$command_name" == verify || "$command_name" == start || "$command_name" == stop ||
  ( "$command_name" == models && $# -gt 0 && "${1:-}" != --list ) ]]; then
  lock_runner
fi
if [[ "$command_name" == login || "$command_name" == verify || "$command_name" == start || "$command_name" == models ]]; then
  [[ -f "$settings/ready" ]] || die "安装尚未完成，请重新运行 install"
fi
case "$command_name" in
  login)
    [[ $# == 1 && -t 0 && -t 1 ]] || die "请在交互终端指定 codex、antigravity 或 opencode"
    idle_service
    cd "$runner_home"
    systemctl start "$keyring"
    as_runner "$control" _wait-keyring
    case "$1" in
      codex) as_runner "$agent_bin/codex" login --device-auth ;;
      antigravity) as_runner "$agy_bin" ;;
      opencode) as_runner "$agent_bin/opencode" auth login opencode-go ;;
      *) die "未知订阅 $1" ;;
    esac ;;
  models)
    case "${1:-}" in
      --list)
        shift
        (($# <= 1)) || die "models --list 最多接受一个目标参数（codex|antigravity|opencode）"
        read_models
        catalog_rc=0
        catalog_json="$(fetch_model_catalog "${1:-all}")" || catalog_rc=$?
        [[ -n "$catalog_json" ]] || die "无法查询可用模型目录"
        print_model_catalog "$catalog_json" || die "无法显示可用模型目录"
        (( catalog_rc == 0 )) || exit "$catalog_rc" ;;
      --interactive|-i)
        shift
        (($# == 0)) || die "models --interactive 不接受额外参数"
        [[ -t 0 && -t 1 ]] || die "请在交互终端运行 models --interactive"
        idle_service
        read_models
        catalog_rc=0
        catalog_json="$(fetch_model_catalog all)" || catalog_rc=$?
        [[ -n "$catalog_json" ]] || die "无法查询可用模型目录"
        interactive_rc=0
        interactive_models "$catalog_json" || interactive_rc=$?
        if (( interactive_rc == 0 )); then
          write_models
          printf '已保存模型配置：\n'
          print_model_settings
        fi ;;
      *)
        if (($#)); then
          idle_service
          read_models
          apply_model_options "$@"
          write_models
        else
          read_models
        fi
        print_model_settings ;;
    esac ;;
  verify|start)
    [[ $# == 0 ]] || die "$command_name 不接受参数"
    idle_service
    read_models
    check_runner_boundary
    systemctl start "$keyring"
    cpu="$(read_setting cpu)"
    memory_high="$(read_setting memory-high)"
    memory_max="$(read_setting memory-max)"
    runner_swap=$(( $(read_setting swap-gib) * 768 ))
    run_limited ai-sota-runner-preflight _preflight
    if [[ "$command_name" == start ]]; then
      systemctl start "$service"
      systemctl enable "$service"
    fi ;;
  status)
    systemctl show "$service" -p ActiveState -p UnitFileState -p User -p CPUQuotaPerSecUSec \
      -p MemoryHigh -p MemoryMax -p MemoryPeak -p MemorySwapMax -p MemorySwapPeak \
      -p NoNewPrivileges -p ProtectHome -p ProtectSystem -p PrivateTmp -p InaccessiblePaths
    swapon --show ;;
  stop) systemctl disable --now "$service" ;;
  *) usage >&2; exit 2 ;;
esac

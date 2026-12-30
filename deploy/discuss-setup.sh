#!/usr/bin/env bash
# 讨论组执行器的服务器端安装脚本：由 deploy.sh 上传后以 root 运行，不要手工执行
#
# 完成以下工作（均可重复执行）：
#   1. 安装基础依赖，创建模型用户 aidg 与持有站点令牌的调度器用户 aidg-worker；
#   2. 把本机上传的讨论组项目文件解压到讨论目录（保留服务器上已有的 debates/ 讨论产物）；
#   3. 安装或升级 Claude Code、Codex、Antigravity、OpenCode 与交互用的 claude-octopus 插件（AGENTS_UPDATE=false 时跳过安装与升级）；
#   4. 检查三家 CLI 的登录状态，未登录时给出登录步骤；
#   4a. 按讨论组项目的 .claude/octopus-pin.json 安装 council 使用的 Octopus 固定副本（不受 AGENTS_UPDATE 控制，失败即中止）；
#   4c. Codex 终审只读沙箱所需的 AppArmor 配置（Ubuntu 官方 bwrap-userns-restrict，按部署前基线撤销）；
#   5. 安装执行器、只读用量采集脚本、讨论组 scripts/ 的只读副本（终审入口）与 systemd 服务；
#      执行器正在讨论时不强制重启，由它空闲时自行重启加载新版本。
#
# 环境变量（由 deploy.sh 传入）：
#   DISCUSS_USER  DISCUSS_DIR  DEPLOY_DIR  STAGE（上传文件所在目录）  AGENTS_UPDATE  PLUGIN_UPDATE  FORCE_RESTART
#   PLUGIN_UPDATE（默认 true：每次部署升级插件市场安装的 claude-octopus，只影响服务器上交互使用的 /octo；
#                  council 使用讨论组固定的插件副本，不受其影响。false 时只在缺失时安装）
#   HOST_MODEL（讨论宿主会话的模型，写入执行器的 CLAUDE_HOST_MODEL；空则沿用 Claude Code 默认模型）
#   BWRAP_APPARMOR（默认 true：系统开启非特权用户命名空间限制时加载官方 bwrap 配置；false 时按部署前基线撤销）
set -euo pipefail

: "${DISCUSS_USER:?}" "${DISCUSS_DIR:?}" "${DEPLOY_DIR:?}" "${STAGE:?}"
AGENTS_UPDATE="${AGENTS_UPDATE:-true}"
PLUGIN_UPDATE="${PLUGIN_UPDATE:-true}"
DISCUSS_WORKER_USER="${DISCUSS_WORKER_USER:-aidg-worker}"
DISCUSS_SEAT_USER=ai-sota-seat
FORCE_RESTART="${FORCE_RESTART:-false}"
HOST_MODEL="${HOST_MODEL:-}"
BWRAP_APPARMOR="${BWRAP_APPARMOR:-true}"
WORKER_DIR=/opt/ai-sota-discuss
ENV_FILE=/etc/ai-sota-discuss.env
UNIT=/etc/systemd/system/ai-sota-discuss.service
SERVICE=ai-sota-discuss
SUDOERS=/etc/sudoers.d/ai-sota-discuss
AGENT_ENV=/etc/ai-sota-discuss-agent.env

ok()   { printf '  ✓ %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*"; }
die()  { printf '  ✗ %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "需要以 root 运行"
# 模型进程按阶段放入调度器委派的 cgroup，结束后整组回收：需要 cgroup v2 统一层级与 cgroup.kill（内核 5.14+）
[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" = "cgroup2fs" ] || die "讨论执行器需要 cgroup v2 统一层级（/sys/fs/cgroup 为 cgroup2）"
{ [ -e /sys/fs/cgroup/cgroup.kill ] || compgen -G '/sys/fs/cgroup/*/cgroup.kill' >/dev/null; } \
  || die "内核不支持 cgroup.kill（需要 5.14 及以上），无法回收模型残留进程"
[ "$DISCUSS_USER" != "$DISCUSS_WORKER_USER" ] || die "模型用户与调度器必须使用不同账号"
[ -z "$HOST_MODEL" ] || [[ "$HOST_MODEL" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(\[[a-z0-9]{1,8}\])?$ ]] || die "非法的宿主模型名称"
for u in "$DISCUSS_USER" "$DISCUSS_WORKER_USER"; do
  [[ "$u" =~ ^[a-z_][a-z0-9_-]{1,31}$ ]] || die "非法用户名称"
done
previous_user=$(sed -n 's/^User=//p' "$UNIT" 2>/dev/null || true)
before_sum=$({ cat "$WORKER_DIR/worker.py" "$WORKER_DIR/model_capabilities.py" "$WORKER_DIR/council-seats.default.json" "$WORKER_DIR/claude-routes.default.json" "$WORKER_DIR/usage_collect.py" "$WORKER_DIR/agent-launch.sh" "$WORKER_DIR/check-claude-hook.py" "$ENV_FILE" "$UNIT" "$SUDOERS" /etc/ai-sota-routes.json || true; } | sha256sum | cut -c1-16)

# ---------- 1. 依赖与用户 ----------
missing=()
for c in git curl jq python3 sudo tar; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
command -v setpriv >/dev/null 2>&1 || missing+=(util-linux)
if [ ${#missing[@]} -gt 0 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null \
      || die "安装依赖失败：${missing[*]}"
    ok "已安装依赖：${missing[*]}"
  else
    die "缺少依赖 ${missing[*]}，且系统没有 apt-get，请手工安装"
  fi
fi
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || die "执行器需要 Python 3.8 及以上"

if ! id -u "$DISCUSS_USER" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash "$DISCUSS_USER"
  ok "已创建专用用户 $DISCUSS_USER"
fi
UHOME=$(getent passwd "$DISCUSS_USER" | cut -d: -f6)
if ! id -u "$DISCUSS_WORKER_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/ai-sota-discuss --shell /usr/sbin/nologin "$DISCUSS_WORKER_USER"
fi
[ "$(id -u "$DISCUSS_USER")" != "$(id -u "$DISCUSS_WORKER_USER")" ] || die "模型用户与调度器的 UID 不能相同"
[ "$(id -u "$DISCUSS_USER")" != "0" ] && [ "$(id -u "$DISCUSS_WORKER_USER")" != "0" ] || die "讨论服务不能使用 root 身份"
WHOME=$(getent passwd "$DISCUSS_WORKER_USER" | cut -d: -f6)
usermod -aG "$DISCUSS_USER" "$DISCUSS_WORKER_USER"
chmod 700 "$WHOME"
[ "$DISCUSS_SEAT_USER" != "$DISCUSS_USER" ] && [ "$DISCUSS_SEAT_USER" != "$DISCUSS_WORKER_USER" ] \
  || die "独立席位用户与宿主、调度器必须不同"
if ! id -u "$DISCUSS_SEAT_USER" >/dev/null 2>&1; then
  useradd --system --user-group --create-home --home-dir /var/lib/ai-sota-seat --shell /usr/sbin/nologin "$DISCUSS_SEAT_USER"
fi
seat_home=$(getent passwd "$DISCUSS_SEAT_USER" | cut -d: -f6)
[ "$seat_home" = /var/lib/ai-sota-seat ] && [ ! -L "$seat_home" ] \
  && [ "$(id -u "$DISCUSS_SEAT_USER")" != 0 ] \
  && [ "$(stat -c %u "$seat_home")" = "$(id -u "$DISCUSS_SEAT_USER")" ] \
  && [ "$(id -nG "$DISCUSS_SEAT_USER")" = "$DISCUSS_SEAT_USER" ] \
  || die "独立席位用户家目录、UID 或组配置不安全"
chmod 700 "$seat_home"
# 执行器以跳过权限确认的方式运行 Claude Code，处理的是站外提交的议题：用户不得拥有提权或 Docker 能力
for u in "$DISCUSS_USER" "$DISCUSS_WORKER_USER"; do
  for g in sudo wheel admin docker; do
    if id -nG "$u" | tr ' ' '\n' | grep -qx "$g"; then die "用户 $u 属于 $g 组，请先移出该组"; fi
  done
done

# ---------- 2. 讨论组项目 ----------
# 项目目录本身及其祖先不能被模型用户替换（例如放在模型用户家目录下），否则调度器的读写可被重定向到目录之外
python3 "$STAGE/worker.py" --check-root "$DISCUSS_DIR" "$DISCUSS_USER" --allow-missing \
  || die "DISCUSS_DIR 不安全：路径中不能有符号链接，父目录不能被 $DISCUSS_USER 修改（建议放在 /data 下）"
mkdir -p "$DISCUSS_DIR"
python3 "$STAGE/worker.py" --check-root "$DISCUSS_DIR" "$DISCUSS_USER" || die "DISCUSS_DIR 不安全"
chown -h "$DISCUSS_USER:$DISCUSS_USER" "$DISCUSS_DIR"
chmod 2770 "$DISCUSS_DIR"
if [ -f "$STAGE/repo.tar.gz" ]; then
  sudo -u "$DISCUSS_USER" tar -xzf - -C "$DISCUSS_DIR" < "$STAGE/repo.tar.gz"
  ok "讨论组项目已同步到 $DISCUSS_DIR（保留已有 debates/）"
fi
# 共享产物组供调度器读写；模型用户不能访问调度器的家目录与进程环境。
# 目录树对模型用户可写，可能被并发替换为符号链接：权限修正以模型用户身份执行，且只处理模型用户自己的文件，
# 即使发生竞争也只能影响模型用户本就能修改的对象。调度器新建的文件已由 setgid 目录与 UMask 得到正确属组与权限。
(cd / && sudo -u "$DISCUSS_USER" find -P "$DISCUSS_DIR" -user "$DISCUSS_USER" ! -type l \( \
  \( ! -group "$DISCUSS_USER" -exec chgrp "$DISCUSS_USER" {} + \) , \
  \( \( -type d -o -type f \) -exec chmod g+rwX {} + \) , \
  \( -type d -exec chmod g+s {} + \) \))
[ -f "$DISCUSS_DIR/CLAUDE.md" ] || warn "$DISCUSS_DIR 缺少 CLAUDE.md：执行器无法启动，请确认 DISCUSS_REPO_DIR 指向讨论组项目"

# ---------- 3、4. CLI 安装、升级与登录检查（以专用用户执行） ----------
sudo -u "$DISCUSS_USER" -H env AGENTS_UPDATE="$AGENTS_UPDATE" PLUGIN_UPDATE="$PLUGIN_UPDATE" DISCUSS_DIR="$DISCUSS_DIR" bash -s <<'AGENTS' || warn "CLI 检查未全部完成，见上方输出"
set -uo pipefail
# sudo -H 只设置 HOME，不切换工作目录；安装器不能沿用模型用户无权访问的部署账号目录。
cd "$HOME" || exit 1
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
ver() { command -v "$1" >/dev/null 2>&1 && "$1" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1; }
log=$(mktemp)
# 安装地址均为官方文档给出的安装脚本：
#   Claude Code  https://claude.ai/install.sh（原生安装，claude update 升级）
#   Codex        https://chatgpt.com/codex/install.sh（同一脚本也用于升级）
#   Antigravity  https://antigravity.google/cli/install.sh（agy update 升级）
#   OpenCode     https://opencode.ai/v2/install（OpenCode 2 官方安装器，解析 2.x 最新版本并显式 --version；已在 v2 时使用 opencode upgrade）
step_cli() { # $1 名称 $2 命令 $3 安装命令 $4 升级命令
  local before after
  before=$(ver "$2" || true)
  if [ -z "$before" ]; then
    if timeout 900 bash -c "$3" </dev/null >"$log" 2>&1; then :; else echo "  ! $1 安装失败：$(tail -3 "$log" | tr '\n' ' ')"; return; fi
  else
    timeout 900 bash -c "$4" </dev/null >"$log" 2>&1 || echo "  ! $1 升级检查失败：$(tail -3 "$log" | tr '\n' ' ')"
  fi
  after=$(ver "$2" || true)
  if [ -z "$before" ]; then echo "  ✓ $1 已安装 ${after:-（版本未知）}"
  elif [ "$before" != "$after" ]; then echo "  ✓ $1 ${before} → ${after}"
  else echo "  ✓ $1 ${after}（已是最新）"; fi
}

if [ "$AGENTS_UPDATE" = "true" ]; then
  step_cli "Claude Code" claude "curl -fsSL https://claude.ai/install.sh | bash" "claude update"
  step_cli "Codex" codex "CODEX_NON_INTERACTIVE=1 curl -fsSL https://chatgpt.com/codex/install.sh | sh" "CODEX_NON_INTERACTIVE=1 curl -fsSL https://chatgpt.com/codex/install.sh | sh"
  step_cli "Antigravity" agy "curl -fsSL https://antigravity.google/cli/install.sh | bash" "agy update"
  # OpenCode 2 与 1 是不同发布通道：官方 OpenCode 2 专属安装器为 https://opencode.ai/v2/install
  # （历史安装器 https://opencode.ai/install 显式拦截 2.x 并报错）。
  # 这里解析 2.x 最新版本并显式传给安装器（已在 v2 时使用 opencode upgrade）；解析失败且当前不是 v2 时跳过，避免误装 v1。
  oc_v2="$(curl -fsSL --max-time 10 'https://registry.npmjs.org/@opencode/cli/latest' 2>/dev/null | jq -r '.version // empty' 2>/dev/null || true)"
  if ! [[ "$oc_v2" =~ ^2\.[0-9]+\.[0-9]+$ ]]; then
    oc_v2="$(curl -fsSL --max-time 20 'https://api.github.com/repos/anomalyco/opencode/releases?per_page=30' 2>/dev/null | jq -r '.[].tag_name' 2>/dev/null | grep -E '^v2\.[0-9]+\.[0-9]+$' | head -n 1 | sed 's/^v//' || true)"
  fi
  oc_ver="$(ver opencode || true)"
  if [[ "$oc_ver" == 2.* || -n "$oc_v2" ]]; then
    step_cli "OpenCode" opencode \
      "set -o pipefail; curl -fsSL https://opencode.ai/v2/install | bash -s -- --version $oc_v2 && mkdir -p \"\$HOME/.local/bin\" && if [ -f \"\$HOME/.opencode/bin/opencode\" ]; then ln -sf \"\$HOME/.opencode/bin/opencode\" \"\$HOME/.local/bin/opencode\"; fi" \
      "set -o pipefail; v=\$(opencode --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+(\\.[0-9]+)?' | head -1 || true); case \"\$v\" in 2.*) opencode upgrade || { [ -n \"$oc_v2\" ] && curl -fsSL https://opencode.ai/v2/install | bash -s -- --version $oc_v2; } ;; *) curl -fsSL https://opencode.ai/v2/install | bash -s -- --version $oc_v2 ;; esac && mkdir -p \"\$HOME/.local/bin\" && if [ -f \"\$HOME/.opencode/bin/opencode\" ]; then ln -sf \"\$HOME/.opencode/bin/opencode\" \"\$HOME/.local/bin/opencode\"; fi"
  else
    echo "  ! OpenCode：无法解析 2.x 最新版本且当前不是 v2，跳过自动安装/升级（避免装成 v1）"
  fi
  # 插件市场安装的 claude-octopus：供服务器上交互排障使用 /octo。讨论组 council 使用 4a 安装的固定副本，
  # 不依赖这里的安装与升级（锁定到不含固定副本机制的旧讨论组版本时，council 才回退使用这里的安装）
  if command -v claude >/dev/null 2>&1; then
    claude plugin marketplace list 2>/dev/null | grep -q nyldn-plugins \
      || claude plugin marketplace add https://github.com/nyldn/plugins.git >"$log" 2>&1 || echo "  ! 添加插件市场失败：$(tail -2 "$log" | tr '\n' ' ')"
    claude plugin marketplace update nyldn-plugins >"$log" 2>&1 || true
    if claude plugin list 2>/dev/null | grep -q 'octo@nyldn-plugins'; then
      # 默认随部署升级到插件市场最新版本：council 使用固定副本，不受这里的版本影响（插件市场可能装上标签之后的未发布提交，
      # 只影响交互使用的 /octo）。Claude Code 自带的插件自动更新只在交互会话中运行，执行器的 claude -p 会话不会触发
      if [ "$PLUGIN_UPDATE" = "true" ]; then
        octo_ver() { claude plugin list 2>/dev/null | grep -A1 'octo@nyldn-plugins' | sed -n 's/.*Version: //p' | head -1; }
        before=$(octo_ver)
        if claude plugin update octo@nyldn-plugins >"$log" 2>&1; then
          after=$(octo_ver)
          if [ "$before" != "$after" ]; then echo "  ✓ claude-octopus（交互 /octo）${before} → ${after}"
          else echo "  ✓ claude-octopus（交互 /octo）${after}（已是最新）"; fi
        else
          echo "  ! 插件升级失败：$(tail -2 "$log" | tr '\n' ' ')"
        fi
      else
        echo "  - claude-octopus（交互 /octo）保持当前版本（DISCUSS_PLUGIN_UPDATE=false；council 使用固定副本，不受影响）"
      fi
    else
      claude plugin install octo@nyldn-plugins >"$log" 2>&1 || echo "  ! 插件安装失败：$(tail -2 "$log" | tr '\n' ' ')"
    fi
  fi
else
  echo "  - 已跳过 CLI 安装与升级（--skip-agents 或 DISCUSS_AGENTS_UPDATE=false）"
fi

# 部署不执行插件缓存中的任何脚本：插件市场安装随部署升级到未经审读的上游最新代码，以模型用户运行其脚本可接触三家 CLI
# 的登录凭据。council 使用讨论组固定副本、阶段会话停用该插件，都不读 ~/.claude-octopus/plugin；交互会话启动时插件
# 自己的 SessionStart 钩子会把它指向当前版本。新代码因此只在有人以模型用户开交互会话时运行。
latest=$(ls -d "$HOME"/.claude/plugins/cache/nyldn-plugins/octo/*/ 2>/dev/null | sort -V | tail -1)
if [ -n "$latest" ]; then
  echo "  ✓ claude-octopus（交互 /octo）$(basename "$latest")"
else
  echo "  ! 未安装插件市场的 claude-octopus：服务器上交互时无法使用 /octo（council 使用固定副本，不受影响）"
fi

# 插件全局配置：插件不会自动创建（迁移函数遇到文件缺失直接跳过），讨论组额度检查会比对它与项目专用副本，
# 缺失时判为“插件配置不可用”而拒绝开始。缺失时以项目副本初始化（两者差异仅为检查已豁免的有意改动），已存在则不覆盖
gcfg="$HOME/.claude-octopus/config/providers.json"
pcfg="$DISCUSS_DIR/.claude/octopus-providers.json"
if [ -f "$gcfg" ]; then
  echo "  ✓ 插件全局配置已存在"
elif [ -f "$pcfg" ]; then
  if mkdir -p "$(dirname "$gcfg")" && install -m 600 "$pcfg" "$gcfg"; then
    echo "  ✓ 插件全局配置已按讨论组项目副本初始化"
  else
    echo "  ! 插件全局配置初始化失败：讨论组额度检查将拒绝开始"
  fi
else
  echo "  ! 缺少插件全局配置，讨论组项目中也没有可用副本：讨论组额度检查将拒绝开始"
fi

# 登录状态
compat_routes=""
if [ -f /etc/ai-sota-routes.json ]; then
  if ! compat_routes=$(python3 -c '
# COMPAT_ROUTES_PY_BEGIN
import json, sys
try:
    routes = json.load(open(sys.argv[1])).get("routes", [])
except Exception:
    raise SystemExit(1)
ids = set()
for r in routes:
    if not isinstance(r, dict):
        continue
    rid = r.get("id")
    if not isinstance(rid, str):
        continue
    rid = rid.strip()
    if rid and rid not in ("native", "route-anthropic-native"):
        ids.add(rid)
print(" ".join(sorted(ids)))
# COMPAT_ROUTES_PY_END
' /etc/ai-sota-routes.json 2>/dev/null); then
    warn "无法读取兼容路由登记；按官方登录检查处理"
    compat_routes=""
  fi
fi
need=()
if command -v claude >/dev/null 2>&1; then
  if claude auth status --json 2>/dev/null | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("loggedIn") else 1)' 2>/dev/null; then
    echo "  ✓ Claude Code 已登录"
  elif [ -n "$compat_routes" ]; then
    echo "  ✓ Claude Code 未使用官方登录；已登记兼容路由：${compat_routes}（执行器按冻结模型配置校验路由凭据，官方直连才要求登录）"
  else need+=("claude"); fi
else need+=("claude"); fi
if command -v codex >/dev/null 2>&1 && codex login status >/dev/null 2>&1; then echo "  ✓ Codex 已登录"; else need+=("codex"); fi
command -v agy >/dev/null 2>&1 || need+=("agy")
echo "  - Antigravity 登录状态无法自动检测：执行器每个阶段前运行讨论组额度检查时会探测一次"
if command -v opencode >/dev/null 2>&1; then
  echo "  ✓ OpenCode 已就绪 $(ver opencode || true)"
else
  need+=("opencode")
fi
if [ ${#need[@]} -gt 0 ]; then
  echo "NEED_LOGIN ${need[*]}"
fi
rm -f "$log"
AGENTS

# 席位用户有独立安装和配置，绝不使用宿主可修改的二进制。
if [ "$AGENTS_UPDATE" = "true" ]; then
  if [ -x "$seat_home/.local/bin/claude" ]; then
    (cd / && sudo -H -u "$DISCUSS_SEAT_USER" timeout 900 "$seat_home/.local/bin/claude" update) \
      || warn "独立席位 Claude Code 升级失败"
  else
    (cd / && sudo -H -u "$DISCUSS_SEAT_USER" timeout 900 bash -o pipefail -c 'cd "$HOME" && curl -fsSL https://claude.ai/install.sh | bash') \
      || warn "独立席位 Claude Code 安装失败，兼容席位将拒绝启动"
  fi
fi

# ---------- 4a. 讨论组 council 使用的 Octopus 插件固定副本（以模型用户执行） ----------
# 讨论组入口默认使用 ~/.claude-octopus/pinned/<版本>-<提交前 12 位>/ 下的固定副本，版本由讨论组项目的
# .claude/octopus-pin.json 决定，随 discussion-group.lock 锁定的讨论组提交一同升级或回滚。入口按模型用户的 $HOME
# 计算路径（执行器以 sudo -H 运行模型命令，环境变量不会传入），所以必须以模型用户安装。安装脚本幂等：副本已存在时
# 只核对不覆盖，因此不受 AGENTS_UPDATE 控制，--skip-agents 部署切换讨论组版本后也能装上对应副本。
# 副本缺失时每次发起讨论都会以退出 3 拒绝启动，安装或核对失败即中止部署，不推迟到议题运行时。
# 是否采用固定副本以讨论组入口（scripts/lib/council-env.sh）是否读取 .claude/octopus-pin.json 为准，不看安装脚本是否存在：
# 同步是覆盖解压、不删除旧文件，先部署新版本再回退旧版本时，新版本的安装脚本与固定配置会残留，而入口已被旧版本覆盖。
# 旧版本入口不读取固定配置，此时跳过，council 沿用插件市场安装，残留文件不被使用。
# 讨论目录对模型用户可写，判定也以模型用户身份读取。
if (cd / && sudo -u "$DISCUSS_USER" grep -qF '.claude/octopus-pin.json' "$DISCUSS_DIR/scripts/lib/council-env.sh" 2>/dev/null); then
  [ -f "$DISCUSS_DIR/scripts/octopus-pin.sh" ] || die "讨论组入口使用固定插件副本，但缺少 scripts/octopus-pin.sh，无法安装"
  if pin_out=$(cd / && sudo -u "$DISCUSS_USER" -H env DISCUSS_DIR="$DISCUSS_DIR" bash -c '
    cd "$HOME" || exit 1
    export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
    bash "$DISCUSS_DIR/scripts/octopus-pin.sh"' 2>&1); then
    ok "Octopus $(printf '%s' "$pin_out" | tail -1)"
  else
    die "Octopus 固定副本安装或核对失败，讨论组入口将拒绝启动。输出末尾：$(printf '%s' "$pin_out" | tail -5 | tr '\n' ' ')"
  fi
else
  warn "当前讨论组版本的入口不使用固定插件副本：跳过安装，council 沿用插件市场安装"
fi

# ---------- 4b. 插件与讨论组固定席位适配器的兼容核对（以模型用户执行） ----------
# 讨论组入口在每次运行时由插件（固定副本或旧版本下的插件市场安装）构建适配后的副本，插件版本或上游源码不符即拒绝
# 启动（退出 3）。这里用入口的 --check 实际走一遍：构建副本并让插件只做 dry-run 生成席位计划，不调用模型、不消耗额度。
# 未通过时执行器每个阶段前的额度检查同样会判为环境问题而暂停，不会让议题中断；修复后自动继续。
if [ -f "$DISCUSS_DIR/scripts/council-run.sh" ]; then
  # set -e 下失败的命令替换会中止脚本：在 if 中取结果，核对未通过只告警
  if check_out=$(sudo -u "$DISCUSS_USER" -H env DISCUSS_DIR="$DISCUSS_DIR" bash -c '
    cd "$DISCUSS_DIR" || exit 3
    export PATH="$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
    tmp=$(mktemp -d) || exit 3
    timeout 300 bash scripts/council-run.sh --check --archive-dir "$tmp/check" --goal advice --depth standard 2>&1
    rc=$?
    rm -rf "$tmp"
    exit $rc' 2>&1); then
    ok "讨论组入口核对通过（插件与固定席位适配器兼容）"
  else
    warn "讨论组入口核对未通过：执行器将在额度检查处暂停，直至插件与讨论组适配器兼容。输出末尾：$(printf '%s' "$check_out" | tail -5 | tr '\n' ' ')"
  fi
fi

# ---------- 4c. Codex 终审只读沙箱的 AppArmor 配置 ----------
# Ubuntu 24.04 开启 kernel.apparmor_restrict_unprivileged_userns 时，未受 profile 约束的 /usr/bin/bwrap 在用户命名空间内
# 拿不到能力，Codex 只读沙箱读不了文件。按 Codex 官方文档加载 Ubuntu 提供的 bwrap-userns-restrict（只放行 /usr/bin/bwrap），
# 不关闭整机的限制。首次加载前记录基线并备份原文件；DISCUSS_BWRAP_APPARMOR=false 时按基线撤销。见 bwrap-apparmor.sh。
install -d -o root -g root -m 755 "$WORKER_DIR"
install -o root -g root -m 755 "$STAGE/bwrap-apparmor.sh" "$WORKER_DIR/bwrap-apparmor.sh"
agent_path="$UHOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
# 沙箱探测：以模型用户在 bubblewrap 中建立用户与网络命名空间（与 Codex 只读沙箱相同的步骤），不消耗额度
probe_cmd="cd / && sudo -u $DISCUSS_USER -H env PATH='$agent_path' bwrap --unshare-user --unshare-net --ro-bind / / /bin/true"
restrict=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)
if [ "$BWRAP_APPARMOR" != "true" ]; then
  PROBE_CMD="$probe_cmd" bash "$WORKER_DIR/bwrap-apparmor.sh" rollback || warn "bwrap AppArmor 配置撤销未确认完成，见上方说明"
elif [ "$restrict" != "1" ]; then
  ok "系统未开启非特权用户命名空间限制（kernel.apparmor_restrict_unprivileged_userns=$restrict），不需要 bwrap 配置"
else
  # 只安装 bubblewrap；不安装 apparmor-profiles（会顺带强制加载约 20 个无关配置），由 fetch 只取出 bwrap-userns-restrict
  if ! dpkg -s bubblewrap >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap >/dev/null \
      && ok "已安装 bubblewrap" || warn "安装 bubblewrap 失败"
  fi
  bash "$WORKER_DIR/bwrap-apparmor.sh" fetch || true
  # 官方配置只约束 /usr/bin/bwrap：模型用户 PATH 中的第一个 bwrap 必须就是它（Codex 使用 PATH 中第一个 bwrap）
  first_bwrap=$(cd / && sudo -u "$DISCUSS_USER" -H env PATH="$agent_path" sh -c 'command -v bwrap' 2>/dev/null || true)
  [ "$first_bwrap" = "/usr/bin/bwrap" ] || warn "模型用户 PATH 中的第一个 bwrap 是「${first_bwrap:-未找到}」，不是 /usr/bin/bwrap：官方配置对它不生效"
  # 清点服务器上其他使用 bubblewrap 的软件（官方配置同样作用于它们调用的 /usr/bin/bwrap）
  others=$({ apt-cache rdepends --installed bubblewrap 2>/dev/null || true; } | sed '1,2d' | tr -d ' |' | sort -u | tr '\n' ' ' | sed 's/ $//')
  ok "服务器上依赖 bubblewrap 的其他软件包：${others:-无}"
  aa_since=$(date '+%Y-%m-%d %H:%M:%S')
  if PROBE_CMD="$probe_cmd" bash "$WORKER_DIR/bwrap-apparmor.sh" apply; then
    if bash -c "$probe_cmd" >/dev/null 2>&1; then
      ok "沙箱探测通过：模型用户能在 bubblewrap 中建立用户与网络命名空间"
    else
      warn "沙箱探测仍失败：Codex 终审可能读不了文件，执行器会因材料交付不完整而不判通过"
    fi
    if journalctl -k --since "$aa_since" --no-pager 2>/dev/null | grep -E 'apparmor="DENIED"' | grep -q bwrap; then
      warn "内核日志在加载后仍有 bwrap 的 DENIED 记录，请检查：journalctl -k --since '$aa_since' | grep DENIED"
    fi
  else
    warn "bwrap AppArmor 配置未能加载（已按基线撤销）：Codex 终审可能读不了文件，执行器会因材料交付不完整而不判通过"
  fi
fi

# ---------- 5. 执行器与服务 ----------
install -o root -g root -m 644 "$STAGE/worker.py" "$WORKER_DIR/worker.py"
install -o root -g root -m 644 "$STAGE/model_capabilities.py" "$WORKER_DIR/model_capabilities.py"
install -o root -g root -m 644 "$STAGE/council-seats.default.json" "$WORKER_DIR/council-seats.default.json"
if [ -f "$STAGE/claude-routes.default.json" ]; then
  install -o root -g root -m 644 "$STAGE/claude-routes.default.json" "$WORKER_DIR/claude-routes.default.json"
  if [ ! -f /etc/ai-sota-routes.json ]; then
    install -o root -g root -m 644 "$STAGE/claude-routes.default.json" /etc/ai-sota-routes.json
  else
    python3 -c '
import json, sys, os
default_path, target_path = sys.argv[1], sys.argv[2]
try:
    with open(default_path, "r", encoding="utf-8") as f:
        d_data = json.load(f)
    with open(target_path, "r", encoding="utf-8") as f:
        t_data = json.load(f)
    t_routes = t_data.get("routes", []) if isinstance(t_data, dict) else []
    existing_by_id = {r.get("id"): r for r in t_routes if isinstance(r, dict) and r.get("id")}
    default_routes = [r for r in d_data.get("routes", []) if isinstance(r, dict) and r.get("id")]
    # 随包曾发布的官方默认端点：仅当现有端点仍是这些已知值时才自动升级，
    # 自定义网关端点保留并告警，避免覆盖运维反代。
    official_endpoints = {
        "route-zhipu-compat": {"https://open.bigmodel.cn/api/anthropic"},
        "route-opencode-compat": {
            "https://opencode.ai/inference/anthropic",
            "https://opencode.ai/inference/go",
            "https://opencode.ai/inference/go/anthropic",
        }
    }
    # 随包发布过、又在后续版本移除的模型 ID：仅清理这些已知项，
    # 运维自行添加的模型一律保留。
    deprecated_models = {
        "route-opencode-compat": {
            "claude-sonnet-5-5", "claude-opus-5-5", "claude-3-7-sonnet-20250219",
            "iceman-free", "muse-spark-1.3", "muse-spark-1.2",
            "mimo-v2.5", "mimo-v2.5-pro",
            "opencode/deepseek-v4-flash-free", "opencode/glm-5.1",
        }
    }
    added = []
    updated = []
    versions = []
    endpoint_updates = []
    removed = []
    drifted = []
    for dr in default_routes:
        rid = dr["id"]
        if rid not in existing_by_id:
            t_routes.append(dr)
            existing_by_id[rid] = dr
            added.append(rid)
        else:
            tr = existing_by_id[rid]
            changed = False
            if str(tr.get("version") or "1") != str(dr.get("version") or "1"):
                tr["version"] = dr.get("version") or "1"
                if dr.get("name"):
                    tr["name"] = dr["name"]
                versions.append(rid)
                changed = True
            if tr.get("endpoint") and dr.get("endpoint") and tr["endpoint"] != dr["endpoint"]:
                if tr["endpoint"] in official_endpoints.get(rid, set()):
                    tr["endpoint"] = dr["endpoint"]
                    endpoint_updates.append(rid)
                    changed = True
                else:
                    drifted.append(rid)
            d_models = dr.get("models")
            if isinstance(d_models, dict):
                t_models = tr.get("models")
                if not isinstance(t_models, dict):
                    t_models = {}
                    tr["models"] = t_models
                dropped = [m for m in list(t_models) if m in deprecated_models.get(rid, set()) and m not in d_models]
                for m in dropped:
                    del t_models[m]
                if dropped:
                    removed.append("%s（%s）" % (rid, ", ".join(dropped)))
                    changed = True
                for m_id, m_spec in d_models.items():
                    if m_id not in t_models or t_models[m_id] != m_spec:
                        t_models[m_id] = m_spec
                        changed = True
            if changed:
                updated.append(rid)
    if added or updated:
        t_data["routes"] = t_routes
        tmp = f"{target_path}.{os.getpid()}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(t_data, f, ensure_ascii=False, indent=2)
                f.write("\n")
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
            msgs.append("新增路由 " + ", ".join(added))
        if updated:
            msgs.append("升级同步 " + ", ".join(updated))
        if versions:
            msgs.append("同步版本 " + ", ".join(versions))
        if endpoint_updates:
            msgs.append("同步端点 " + ", ".join(endpoint_updates))
        if removed:
            msgs.append("清理弃用模型 " + "；".join(removed))
        print("  ✓ 已自动将随包默认配置合并至 /etc/ai-sota-routes.json：" + "；".join(msgs))
    if drifted:
        print("  ⚠ 以下路由的端点与随包默认不同（保留现有值，请人工确认）：" + ", ".join(drifted))
except Exception as e:
    print("路由自动合并跳过：" + str(e), file=sys.stderr)
' "$STAGE/claude-routes.default.json" /etc/ai-sota-routes.json || true
    if ! cmp -s "$STAGE/claude-routes.default.json" /etc/ai-sota-routes.json 2>/dev/null; then
      echo "提示：/etc/ai-sota-routes.json 包含与随包默认不同的配置（已保留）" >&2
    fi
  fi
fi
if [ ! -f /etc/ai-sota-routes.secrets.json ]; then
  printf '{}\n' > /etc/ai-sota-routes.secrets.json
fi
chown "$DISCUSS_WORKER_USER:$DISCUSS_WORKER_USER" /etc/ai-sota-routes.secrets.json
chmod 600 /etc/ai-sota-routes.secrets.json
install -d -o "$DISCUSS_WORKER_USER" -g "$DISCUSS_USER" -m 2750 /var/lib/ai-sota-models
# 只读用量采集脚本：执行器以模型用户运行，只读取该账号的 Claude Code 与 Codex 会话记录
install -o root -g root -m 644 "$STAGE/usage_collect.py" "$WORKER_DIR/usage_collect.py"
# 讨论组 scripts/ 的只读副本：执行器只从这里运行终审入口 codex-review.sh（项目目录中的脚本可被模型用户改写）。
# 取自本次上传的锁定提交归档，不取服务器项目目录；本次未同步讨论组项目时保留原副本
if [ -f "$STAGE/repo.tar.gz" ]; then
  scripts_tmp=$(mktemp -d)
  if tar -xzf "$STAGE/repo.tar.gz" -C "$scripts_tmp" --no-same-owner scripts 2>/dev/null && [ -d "$scripts_tmp/scripts" ]; then
    rm -rf "$scripts_tmp/scripts/tests" "$WORKER_DIR/discussion-scripts.new" "$WORKER_DIR/discussion-scripts.old"
    cp -R "$scripts_tmp/scripts" "$WORKER_DIR/discussion-scripts.new"
    chown -R root:root "$WORKER_DIR/discussion-scripts.new"
    chmod -R u=rwX,go=rX "$WORKER_DIR/discussion-scripts.new"
    [ -d "$WORKER_DIR/discussion-scripts" ] && mv "$WORKER_DIR/discussion-scripts" "$WORKER_DIR/discussion-scripts.old"
    mv "$WORKER_DIR/discussion-scripts.new" "$WORKER_DIR/discussion-scripts"
    rm -rf "$WORKER_DIR/discussion-scripts.old"
    if [ -f "$WORKER_DIR/discussion-scripts/codex-review.sh" ]; then
      ok "讨论组终审入口只读副本已安装（$WORKER_DIR/discussion-scripts/）"
    else
      die "锁定的讨论组版本没有 scripts/codex-review.sh，安装失败"
    fi
  else
    die "无法从讨论组归档中取出 scripts/，安装失败"
  fi
  rm -rf "$scripts_tmp"
fi
install -o root -g root -m 644 "$STAGE/check-claude-hook.py" "$WORKER_DIR/check-claude-hook.py"
install -o root -g root -m 755 "$STAGE/agent-launch.sh" "$WORKER_DIR/agent-launch.sh"
# 部署记录的讨论组项目版本：执行器随心跳上报，并写入每个议题的后台动态；本次未同步讨论组项目时保留原记录
if [ -f "$STAGE/discussion-group.json" ]; then
  install -o root -g root -m 644 "$STAGE/discussion-group.json" "$WORKER_DIR/discussion-group.json"
fi
# 模型侧附加环境（代理、模型接口地址等）：首次部署创建空文件，之后保留管理员的修改；模型用户可读，不得写入令牌
if [ ! -f "$AGENT_ENV" ]; then
  cat > "$AGENT_ENV" <<'EOF'
# 讨论执行器模型进程的附加环境变量（每行 KEY=VALUE，不作为脚本执行）。
# sudo 会重置环境，模型会话需要的代理或接口配置写在这里，例如：
# HTTPS_PROXY=http://127.0.0.1:7890
# NO_PROXY=127.0.0.1,localhost
# 本文件对模型用户可读：不要写入 DISCUSS_WORKER_TOKEN 等站点凭据（启动器也会忽略这些变量）。
EOF
fi
chown root:root "$AGENT_ENV"
chmod 644 "$AGENT_ENV"
# 唯一 sudo 授权：只能切换为模型用户运行 root 所有的启动器，无权成为 root。
printf '%s ALL=(%s:%s) NOPASSWD: %s/agent-launch.sh\n' "$DISCUSS_WORKER_USER" "$DISCUSS_USER" "$DISCUSS_USER" "$WORKER_DIR" > "$STAGE/sudoers"
printf '%s ALL=(%s:%s) NOPASSWD: %s/agent-launch.sh\n' "$DISCUSS_WORKER_USER" "$DISCUSS_SEAT_USER" "$DISCUSS_SEAT_USER" "$WORKER_DIR" >> "$STAGE/sudoers"
visudo -cf "$STAGE/sudoers" >/dev/null || die "模型启动器 sudoers 校验失败"
install -o root -g root -m 440 "$STAGE/sudoers" "$SUDOERS"

token=$(sed -n 's/^DISCUSS_WORKER_TOKEN=//p' "$DEPLOY_DIR/.env" | tail -1)
[ -n "$token" ] || die "站点 .env 中缺少 DISCUSS_WORKER_TOKEN"
umask 077
cat > "$ENV_FILE.tmp" <<EOF
# 由 deploy.sh 生成，请勿手工修改（修改 deploy.env 后重新部署）
SOTA_API=http://127.0.0.1:3080
DISCUSS_WORKER_TOKEN=$token
DISCUSS_HOME=$DISCUSS_DIR
DISCUSS_AGENT_USER=$DISCUSS_USER
DISCUSS_SEAT_USER=$DISCUSS_SEAT_USER
WORKER_REQUIRE_UID_ISOLATION=1
WORKER_ENV_FILE=$ENV_FILE
WORKER_MODEL_CONFIG_DIR=/var/lib/ai-sota-models
EOF
if [ -n "$HOST_MODEL" ]; then
  echo "CLAUDE_HOST_MODEL=$HOST_MODEL" >> "$ENV_FILE.tmp"
  ok "讨论宿主会话模型：$HOST_MODEL"
else
  warn "讨论宿主会话模型未固定（deploy.env 的 DISCUSS_HOST_MODEL 为空），沿用 Claude Code 默认模型"
fi
# systemd 以 root 读取令牌，再切换为调度器；模型进程运行在另一 UID 下。
chown root:root "$ENV_FILE.tmp"
chmod 600 "$ENV_FILE.tmp"
mv "$ENV_FILE.tmp" "$ENV_FILE"
umask 022

cat > "$UNIT" <<EOF
# 由 deploy.sh 生成：AI 讨论组执行器（议题讨论）
[Unit]
Description=AI-SOTA discussion worker
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$DISCUSS_WORKER_USER
WorkingDirectory=$DISCUSS_DIR
EnvironmentFile=$ENV_FILE
Environment=HOME=$WHOME
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env python3 $WORKER_DIR/worker.py
Restart=always
RestartSec=30
KillMode=control-group
TimeoutStopSec=60
# 把服务 cgroup 委派给调度器账号：每个模型阶段运行在调度器创建的子 cgroup 中，结束后用 cgroup.kill 整组回收。
Delegate=yes
# 调度器需执行上面的限定 sudo；启动器在切换 UID 后为模型进程设置 no-new-privileges。
NoNewPrivileges=false
UMask=0007
ProtectProc=invisible
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
# needrestart：Ubuntu 24.04 起默认在升级后自动重启仍在使用旧库的服务（含每日自动升级），会打断进行中的阶段、使其从头重做。
# 这里让它不自动重启执行器（列入延后重启）；执行器空闲时自行检测旧库并退出、由 systemd 拉起加载新库（worker.py restart_reason）
NEEDRESTART_CONF=/etc/needrestart/conf.d/ai-sota-discuss.conf
if [ -d /etc/needrestart ]; then
  install -d -m 755 /etc/needrestart/conf.d
  cat > "$NEEDRESTART_CONF.tmp" <<'NR'
# 由 AI-SOTA deploy.sh 生成，请勿手工修改：升级后不自动重启讨论执行器，执行器空闲时自行重启加载新库
$nrconf{override_rc}{qr(^ai-sota-discuss\.service$)} = 0;
NR
  chmod 644 "$NEEDRESTART_CONF.tmp" && mv "$NEEDRESTART_CONF.tmp" "$NEEDRESTART_CONF"
  ok "needrestart 不再自动重启执行器（空闲时由执行器自行重启加载新库）"
fi
after_sum=$({ cat "$WORKER_DIR/worker.py" "$WORKER_DIR/model_capabilities.py" "$WORKER_DIR/council-seats.default.json" "$WORKER_DIR/claude-routes.default.json" "$WORKER_DIR/usage_collect.py" "$WORKER_DIR/agent-launch.sh" "$WORKER_DIR/check-claude-hook.py" "$ENV_FILE" "$UNIT" "$SUDOERS" /etc/ai-sota-routes.json || true; } | sha256sum | cut -c1-16)

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
busy="$WHOME/.ai-sota-worker/busy.json"
if ! systemctl is-active --quiet "$SERVICE"; then
  systemctl restart "$SERVICE"
  ok "执行器服务已启动"
elif [ "$previous_user" != "$DISCUSS_WORKER_USER" ]; then
  systemctl restart "$SERVICE"
  ok "已切换为独立调度器 UID，当前阶段重启后续做"
elif [ "$before_sum" != "$after_sum" ] || [ "$FORCE_RESTART" = "true" ]; then
  if [ -f "$busy" ] && [ "$FORCE_RESTART" != "true" ]; then
    warn "执行器正在讨论（$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("topic",""), d.get("stage",""))' "$busy" 2>/dev/null)），新版本将在它空闲时自动加载；立即重启可加 --restart-worker（当前阶段会从头重做）"
  else
    systemctl restart "$SERVICE"
    ok "执行器服务已重启（加载新版本）"
  fi
else
  ok "执行器服务运行中（无变化）"
fi
sleep 2
systemctl is-active --quiet "$SERVICE" || { journalctl -u "$SERVICE" -n 20 --no-pager || true; die "执行器服务未能保持运行，安装失败，见上方日志"; }

printf '\n  Claude Code 登录后（升级 CLI 后也建议），请在服务器执行一次真实自检（hook 改写与阶段会话插件停用），消耗两次短 Haiku 会话额度：\n'
printf '    sudo -H -u %s -- %s/agent-launch.sh /usr/bin/python3 %s/check-claude-hook.py\n' "$DISCUSS_USER" "$WORKER_DIR" "$WORKER_DIR"

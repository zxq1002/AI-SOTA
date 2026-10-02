#!/usr/bin/env bash
# 讨论组执行器的服务器端安装脚本：由 deploy.sh 上传后以 root 运行，不要手工执行
#
# 完成以下工作（均可重复执行）：
#   1. 安装基础依赖（git curl jq python3），创建专用低权限用户（默认 aidg，不加入 sudo、docker 组）；
#   2. 把本机上传的讨论组项目文件解压到讨论目录（保留服务器上已有的 debates/ 讨论产物）；
#   3. 安装或升级 Claude Code、Codex、Antigravity 与 claude-octopus 插件（AGENTS_UPDATE=false 时跳过安装与升级）；
#   4. 检查三家 CLI 的登录状态，未登录时给出登录步骤；
#   5. 安装执行器与 systemd 服务；执行器正在讨论时不强制重启，由它空闲时自行重启加载新版本。
#
# 环境变量（由 deploy.sh 传入）：
#   DISCUSS_USER  DISCUSS_DIR  DEPLOY_DIR  STAGE（上传文件所在目录）  AGENTS_UPDATE  FORCE_RESTART
set -euo pipefail

: "${DISCUSS_USER:?}" "${DISCUSS_DIR:?}" "${DEPLOY_DIR:?}" "${STAGE:?}"
AGENTS_UPDATE="${AGENTS_UPDATE:-true}"
FORCE_RESTART="${FORCE_RESTART:-false}"
WORKER_DIR=/opt/ai-sota-discuss
ENV_FILE=/etc/ai-sota-discuss.env
UNIT=/etc/systemd/system/ai-sota-discuss.service
SERVICE=ai-sota-discuss

ok()   { printf '  ✓ %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*"; }
die()  { printf '  ✗ %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "需要以 root 运行"

# ---------- 1. 依赖与用户 ----------
missing=()
for c in git curl jq python3; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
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
# 执行器以跳过权限确认的方式运行 Claude Code，处理的是站外提交的议题：用户不得拥有提权或 Docker 能力
for g in sudo wheel admin docker; do
  if id -nG "$DISCUSS_USER" | tr ' ' '\n' | grep -qx "$g"; then warn "用户 $DISCUSS_USER 属于 $g 组，建议移出：gpasswd -d $DISCUSS_USER $g"; fi
done

# ---------- 2. 讨论组项目 ----------
mkdir -p "$DISCUSS_DIR"
chown "$DISCUSS_USER:$DISCUSS_USER" "$DISCUSS_DIR"
chmod 750 "$DISCUSS_DIR"
if [ -f "$STAGE/repo.tar.gz" ]; then
  sudo -u "$DISCUSS_USER" tar -xzf - -C "$DISCUSS_DIR" < "$STAGE/repo.tar.gz"
  ok "讨论组项目已同步到 $DISCUSS_DIR（保留已有 debates/）"
fi
[ -f "$DISCUSS_DIR/CLAUDE.md" ] || warn "$DISCUSS_DIR 缺少 CLAUDE.md：执行器无法启动，请确认 DISCUSS_REPO_DIR 指向讨论组项目"

# ---------- 3、4. CLI 安装、升级与登录检查（以专用用户执行） ----------
sudo -u "$DISCUSS_USER" -H env AGENTS_UPDATE="$AGENTS_UPDATE" bash -s <<'AGENTS' || warn "CLI 检查未全部完成，见上方输出"
set -uo pipefail
export PATH="$HOME/.local/bin:$PATH"
ver() { command -v "$1" >/dev/null 2>&1 && "$1" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1; }
log=$(mktemp)
# 安装地址均为官方文档给出的安装脚本：
#   Claude Code  https://claude.ai/install.sh（原生安装，claude update 升级）
#   Codex        https://chatgpt.com/codex/install.sh（同一脚本也用于升级）
#   Antigravity  https://antigravity.google/cli/install.sh（agy update 升级）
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
  # claude-octopus 插件（讨论组规约要求 ≥ 11.9.2）
  if command -v claude >/dev/null 2>&1; then
    claude plugin marketplace list 2>/dev/null | grep -q nyldn-plugins \
      || claude plugin marketplace add https://github.com/nyldn/plugins.git >"$log" 2>&1 || echo "  ! 添加插件市场失败：$(tail -2 "$log" | tr '\n' ' ')"
    claude plugin marketplace update nyldn-plugins >"$log" 2>&1 || true
    if claude plugin list 2>/dev/null | grep -q 'octo@nyldn-plugins'; then
      claude plugin update octo@nyldn-plugins >"$log" 2>&1 || echo "  ! 插件升级失败：$(tail -2 "$log" | tr '\n' ' ')"
    else
      claude plugin install octo@nyldn-plugins >"$log" 2>&1 || echo "  ! 插件安装失败：$(tail -2 "$log" | tr '\n' ' ')"
    fi
  fi
else
  echo "  - 已跳过 CLI 安装与升级（--skip-agents 或 DISCUSS_AGENTS_UPDATE=false）"
fi

# 插件根目录：升级后让 ~/.claude-octopus/plugin 指向最新版本（讨论组规约中的修正方法）
latest=$(ls -d "$HOME"/.claude/plugins/cache/nyldn-plugins/octo/*/ 2>/dev/null | sort -V | tail -1)
if [ -n "$latest" ]; then
  if [ -f "$latest/scripts/helpers/ensure-plugin-root.sh" ]; then
    CLAUDE_PLUGIN_ROOT="${latest%/}" bash "$latest/scripts/helpers/ensure-plugin-root.sh" >/dev/null 2>&1 || echo "  ! 插件根目录修正失败：新会话启动时插件钩子会再次修正"
  fi
  echo "  ✓ claude-octopus $(basename "$latest")"
else
  echo "  ! 未安装 claude-octopus 插件"
fi

# 登录状态
need=()
if command -v claude >/dev/null 2>&1; then
  if claude auth status --json 2>/dev/null | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("loggedIn") else 1)' 2>/dev/null; then
    echo "  ✓ Claude Code 已登录"
  else need+=("claude"); fi
else need+=("claude"); fi
if command -v codex >/dev/null 2>&1 && codex login status >/dev/null 2>&1; then echo "  ✓ Codex 已登录"; else need+=("codex"); fi
command -v agy >/dev/null 2>&1 || need+=("agy")
echo "  - Antigravity 登录状态无法自动检测：执行器每个阶段前运行讨论组额度检查时会探测一次"
if [ ${#need[@]} -gt 0 ]; then
  echo "NEED_LOGIN ${need[*]}"
fi
rm -f "$log"
AGENTS

# ---------- 5. 执行器与服务 ----------
before_sum=$({ cat "$WORKER_DIR/worker.py" "$ENV_FILE" "$UNIT" 2>/dev/null || true; } | sha256sum | cut -c1-16)
install -d -m 755 "$WORKER_DIR"
install -m 644 "$STAGE/worker.py" "$WORKER_DIR/worker.py"

token=$(sed -n 's/^DISCUSS_WORKER_TOKEN=//p' "$DEPLOY_DIR/.env" | tail -1)
[ -n "$token" ] || die "站点 .env 中缺少 DISCUSS_WORKER_TOKEN"
umask 077
cat > "$ENV_FILE.tmp" <<EOF
# 由 deploy.sh 生成，请勿手工修改（修改 deploy.env 后重新部署）
SOTA_API=http://127.0.0.1:3080
DISCUSS_WORKER_TOKEN=$token
DISCUSS_HOME=$DISCUSS_DIR
WORKER_ENV_FILE=$ENV_FILE
EOF
# systemd 以 root 读取 EnvironmentFile 后再切换用户：执行器用户（以及它启动的 claude 会话）无法直接读取该文件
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
User=$DISCUSS_USER
WorkingDirectory=$DISCUSS_DIR
EnvironmentFile=$ENV_FILE
Environment=HOME=$UHOME
Environment=PATH=$UHOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env python3 $WORKER_DIR/worker.py
Restart=always
RestartSec=30
KillMode=control-group
TimeoutStopSec=60
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
after_sum=$(cat "$WORKER_DIR/worker.py" "$ENV_FILE" "$UNIT" | sha256sum | cut -c1-16)

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1
busy="$UHOME/.ai-sota-worker/busy.json"
if ! systemctl is-active --quiet "$SERVICE"; then
  systemctl restart "$SERVICE"
  ok "执行器服务已启动"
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
systemctl is-active --quiet "$SERVICE" || { journalctl -u "$SERVICE" -n 20 --no-pager || true; warn "执行器服务未能保持运行，见上方日志"; }

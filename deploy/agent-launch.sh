#!/usr/bin/env bash
# 由 root 安装，sudoers 仅允许调度器以模型用户身份执行本文件。
# 不保留调度器环境；模型会话及其后代不得通过 setuid 程序提权。
# 用法：agent-launch.sh [--cgroup <名称>] <命令> [参数...]
set -euo pipefail
unset DISCUSS_WORKER_TOKEN SOTA_API WORKER_ENV_FILE EXA_API_KEY SERPER_API_KEY BRAVE_SEARCH_API_KEY TAVILY_API_KEY SOTA_RESEARCH_URL SOTA_RESEARCH_TOKEN_FILE
export PATH="$HOME/.local/bin:$HOME/.opencode/bin:/usr/local/bin:/usr/bin:/bin"
if [ "${1:-}" = "--cgroup" ]; then
  # 调度器为每次运行分配独立 cgroup，结束时整组回收；若 sudo 的 PAM 会话把进程移出该 cgroup，则拒绝运行
  expected="$2"
  shift 2
  current=$(sed -n 's/^0:://p' /proc/self/cgroup)
  [ "${current##*/}" = "$expected" ] || { echo "agent-launch: 模型进程不在调度器分配的 cgroup 中（当前 $current）" >&2; exit 125; }
fi

# 独立席位不继承宿主环境或项目配置。凭据只通过调度器的 stdin 管道传入。
if [ "${1:-}" = "--trusted-council-seat" ]; then
  [ "$#" -eq 1 ] || exit 125
  cd "$HOME"
  exec /usr/bin/setpriv --no-new-privs /usr/bin/python3 -c '
import json, os, re, sys
job = json.load(sys.stdin)
if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", job["endpoint"]):
    sys.exit(125)
env = {"HOME": os.environ["HOME"], "PATH": os.environ["PATH"],
       "ANTHROPIC_BASE_URL": job["endpoint"], "ANTHROPIC_API_KEY": job["token"],
       "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
# 只接收调度器按已登记路由选择的数字预算，不恢复宿主环境继承。
for key, bounds in {"CLAUDE_CODE_AUTO_COMPACT_WINDOW": (100000, 1000000),
                    "CLAUDE_CODE_MAX_OUTPUT_TOKENS": (1024, 128000)}.items():
    value = (job.get("runtimeEnv") or {}).get(key)
    if value is not None:
        if not isinstance(value, str) or not value.isascii() or not value.isdecimal() or not bounds[0] <= int(value) <= bounds[1]:
            sys.exit(125)
        env[key] = value
cli = os.path.join(env["HOME"], ".local", "bin", "claude")
args = [cli, "--safe-mode", "--print", "--output-format", "json", "--no-session-persistence",
        "--setting-sources", "", "--tools", "", "--model", job["model"]]
if job.get("effort"):
    args.extend(["--effort", job["effort"]])
# 完全消费 worker 管道后，经独立描述符提供不可信提示文本。
import tempfile
with tempfile.TemporaryFile() as prompt:
    prompt.write(job["prompt"].encode("utf-8"))
    prompt.seek(0)
    os.dup2(prompt.fileno(), 0)
    os.execve(cli, args, env)
'
fi

# 普通命令两分钟；长任务由调用方或阶段 hook 指定更长超时（上限须晚于讨论组入口 council-run.sh 的 8100 秒），关闭自动后台任务。
export BASH_DEFAULT_TIMEOUT_MS=120000 BASH_MAX_TIMEOUT_MS=9000000 CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
umask 007

# 模型侧附加环境（代理、模型接口地址等）：root 维护的独立文件，不含站点令牌；按行读取 KEY=VALUE，不作为脚本执行
AGENT_ENV_FILE=/etc/ai-sota-discuss-agent.env
if [ -f "$AGENT_ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    if [ "$key" = "$line" ] || ! [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      echo "agent-launch: 忽略 $AGENT_ENV_FILE 中的非法行" >&2
      continue
    fi
    case "$key" in
      DISCUSS_WORKER_TOKEN|SOTA_API|WORKER_ENV_FILE|EXA_API_KEY|SERPER_API_KEY|BRAVE_SEARCH_API_KEY|TAVILY_API_KEY|SOTA_RESEARCH_URL|SOTA_RESEARCH_TOKEN_FILE|PATH|HOME|USER|LOGNAME)
        echo "agent-launch: 忽略受保护的变量 $key" >&2
        continue ;;
    esac
    if [ "${#val}" -ge 2 ] && { [[ "$val" == \"*\" ]] || [[ "$val" == \'*\' ]]; }; then
      val="${val:1:${#val}-2}"
    fi
    export "$key=$val"
  done < "$AGENT_ENV_FILE"
fi

exec /usr/bin/setpriv --no-new-privs -- "$@"

#!/usr/bin/env bash
# 由 root 安装，sudoers 仅允许调度器以模型用户身份执行本文件。
# 不保留调度器环境；模型会话及其后代不得通过 setuid 程序提权。
set -euo pipefail
unset DISCUSS_WORKER_TOKEN SOTA_API WORKER_ENV_FILE
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
export BASH_DEFAULT_TIMEOUT_MS=7200000 BASH_MAX_TIMEOUT_MS=7200000
if [ "${1:-}" = "--session-file" ]; then
  pid_file="$2"
  shift 2
  # sudo 可能创建监控进程：显式建立独立模型进程组，把组 ID 返回给调度器。
  exec /usr/bin/setpriv --no-new-privs -- /usr/bin/setsid --wait /bin/bash -c \
    'umask 007; printf "%s\n" "$$" > "$1"; shift; exec "$@"' -- "$pid_file" "$@"
fi
exec /usr/bin/setpriv --no-new-privs -- "$@"

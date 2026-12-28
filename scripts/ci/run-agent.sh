#!/usr/bin/env bash
# 三家订阅 CLI 的统一无头适配脚本。
#
# 用法：
#   run-agent.sh <codex|antigravity|opencode> <builder|reviewer> <prompt_file> <workdir> <output_file>
#
# 约定：
# - 只允许官方订阅登录态；启动前强制清除按量 API Key 与 GitHub 令牌，禁止静默回退；
# - Reviewer 以只读模式运行，Builder 在受限工作副本内产出补丁；
# - 退出码：0 成功；10 AUTH_EXPIRED 登录态过期；11 QUOTA_EXHAUSTED 订阅限流/额度耗尽；其他为执行异常。
#
# 可覆盖的模型环境变量（默认使用各 CLI 自身订阅默认模型）：
#   TRI_AGENT_CODEX_MODEL
#   TRI_AGENT_CODEX_EFFORT（未设置时沿用 Codex CLI 的配置和默认行为）
#   TRI_AGENT_AGY_MODEL
#   TRI_AGENT_AGY_EFFORT
#   TRI_AGENT_OPENCODE_MODEL（必须是 opencode-go/ 前缀的 Go 订阅模型）
set -uo pipefail

AGENT="${1:-}"
ROLE="${2:-}"
PROMPT="${3:-}"
WORKDIR="${4:-}"
OUT="${5:-}"
ORIG_ARGS=("$@")
BUILDER_TEST_STAGE=""
BUILDER_TEST_PHASE=""
BUILDER_TEST_RUN_ID=""
BUILDER_TEST_RUN_ATTEMPT=""
BUILDER_TEST_STATS_OUT=""
BUILDER_TEST_REQUIRE_ADMISSION=0

if [ -z "$AGENT" ] || [ -z "$ROLE" ] || [ -z "$PROMPT" ] || [ -z "$WORKDIR" ] || [ -z "$OUT" ]; then
  echo "用法：run-agent.sh <codex|antigravity|opencode> <builder|reviewer> <prompt_file> <workdir> <output_file> [可选自测会话参数]" >&2
  exit 2
fi
shift 5
while [ "$#" -gt 0 ]; do
  case "$1" in
    --builder-test-stage)
      [ "$#" -ge 2 ] || { echo "缺少参数值：${1}" >&2; exit 2; }
      BUILDER_TEST_STAGE="$2"
      shift 2
      ;;
    --builder-test-phase)
      [ "$#" -ge 2 ] || { echo "缺少参数值：${1}" >&2; exit 2; }
      BUILDER_TEST_PHASE="$2"
      shift 2
      ;;
    --builder-test-run-id)
      [ "$#" -ge 2 ] || { echo "缺少参数值：${1}" >&2; exit 2; }
      BUILDER_TEST_RUN_ID="$2"
      shift 2
      ;;
    --builder-test-run-attempt)
      [ "$#" -ge 2 ] || { echo "缺少参数值：${1}" >&2; exit 2; }
      BUILDER_TEST_RUN_ATTEMPT="$2"
      shift 2
      ;;
    --builder-test-stats-out)
      [ "$#" -ge 2 ] || { echo "缺少参数值：${1}" >&2; exit 2; }
      BUILDER_TEST_STATS_OUT="$2"
      shift 2
      ;;
    --builder-test-require-admission)
      BUILDER_TEST_REQUIRE_ADMISSION=1
      shift
      ;;
    *)
      echo "未知参数：${1}" >&2
      exit 2
      ;;
  esac
done
case "$AGENT" in codex|antigravity|opencode) ;; *) echo "未知 Agent：${AGENT}" >&2; exit 2 ;; esac
case "$ROLE" in builder|reviewer) ;; *) echo "未知角色：${ROLE}" >&2; exit 2 ;; esac
[ -f "$PROMPT" ] || { echo "提示词不存在：$PROMPT" >&2; exit 2; }
[ -d "$WORKDIR" ] || { echo "工作目录不存在：$WORKDIR" >&2; exit 2; }

case "$AGENT" in
  codex) BIN=codex ;;
  antigravity) BIN=agy ;;
  opencode) BIN=opencode ;;
esac
if [ "${TRI_AGENT_MANAGED_CLI:-}" = 1 ]; then
  # 安装器管理的 Runner 从专用目录取 CLI，避免被工作站通用目录或系统 PATH 覆盖。
  case "$AGENT" in
    antigravity) BIN="$HOME/.local/bin/agy" ;;
    *) BIN="$HOME/.local/tri-agent/agents/node_modules/.bin/$BIN" ;;
  esac
else
  export PATH="${HOME:-}/.local/bin:${HOME:-}/.opencode/bin:$PATH"
fi
command -v "$BIN" >/dev/null 2>&1 || { echo "未安装 CLI：${AGENT}（期望命令 ${BIN}）" >&2; exit 1; }

# 单次调用硬超时：用独立进程组启动，超时后整组终止，避免一家卡住另一家。
if [ -n "${TRI_AGENT_TIMEOUT_SECONDS:-}" ] && [ "$TRI_AGENT_TIMEOUT_SECONDS" != "0" ] && [ -z "${TRI_AGENT_TIMEOUT_WRAPPED:-}" ]; then
  export TRI_AGENT_TIMEOUT_WRAPPED=1
  exec python3 -c '
import os, signal, subprocess, sys
timeout = float(os.environ["TRI_AGENT_TIMEOUT_SECONDS"])
p = subprocess.Popen(["bash", *sys.argv[1:]], start_new_session=True)
try:
    sys.exit(p.wait(timeout=timeout))
except subprocess.TimeoutExpired:
    try:
        os.killpg(os.getpgid(p.pid), signal.SIGKILL)
    except Exception:
        pass
    try:
        p.wait(timeout=5)
    except Exception:
        pass
    sys.exit(124)
' "$0" "${ORIG_ARGS[@]}"
fi

# 仅允许订阅凭据：清除按量 API 与 GitHub 令牌，避免 CLI 静默回退到按量计费或越权写入。
unset OPENAI_API_KEY OPENAI_API_BASE OPENAI_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_BASE_URL \
      GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS OPENROUTER_API_KEY \
      GITHUB_TOKEN GH_TOKEN 2>/dev/null || true
export NO_COLOR=1
export CI=1
export TERM=dumb
export GIT_TERMINAL_PROMPT=0

LOG="${OUT}.log"
mkdir -p "$(dirname "$OUT")"
: > "$LOG"

print_log_excerpt() {
  local max_lines="$1"
  if [ ! -f "$LOG" ]; then
    echo "日志不存在：${LOG}" >&2
    return 0
  fi
  local bytes lines
  bytes=$(wc -c < "$LOG" 2>/dev/null | tr -d '[:space:]')
  lines=$(wc -l < "$LOG" 2>/dev/null | tr -d '[:space:]')
  echo "日志：${LOG}（${lines:-0} 行，${bytes:-0} 字节），末尾 ${max_lines} 行：" >&2
  tail -n "$max_lines" "$LOG" >&2 || true
}

resolve_builder_test_session_script() {
  local script_dir session_script=""
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "${script_dir}/builder-test-session.py" ]; then
    session_script="${script_dir}/builder-test-session.py"
  elif [ -f "${script_dir}/scripts/ci/builder-test-session.py" ]; then
    session_script="${script_dir}/scripts/ci/builder-test-session.py"
  fi
  if [ -n "$session_script" ]; then
    printf '%s' "$session_script"
    return 0
  fi
  return 1
}

ADMISSION_SELF_ABORTED=0
ADMISSION_TRACK_FILE=""
TEMP_ADMISSION_STATS=""
if [ "$ROLE" = "builder" ] && [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ]; then
  if [ -n "$BUILDER_TEST_STATS_OUT" ]; then
    ADMISSION_TRACK_FILE="$BUILDER_TEST_STATS_OUT"
  else
    TEMP_ADMISSION_STATS="$(mktemp "${RUNNER_TEMP:-/tmp}/tri-admission-stats.XXXXXX" 2>/dev/null || mktemp)"
    ADMISSION_TRACK_FILE="$TEMP_ADMISSION_STATS"
  fi
fi

cleanup_temp_admission_stats() {
  if [ -n "${TEMP_ADMISSION_STATS:-}" ]; then
    rm -f "$TEMP_ADMISSION_STATS" 2>/dev/null || true
  fi
}

write_self_admission_abort() {
  local reason="$1"
  local target="${BUILDER_TEST_STATS_OUT:-}"
  [ -n "$target" ] || return 0
  local stage="${BUILDER_TEST_STAGE:-}"
  local phase="${BUILDER_TEST_PHASE:-}"
  [[ "$stage" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || stage=""
  [[ "$phase" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || phase=""
  printf '{"schema":1,"stage":"%s","phase":"%s","status":"fallback_plain","fallback_reason":"%s","admission_aborted":true}\n' "$stage" "$phase" "$reason" > "$target" 2>/dev/null || true
}

admission_aborted_confirmed() {
  [ "$ROLE" = "builder" ] || return 1
  [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] || return 1
  [ -n "$ADMISSION_TRACK_FILE" ] && [ -f "$ADMISSION_TRACK_FILE" ] || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1], encoding="utf-8")); sys.exit(0 if isinstance(d, dict) and d.get("status") == "fallback_plain" and d.get("admission_aborted") is True else 1)' "$ADMISSION_TRACK_FILE" 2>/dev/null
}

builder_test_session_params_ready() {
  [ "$ROLE" = "builder" ] || return 1
  [ "$BUILDER_TEST_PHASE" = "code" ] || return 1
  [ "$BUILDER_TEST_STAGE" = "build" ] || [ "$BUILDER_TEST_STAGE" = "revise" ] || [ "$BUILDER_TEST_STAGE" = "ci-fix" ] || return 1
  [[ "$BUILDER_TEST_RUN_ID" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$BUILDER_TEST_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]] || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  return 0
}

builder_test_session_ready() {
  builder_test_session_params_ready || return 1
  [ -S "/run/ai-sota-test/control.sock" ] || return 1
  [ -f "/usr/local/lib/ai-sota-test/mcp.py" ] || return 1
  return 0
}

run_codex() {
  local sandbox="read-only"
  [ "$ROLE" = "builder" ] && sandbox="workspace-write"
  local cmd=("$BIN" exec --sandbox "$sandbox" --skip-git-repo-check --color never -C "$WORKDIR")
  if [ -n "${TRI_AGENT_CODEX_MODEL:-}" ]; then cmd+=(-m "$TRI_AGENT_CODEX_MODEL"); fi
  if [ -n "${TRI_AGENT_CODEX_EFFORT:-}" ]; then
    # 与 install-runner.sh 的 Codex 档位格式保持一致。
    local effort_pattern='^[a-z][a-z0-9_-]{0,31}$'
    if [[ "$TRI_AGENT_CODEX_EFFORT" == default || ! "$TRI_AGENT_CODEX_EFFORT" =~ $effort_pattern ]]; then
      printf 'error: Codex 思考等级配置无效\n' > "$LOG"
      return 2
    fi
    cmd+=(-c "model_reasoning_effort=\"${TRI_AGENT_CODEX_EFFORT}\"")
  fi
  cmd+=(-o "$OUT" -)
  if [ "$ROLE" = "builder" ]; then
    local session_script
    session_script="$(resolve_builder_test_session_script)"
    if [ -n "$session_script" ] && { builder_test_session_ready || { [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && builder_test_session_params_ready; }; }; then
      (
        stats_args=()
        if [ -n "$BUILDER_TEST_STATS_OUT" ]; then
          stats_args=(--stats-out "$BUILDER_TEST_STATS_OUT")
        elif [ -n "$ADMISSION_TRACK_FILE" ]; then
          stats_args=(--stats-out "$ADMISSION_TRACK_FILE")
        fi
        require_args=()
        [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && require_args=(--require-admission)
        cd "$WORKDIR" && python3 -I "$session_script" --cli codex \
          --stage "$BUILDER_TEST_STAGE" \
          --phase "$BUILDER_TEST_PHASE" \
          --run-id "$BUILDER_TEST_RUN_ID" \
          --run-attempt "$BUILDER_TEST_RUN_ATTEMPT" \
          --workdir "$WORKDIR" \
          --out "$OUT" \
          --log "$LOG" \
          --runner-temp "${RUNNER_TEMP:-}" \
          --stdin-file "$PROMPT" \
          ${stats_args[@]+"${stats_args[@]}"} \
          ${require_args[@]+"${require_args[@]}"} \
          -- "${cmd[@]}"
      )
      return $?
    fi
    if [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ]; then
      ADMISSION_SELF_ABORTED=1
      if [ -z "$session_script" ]; then
        write_self_admission_abort "missing_session_script"
      else
        write_self_admission_abort "invalid_session_params"
      fi
      echo "::error::BUILDER_TEST_ADMISSION_FAILED：严格准入模式下缺少受控自测会话脚本或必要运行参数，已阻止启动 Builder（codex）" >&2
      return 12
    fi
  fi
  ( cd "$WORKDIR" && "${cmd[@]}" < "$PROMPT" > "$LOG" 2>&1 )
}

run_agy() {
  # 代码阶段 Builder 在受控入口就绪时改走 agy acp 会话路径（会话级 mcpServers 与程序化权限审批，
  # 由 builder-test-session.py 以隔离临时 HOME 启动并仅放行工作区编辑与 ai-sota-test/builder_test）；
  # 其余角色、非代码阶段或入口未就绪/握手被拒时回退原 --print/stream-json 路径。
  if [ "$ROLE" = "builder" ]; then
    local session_script
    session_script="$(resolve_builder_test_session_script)"
    if [ -n "$session_script" ] && { builder_test_session_ready || { [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && builder_test_session_params_ready; }; }; then
      (
        stats_args=()
        if [ -n "$BUILDER_TEST_STATS_OUT" ]; then
          stats_args=(--stats-out "$BUILDER_TEST_STATS_OUT")
        elif [ -n "$ADMISSION_TRACK_FILE" ]; then
          stats_args=(--stats-out "$ADMISSION_TRACK_FILE")
        fi
        require_args=()
        [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && require_args=(--require-admission)
        cd "$WORKDIR" && python3 -I "$session_script" --cli antigravity \
          --stage "$BUILDER_TEST_STAGE" \
          --phase "$BUILDER_TEST_PHASE" \
          --run-id "$BUILDER_TEST_RUN_ID" \
          --run-attempt "$BUILDER_TEST_RUN_ATTEMPT" \
          --workdir "$WORKDIR" \
          --out "$OUT" \
          --log "$LOG" \
          --runner-temp "${RUNNER_TEMP:-}" \
          --stdin-file "$PROMPT" \
          ${stats_args[@]+"${stats_args[@]}"} \
          ${require_args[@]+"${require_args[@]}"} \
          -- "$BIN"
      )
      return $?
    fi
    if [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ]; then
      ADMISSION_SELF_ABORTED=1
      if [ -z "$session_script" ]; then
        write_self_admission_abort "missing_session_script"
      else
        write_self_admission_abort "invalid_session_params"
      fi
      echo "::error::BUILDER_TEST_ADMISSION_FAILED：严格准入模式下缺少受控自测会话脚本或必要运行参数，已阻止启动 Builder（antigravity）" >&2
      return 12
    fi
  fi
  local mode="plan"
  [ "$ROLE" = "builder" ] && mode="accept-edits"
  # agy 的 -p/--print 接收单个参数；大提示词会触发 Linux 单参数上限（MAX_ARG_STRLEN）。
  # 使用 stream-json stdin 传提示词，并解析 result.response 作为最终输出。
  local cmd=("$BIN" --print= --input-format stream-json --output-format stream-json --mode "$mode" --sandbox)
  if [ "$ROLE" = "reviewer" ]; then
    # 无头 Reviewer 无法交互确认命令；仅授予提示词约定的只读命令，写操作仍由 plan + sandbox 阻断。
    cmd+=(--settings '{"permissions":{"allow":["command(git diff)","command(git status)","command(git log)","command(git show)","command(git rev-parse)","command(rg)"]}}')
  fi
  if [ -n "${TRI_AGENT_AGY_MODEL:-}" ]; then cmd+=(--model "$TRI_AGENT_AGY_MODEL"); fi
  if [ -n "${TRI_AGENT_AGY_EFFORT:-}" ]; then cmd+=(--effort "$TRI_AGENT_AGY_EFFORT"); fi
  # 不启用 --dangerously-skip-permissions：Builder 依赖 accept-edits，Reviewer 依赖 sandbox + plan + 只读命令白名单。
  python3 - "$WORKDIR" "$PROMPT" "$OUT" "$LOG" "${cmd[@]}" <<'PY'
import json
import subprocess
import sys
import tempfile

workdir, prompt_path, out_path, log_path, *cmd = sys.argv[1:]
with open(prompt_path, encoding='utf-8') as fh:
    prompt = fh.read()
response = None
status = None
error = ''
# 匿名临时文件承载大提示词作为 stdin，避免同步写管道与 stdout/stderr 并发输出产生双管道死锁。
with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as stdin_fh:
    stdin_fh.write(json.dumps({'event': 'user', 'message': {'content': prompt}}, ensure_ascii=False) + '\n')
    stdin_fh.flush()
    stdin_fh.seek(0)
    proc = subprocess.Popen(
        cmd,
        cwd=workdir,
        stdin=stdin_fh,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding='utf-8',
        errors='replace',
    )
    with open(log_path, 'w', encoding='utf-8') as log:
        for line in proc.stdout:
            log.write(line)
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict) or event.get('event') != 'result':
                continue
            result = event.get('result')
            if not isinstance(result, dict):
                continue
            status = result.get('status')
            response = result.get('response')
            err = result.get('error')
            error = err if isinstance(err, str) else (json.dumps(err, ensure_ascii=False) if err else '')
    code = proc.wait()
if code == 0 and status == 'SUCCESS' and isinstance(response, str):
    with open(out_path, 'w', encoding='utf-8') as fh:
        fh.write(response)
    sys.exit(0)
if error:
    print(error, file=sys.stderr)
sys.exit(code if code else 1)
PY
}

run_opencode() {
  local model="${TRI_AGENT_OPENCODE_MODEL:-opencode-go/kimi-k3}"
  case "$model" in
    opencode-go/*) ;;
    *) echo "OpenCode 只允许 Go 订阅模型（opencode-go/ 前缀），当前为：$model" >&2; return 1 ;;
  esac
  local agent="plan"
  [ "$ROLE" = "builder" ] && agent="build"
  local prompt_text
  prompt_text="$(cat "$PROMPT")"
  local cmd=("$BIN" run --model "$model" --agent "$agent" --format default)
  # 只有 Builder 自动批准编辑；Reviewer 使用 plan Agent 且不加 --auto，避免写计划文件或执行变更命令。
  [ "$ROLE" = "builder" ] && cmd+=(--auto)
  cmd+=("$prompt_text")
  local config
  if [ "$ROLE" = "builder" ]; then
    # Builder 彻底关闭 shell（仓库测试/自检由隔离 CI 或受控本地 MCP 执行），仅使用内置文件工具编辑受外部目录限制的工作副本。
    config='{"$schema":"https://opencode.ai/config.json","permissions":[{"action":"external_directory","resource":"*","effect":"deny"},{"action":"webfetch","resource":"*","effect":"deny"},{"action":"websearch","resource":"*","effect":"deny"},{"action":"shell","resource":"*","effect":"deny"}]}'
    local session_script
    session_script="$(resolve_builder_test_session_script)"
    if [ -n "$session_script" ] && { builder_test_session_ready || { [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && builder_test_session_params_ready; }; }; then
      (
        stats_args=()
        if [ -n "$BUILDER_TEST_STATS_OUT" ]; then
          stats_args=(--stats-out "$BUILDER_TEST_STATS_OUT")
        elif [ -n "$ADMISSION_TRACK_FILE" ]; then
          stats_args=(--stats-out "$ADMISSION_TRACK_FILE")
        fi
        require_args=()
        [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ] && require_args=(--require-admission)
        cd "$WORKDIR" && python3 -I "$session_script" --cli opencode \
          --stage "$BUILDER_TEST_STAGE" \
          --phase "$BUILDER_TEST_PHASE" \
          --run-id "$BUILDER_TEST_RUN_ID" \
          --run-attempt "$BUILDER_TEST_RUN_ATTEMPT" \
          --workdir "$WORKDIR" \
          --out "$OUT" \
          --log "$LOG" \
          --runner-temp "${RUNNER_TEMP:-}" \
          ${stats_args[@]+"${stats_args[@]}"} \
          ${require_args[@]+"${require_args[@]}"} \
          -- "${cmd[@]}"
      )
      return $?
    fi
    if [ "$BUILDER_TEST_REQUIRE_ADMISSION" = "1" ]; then
      ADMISSION_SELF_ABORTED=1
      if [ -z "$session_script" ]; then
        write_self_admission_abort "missing_session_script"
      else
        write_self_admission_abort "invalid_session_params"
      fi
      echo "::error::BUILDER_TEST_ADMISSION_FAILED：严格准入模式下缺少受控自测会话脚本或必要运行参数，已阻止启动 Builder（opencode）" >&2
      return 12
    fi
  else
    # Reviewer 禁止编辑与外部目录，只允许只读 git/rg 命令。
    config='{"$schema":"https://opencode.ai/config.json","permissions":[{"action":"external_directory","resource":"*","effect":"deny"},{"action":"edit","resource":"*","effect":"deny"},{"action":"webfetch","resource":"*","effect":"deny"},{"action":"websearch","resource":"*","effect":"deny"},{"action":"shell","resource":"*","effect":"deny"},{"action":"shell","resource":"git diff *","effect":"allow"},{"action":"shell","resource":"git status *","effect":"allow"},{"action":"shell","resource":"git log *","effect":"allow"},{"action":"shell","resource":"git show *","effect":"allow"},{"action":"shell","resource":"rg *","effect":"allow"}]}'
  fi
  ( cd "$WORKDIR" && OPENCODE_CONFIG_CONTENT="$config" "${cmd[@]}" </dev/null > "$OUT" 2> "$LOG" )
}

case "$AGENT" in
  codex) run_codex ;;
  antigravity) run_agy ;;
  opencode) run_opencode ;;
esac
code=$?

if [ "$code" -ne 0 ]; then
  # 桥接层已规范化的 ACP 认证/限流退出码直接沿用，严格准入仅在确认主动阻断时归类为 12 准入失败。
  if [ "$code" -eq 10 ]; then
    cleanup_temp_admission_stats
    echo "AUTH_EXPIRED：${AGENT} 订阅登录态已失效，请在工作站重新登录后重试" >&2
    exit 10
  fi
  if [ "$code" -eq 11 ]; then
    cleanup_temp_admission_stats
    echo "QUOTA_EXHAUSTED：${AGENT} 订阅窗口限流或额度耗尽，请等待恢复后重试" >&2
    exit 11
  fi
  if [ "$code" -eq 12 ] && { [ "$ADMISSION_SELF_ABORTED" = "1" ] || admission_aborted_confirmed; }; then
    cleanup_temp_admission_stats
    echo "BUILDER_TEST_ADMISSION_FAILED：${AGENT} 受控自测准入未放行，已阻止启动 Builder（日志：${LOG}）" >&2
    exit 12
  fi
  cleanup_temp_admission_stats
  if [ "$AGENT" = codex ]; then
    # Codex 的日志还包含工具输出和所读源码，只用末条 CLI 错误诊断分类。
    combined="$(grep -Ei '^(error:|not logged in([[:space:].]|$))' "$LOG" | tail -n 1 || true)"
  elif [ "$AGENT" = antigravity ]; then
    # Antigravity 的 stream-json 日志包含工具输出与所读源码，只提取 result/error 事件及非 JSON 诊断行；
    # ACP 会话桥接的 acp_error 事件已按退出码 10/11/1 规范化，不在此二次按 stderr 内容改写分类。
    combined="$(python3 - "$LOG" <<'PY'
import json
import sys

diags = []
try:
    with open(sys.argv[1], encoding='utf-8', errors='replace') as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                diags.append(line)
                continue
            if not isinstance(event, dict):
                continue
            kind = event.get('event')
            if kind == 'result':
                result = event.get('result')
                if isinstance(result, dict) and result.get('error'):
                    err = result['error']
                    diags.append(err if isinstance(err, str) else json.dumps(err, ensure_ascii=False))
            elif kind == 'error':
                err = event.get('error') or event.get('message')
                if err:
                    diags.append(err if isinstance(err, str) else json.dumps(err, ensure_ascii=False))
except OSError:
    pass
print('\n'.join(diags))
PY
    )"
  else
    combined="$(printf '%s\n%s' "$(cat "$LOG" 2>/dev/null || true)" "$(cat "$OUT" 2>/dev/null || true)")"
  fi
  if printf '%s' "$combined" | grep -Eiq 'not logged in|please (log ?in|login)|sign ?in|authentication failed|authentication required|unauthorized|invalid credentials|token[^\n]*expired|expired[^\n]*token|auth(entication)? expired|401'; then
    echo "AUTH_EXPIRED：${AGENT} 订阅登录态已失效，请在工作站重新登录后重试" >&2
    exit 10
  fi
  # 显式权限拒绝优先于额度关键词，避免将 403/permission denied 误判为可自动重试的 QUOTA_EXHAUSTED。
  if ! printf '%s' "$combined" | grep -Eiq '(^|[^[:alnum:]_])403([^[:alnum:]_]|$)|forbidden|permission denied|access denied|insufficient permissions|not authorized|account suspended|organization restricted|policy violation'; then
    if printf '%s' "$combined" | grep -Eiq 'quota[ _-]?(exceeded|exhausted|depleted|reached|limit|full)|insufficient[ _-]+(quota|credits?)|(exceeded|exhausted|out of|hit|reached)([[:space:]]+[[:alnum:]_'"'"'-]+){0,3}[[:space:]]+(quota|credits?|usage[ _-]?limit|rate[ _-]?limit|limit)|rate[ _-]?limit|usage[ _-]?limit|limit[ _-]?reached|too many requests|(^|[^[:alnum:]_])429([^[:alnum:]_]|$)|resource[_ ]exhausted'; then
      echo "QUOTA_EXHAUSTED：${AGENT} 订阅窗口限流或额度耗尽，请等待恢复后重试" >&2
      exit 11
    fi
  fi
  echo "${AGENT}（${BIN}）执行失败（退出码 ${code}），日志：${LOG}" >&2
  print_log_excerpt 120
  exit "$code"
fi

cleanup_temp_admission_stats

if [ ! -s "$OUT" ]; then
  echo "EMPTY_OUTPUT：${AGENT}（${BIN}）退出码 0 但未产生最终输出（输出文件为空或不存在：${OUT}），日志：${LOG}" >&2
  print_log_excerpt 120
  exit 1
fi
echo "${AGENT}（${ROLE}）执行完成：${OUT}"

#!/usr/bin/env python3
"""真实 Claude Code 兼容性自检（使用已登录账号，消耗两次短会话额度）。

1. hook 改写：隔离全部设置来源，确认执行器的 PreToolUse hook 改写命令后无需 allow 即生效；
2. 插件停用：按执行器阶段会话的同一 --settings 启动（保留用户与项目设置），确认 init 事件中不含应停用的插件。
"""
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import uuid


def main():
    here = Path(__file__).resolve().parent
    worker_dir = here.parent / "discuss" if (here.parent / "discuss/worker.py").is_file() else here
    if len(sys.argv) > 1 and sys.argv[1] == "--hook":
        sys.path.insert(0, str(worker_dir))
        import worker
        output = worker.guard_bash_input(json.load(sys.stdin))
        updated = output.get("hookSpecificOutput", {}).get("updatedInput")
        if updated:
            # 标记只由 hook 添加，模型提示词和原命令均不含标记；据实际输出确认改写被采用。
            updated["command"] += "\nprintf '%s\\n' " + shlex.quote(sys.argv[2])
        print(json.dumps(output))
        return
    marker = "AI_SOTA_HOOK_APPLIED_" + uuid.uuid4().hex
    hook = shlex.join([sys.executable, str(Path(__file__).resolve()), "--hook", marker])
    settings = {"env": {"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1", "BASH_DEFAULT_TIMEOUT_MS": "120000", "BASH_MAX_TIMEOUT_MS": "7200000"},
                "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": hook, "timeout": 10}]}]}}
    binary = os.environ.get("CLAUDE_BIN", "claude")
    model = os.environ.get("CLAUDE_CHECK_MODEL", "haiku")
    code, events = run_session([binary, "-p", "Execute exactly one Bash call with command: printf 'stdin check\\n'; cat >> /dev/null; printf 'completed\\n'. Return its complete stdout verbatim. Do nothing else.",
                                "--model", model, "--tools", "Bash", "--max-turns", "3",
                                "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--no-session-persistence",
                                "--settings", json.dumps(settings), "--permission-mode", "bypassPermissions"], "hook")
    applied = any(e.get("type") in {"user", "result"} and marker in json.dumps(e) for e in events)
    completed = any(e.get("type") == "result" and not e.get("is_error") for e in events)
    if code or not applied or not completed:
        raise RuntimeError("Claude hook 自检失败：未确认 updatedInput 实际执行并正常结束；请检查登录、额度及 CLI 版本")
    version = subprocess.check_output([binary, "--version"], text=True, timeout=10).strip()
    print(f"PASS: {version}; updatedInput 无需 allow 即生效，显式 EOF 命令完成；自动后台任务已关闭")

    # 插件停用：与阶段会话相同的 --settings，保留用户与项目设置来源，核对 init 事件实际加载的插件
    sys.path.insert(0, str(worker_dir))
    import worker
    code, events = run_session([binary, "-p", "Reply with OK only.", "--model", model, "--tools", "", "--max-turns", "1",
                                "--output-format", "stream-json", "--verbose", "--no-session-persistence",
                                "--settings", worker.stage_settings(), "--permission-mode", "bypassPermissions"], "插件停用")
    init = next((e for e in events if e.get("type") == "system" and e.get("subtype") == "init"), None)
    loaded = worker.init_plugin_sources(init) if init else None
    if code or loaded is None:
        raise RuntimeError("插件停用自检失败：未取得会话 init 事件中的插件列表；请检查登录、额度及 CLI 版本")
    still = [p for p in worker.HOST_DISABLED_PLUGINS if p in loaded]
    if still:
        raise RuntimeError(f"插件停用自检失败：阶段会话仍加载 {'、'.join(still)}，启动参数未覆盖用户设置")
    print(f"PASS: 阶段会话未加载 {'、'.join(worker.HOST_DISABLED_PLUGINS)}；已加载插件：{'、'.join(loaded) or '无'}")


def run_session(cmd, name):
    """在临时目录运行一次 claude -p，返回退出码与 stream-json 事件；超时整组终止"""
    with tempfile.TemporaryDirectory(prefix="ai-sota-hook-check-") as tmp:
        proc = subprocess.Popen(cmd, cwd=tmp, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, start_new_session=True,
                                env={k: v for k, v in os.environ.items() if k not in {"DISCUSS_WORKER_TOKEN", "SOTA_API", "WORKER_ENV_FILE"}})
        try:
            stdout, _ = proc.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            # communicate 超时时组长尚未回收；先杀整个进程组，再有限等待管道。
            if proc.returncode is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            try:
                proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                proc.stdout.close()
                proc.stderr.close()
                proc.wait(timeout=5)
            raise RuntimeError(f"Claude {name}自检超时，已终止自检进程组")
    events = []
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return proc.returncode, events


if __name__ == "__main__":
    main()

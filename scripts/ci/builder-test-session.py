#!/usr/bin/env python3
"""
代码阶段 Builder（OpenCode / Codex / Antigravity ACP）受控自测会话桥接层（纯 Python 3 标准库）。

职责：
1. 在受控 build/revise/ci-fix 专用步骤内，独占连接主机可信测试入口 Unix 套接字；
2. 仅发送正整数 run_id 与 run_attempt 进行会话握手（拒绝凭据/角色等自述字段）；
3. 握手成功时在工作区外创建 0700 临时目录与会话级 bridge socket / 随机令牌：
   - OpenCode：保留原有 4 条 deny 权限（含 shell deny），按 OpenCode v2.5.1 规范合入
     `mcp.servers.ai-sota-test`、`policies` (`mcp.use`) 与 `<server>_<tool>` 权限规则后启动 OpenCode；
   - Codex：在 `exec` 参数中追加 `--ignore-user-config` 与仅含 `ai-sota-test` 的
     `-c mcp_servers.ai-sota-test.*` 覆盖，保留原 workspace-write 沙箱与输出参数，并屏蔽
     用户配置及未受信任工作区配置；
   - Antigravity：按方案 §4.6 增补走 `agy acp --stdio --sandbox --include-default-customizations=false`，
     通过 `session/new` 的 `mcpServers` 仅注入本次 `ai-sota-test` 工具并请求 eager 加载，临时隔离 HOME
     与桥接目录分置独立 0700 临时目录，屏蔽全局配置/插件，由 `session/request_permission` 仅放行
     工作区内非受保护/非敏感路径编辑与精确匹配 `ai-sota-test/builder_test`（拒绝 shell、命令字段、
     受保护/敏感路径与未知 MCP），仅聚合最后一次工具调用后的 `agent_message_chunk` 段为最终答复，
     错误日志对桥接与临时 HOME 路径统一脱敏。入口未就绪或握手被拒时回退原 `agy --print`/stream-json 路径；
4. 转发允许列表内（run/cancel）工具请求并屏蔽底层套接字与令牌细节；每次 `run` 覆盖完整结果元组，
   CLI 退出后单独执行一次快照复核（verify_snapshot）并在脱敏摘要中将上次自测哈希与最终工作树哈希分开记录；
5. 主机入口不可用、握手失败或异常时安全降级回原始 CLI 路径，不放宽任何沙箱边界。
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import re
import secrets
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from typing import Any, Callable, Optional

# 生产固定路径常量：严禁通过环境变量或参数覆写。
CONTROL_SOCKET = "/run/ai-sota-test/control.sock"
MCP_SCRIPT = "/usr/local/lib/ai-sota-test/mcp.py"

HANDSHAKE_TIMEOUT_SEC = 35.0
BRIDGE_IO_TIMEOUT_SEC = 10.0
BRIDGE_CALL_TIMEOUT_SEC = 1680.0
VERIFY_TIMEOUT_SEC = 15.0
MAX_HANDSHAKE_BYTES = 65536
MAX_BRIDGE_REQ_BYTES = 65536
MAX_CONTROL_LINE_BYTES = 131072
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._:/-]+$")
ADMISSION_FAIL_EXIT_CODE = 12
DIAGNOSTIC_ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
DIAGNOSTIC_SECRET_PATTERNS = (
    (re.compile(r"(https?://)[^/\s@]+@", re.IGNORECASE), r"\1[已脱敏]@"),
    (re.compile(r"((?:_authToken|api[_-]?key|password|passwd|pwd|secret|token)\s*[:=]\s*)[^\s,;]+", re.IGNORECASE), r"\1[已脱敏]"),
    (re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,})\b"), "[已脱敏]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}", re.IGNORECASE), r"\1[已脱敏]"),
    (re.compile(r"-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----"), "[已脱敏:私钥]"),
)


def build_opencode_base_config() -> dict[str, Any]:
    """返回与 run-agent.sh 原生行为一致的 OpenCode Builder 基础权限配置。"""
    return {
        "$schema": "https://opencode.ai/config.json",
        "permissions": [
            {"action": "external_directory", "resource": "*", "effect": "deny"},
            {"action": "webfetch", "resource": "*", "effect": "deny"},
            {"action": "websearch", "resource": "*", "effect": "deny"},
            {"action": "shell", "resource": "*", "effect": "deny"},
        ],
    }


def build_opencode_mcp_config(
    mcp_script: str,
    bridge_sock: str,
    token_file: str,
    python_bin: str = "/usr/bin/python3",
) -> dict[str, Any]:
    """在保留原有 4 条 deny 规则的前提下，按 OpenCode v2.5.1 契约合入唯一受控本地 MCP 服务器与权限白名单。"""
    cfg = build_opencode_base_config()
    # OpenCode v2 对 MCP 工具校验规范化的 <server>_<tool>（resource 为 *），并对 Code Mode 校验 execute。
    # 内置 read/edit/glob/grep/todowrite/question 均不含下划线；用 *_* 收紧为只放行 ai-sota-test_builder_test。
    cfg["permissions"].extend([
        {"action": "execute", "resource": "*", "effect": "deny"},
        {"action": "*_*", "resource": "*", "effect": "deny"},
        {"action": "ai-sota-test_*", "resource": "*", "effect": "deny"},
        {"action": "ai-sota-test_builder_test", "resource": "*", "effect": "allow"},
    ])
    cfg["policies"] = [
        {"action": "mcp.use", "resource": "*", "effect": "deny"},
        {"action": "mcp.use", "resource": "ai-sota-test", "effect": "allow"},
    ]
    cfg["mcp"] = {
        "servers": {
            "ai-sota-test": {
                "type": "local",
                "command": [python_bin, "-I", mcp_script],
                "environment": {
                    "AI_SOTA_TEST_BRIDGE": bridge_sock,
                    "AI_SOTA_TEST_TOKEN_FILE": token_file,
                },
                "disabled": False,
                "codemode": False,
            }
        }
    }
    return cfg


def build_codex_mcp_args(
    mcp_script: str,
    bridge_sock: str,
    token_file: str,
    python_bin: str = "/usr/bin/python3",
) -> list[str]:
    """构造 Codex exec 进程级 MCP 配置参数：禁用用户配置，仅声明唯一受控 stdio 服务器。"""
    def toml(value: str) -> str:
        return json.dumps(value, ensure_ascii=False)

    env_inline = (
        "{AI_SOTA_TEST_BRIDGE=" + toml(bridge_sock)
        + ",AI_SOTA_TEST_TOKEN_FILE=" + toml(token_file) + "}"
    )
    args_inline = "[" + ",".join(toml(value) for value in ("-I", mcp_script)) + "]"
    return [
        "--ignore-user-config",
        "-c", f"mcp_servers.ai-sota-test.command={toml(python_bin)}",
        "-c", f"mcp_servers.ai-sota-test.args={args_inline}",
        "-c", f"mcp_servers.ai-sota-test.env={env_inline}",
        "-c", "mcp_servers.ai-sota-test.startup_timeout_sec=10",
        "-c", f"mcp_servers.ai-sota-test.tool_timeout_sec={BRIDGE_CALL_TIMEOUT_SEC:g}",
    ]


def build_codex_session_cmd(codex_cmd: list[str], mcp_args: list[str]) -> list[str]:
    """将 MCP 配置覆盖插入 `codex exec` 参数前部，保留原有沙箱、模型与输出参数。"""
    if len(codex_cmd) < 2 or codex_cmd[1] != "exec":
        raise ValueError("Codex 受控会话命令必须以 exec 子命令启动")
    return [codex_cmd[0], codex_cmd[1], *mcp_args, *codex_cmd[2:]]


def _recv_json_line(sock: socket.socket, max_bytes: int, timeout: float | None = None) -> dict[str, Any] | None:
    """从流套接字读取单行有界 JSON 对象；EOF 返回 None，超限或畸形抛出 ValueError。"""
    if timeout is not None:
        sock.settimeout(timeout)
    buf = bytearray()
    while True:
        chunk = sock.recv(4096)
        if not chunk:
            if not buf:
                return None
            raise ValueError("对端在换行前关闭连接")
        nl = chunk.find(b"\n")
        if nl != -1:
            buf.extend(chunk[:nl])
            if len(buf) > max_bytes:
                raise ValueError("消息长度超过上限")
            if nl + 1 < len(chunk):
                raise ValueError("单行消息后存在意外附加字节")
            break
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise ValueError("消息长度超过上限")
    parsed = json.loads(buf.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("消息必须是 JSON 对象")
    return parsed


def _send_json_line(sock: socket.socket, payload: dict[str, Any]) -> None:
    raw = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    sock.sendall(raw)


def _temp_parent_candidates(workdir: str, runner_temp: str | None) -> list[str]:
    work_real = os.path.realpath(workdir)
    candidates: list[str] = []
    if runner_temp and not os.path.islink(runner_temp) and os.path.isdir(runner_temp):
        cand_real = os.path.realpath(runner_temp)
        if cand_real != work_real and not cand_real.startswith(work_real + os.sep):
            candidates.append(cand_real)
    for extra in (tempfile.gettempdir(), "/tmp"):
        if os.path.isdir(extra):
            extra_real = os.path.realpath(extra)
            if extra_real not in candidates and extra_real != work_real and not extra_real.startswith(work_real + os.sep):
                candidates.append(extra_real)
    return candidates


def _create_private_temp_dir(
    workdir: str,
    runner_temp: str | None,
    *,
    prefix: str,
    label: str,
    max_sock_name: str | None = None,
) -> str:
    """在工作区之外创建仅属当前用户的 0700 临时目录，可按需确保其下套接字路径长度在跨平台安全上限内。"""
    last_err: Exception | None = None
    for parent in _temp_parent_candidates(workdir, runner_temp):
        try:
            d = tempfile.mkdtemp(prefix=prefix, dir=parent)
            if max_sock_name and len(os.path.join(d, max_sock_name).encode("utf-8")) > 95:
                shutil.rmtree(d, ignore_errors=True)
                continue
            os.chmod(d, 0o700)
            return d
        except OSError as exc:
            last_err = exc
    raise RuntimeError(f"无法创建{label}: {last_err}")


def _create_bridge_dir(workdir: str, runner_temp: str | None) -> str:
    """在工作区之外创建仅属当前用户的 0700 临时目录承载 bridge socket 与令牌（确保 AF_UNIX 路径长度在跨平台安全上限内）。"""
    return _create_private_temp_dir(
        workdir,
        runner_temp,
        prefix="ast-",
        label="会话桥接临时目录",
        max_sock_name="bridge.sock",
    )


def _write_secret_token(path: str, token: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(token)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


def _sanitize_field(value: Any, fallback: str = "-") -> str:
    text = str(value or "").strip()
    if text and len(text) <= 64 and SAFE_TOKEN_RE.match(text):
        return text
    return fallback


def _sanitize_diagnostic(value: Any, limit: int = 240) -> str:
    """将宿主返回的错误诊断清洗为单行脱敏摘要，不原样回显凭据或 Actions 指令。"""
    text = DIAGNOSTIC_ANSI_RE.sub("", str(value or ""))
    text = "".join(ch if ch in ("\n", "\t") or ch.isprintable() else " " for ch in text)
    text = " ".join(text.split())
    for pattern, repl in DIAGNOSTIC_SECRET_PATTERNS:
        text = pattern.sub(repl, text)
    text = re.sub(r"::(?=[A-Za-z0-9_-]+)", "[:][: ]", text)
    if len(text) > limit:
        text = text[: max(1, limit - 1)] + "…"
    return text


class _ControlClient:
    """在单条独占控制连接上串行发送、按消息类型和 request_id 多路复用等待响应的线程安全客户端。"""

    def __init__(
        self,
        sock: socket.socket,
        *,
        send_coordinator: Callable[[dict[str, Any], Callable[[], Any]], Any] | None = None,
    ) -> None:
        self._sock = sock
        self._sock.settimeout(None)
        self._send_coordinator = send_coordinator
        self._send_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._waiters: dict[tuple[str, str], tuple[threading.Event, dict[str, Any]]] = {}
        self._closed = False
        self._buf = bytearray()
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _fail_all(self, reason: str) -> None:
        with self._state_lock:
            self._closed = True
            waiters = list(self._waiters.values())
            self._waiters.clear()
        for ev, box in waiters:
            box["resp"] = {"ok": False, "category": "SESSION_CLOSED", "error": reason}
            ev.set()

    def _next_line(self) -> bytes | None:
        while True:
            idx = self._buf.find(b"\n")
            if idx != -1:
                line = bytes(self._buf[:idx])
                del self._buf[: idx + 1]
                return line
            if len(self._buf) > MAX_CONTROL_LINE_BYTES:
                raise ValueError("控制入口返回单行响应超限")
            chunk = self._sock.recv(8192)
            if not chunk:
                if self._buf:
                    raise ValueError("控制连接异常中断")
                return None
            self._buf.extend(chunk)
            if len(self._buf) > MAX_CONTROL_LINE_BYTES:
                nl = self._buf.find(b"\n")
                if nl == -1 or nl > MAX_CONTROL_LINE_BYTES:
                    raise ValueError("控制入口返回单行响应超限")

    def _read_loop(self) -> None:
        try:
            while True:
                line = self._next_line()
                if line is None:
                    self._fail_all("控制连接已关闭")
                    return
                try:
                    msg = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    self._fail_all(f"控制响应不是有效 JSON: {exc}")
                    return
                if not isinstance(msg, dict):
                    self._fail_all("控制响应必须是 JSON 对象")
                    return
                rid = msg.get("request_id", "")
                kind = msg.get("type")
                if (not isinstance(rid, str) or kind not in ("run", "cancel", "verify_snapshot")
                        or (kind == "verify_snapshot") != (rid == "")):
                    self._fail_all("控制响应标识无效")
                    return
                with self._state_lock:
                    target = self._waiters.pop((kind, rid), None)
                if target is not None:
                    ev, box = target
                    box["resp"] = msg
                    ev.set()
        except Exception as exc:
            self._fail_all(f"控制连接读取失败: {exc}")

    def _send_and_register(
        self,
        payload: dict[str, Any],
    ) -> tuple[tuple[str, str], threading.Event, dict[str, Any]] | dict[str, Any]:
        rid = payload.get("request_id")
        with self._state_lock:
            if self._closed:
                return {"ok": False, "category": "SESSION_CLOSED", "error": "控制连接已关闭"}
            key = (payload["type"], rid or "")
            if key in self._waiters:
                return {"ok": False, "category": "BUSY", "error": "重复的请求标识"}
            ev = threading.Event()
            box: dict[str, Any] = {}
            self._waiters[key] = (ev, box)

        try:
            raw = (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            with self._send_lock:
                self._sock.sendall(raw)
        except OSError as exc:
            with self._state_lock:
                self._waiters.pop(key, None)
            self._fail_all(f"发送控制请求失败: {exc}")
            return {"ok": False, "category": "SESSION_CLOSED", "error": "控制连接发送失败"}
        return (key, ev, box)

    def _wait_response(
        self,
        pending: tuple[tuple[str, str], threading.Event, dict[str, Any]],
        *,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        key, ev, box = pending
        if not ev.wait(timeout=timeout):
            with self._state_lock:
                self._waiters.pop(key, None)
            return {"ok": False, "category": "SESSION_TIMEOUT", "error": "控制入口响应超时"}
        return box.get("resp", {"ok": False, "category": "SESSION_CLOSED", "error": "无响应"})

    def request(self, payload: dict[str, Any], *, timeout: float | None = None) -> dict[str, Any]:
        if self._send_coordinator is not None and payload.get("type") in ("run", "cancel"):
            pending_or_resp = self._send_coordinator(payload, lambda: self._send_and_register(payload))
        else:
            pending_or_resp = self._send_and_register(payload)
        if isinstance(pending_or_resp, dict):
            return pending_or_resp
        return self._wait_response(pending_or_resp, timeout=timeout)

    def close(self) -> None:
        with self._state_lock:
            self._closed = True
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass


def _run_plain_opencode(
    cmd: list[str],
    workdir: str,
    out_file: str,
    log_file: str,
    config: dict[str, Any],
) -> int:
    env = os.environ.copy()
    env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config, ensure_ascii=False, separators=(",", ":"))
    with open(out_file, "w", encoding="utf-8") as out_fh, open(log_file, "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=workdir,
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=log_fh,
            env=env,
            close_fds=True,
        )
        return proc.wait()


def _run_plain_codex(
    cmd: list[str],
    workdir: str,
    out_file: str,
    log_file: str,
    prompt_file: str,
) -> int:
    del out_file  # Codex 通过既有 -o 参数写入最终消息，保持原输出语义。
    with open(prompt_file, "rb") as prompt_fh, open(log_file, "w", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            cmd,
            cwd=workdir,
            stdin=prompt_fh,
            stdout=log_fh,
            stderr=log_fh,
            close_fds=True,
        )
        return proc.wait()


def _run_plain_antigravity(
    agy_bin: str,
    workdir: str,
    prompt_file: str,
    out_file: str,
    log_file: str,
) -> int:
    """回退到原有 agy --print/stream-json 路径，保持命令参数与输出解析语义。"""
    mode = "accept-edits"
    cmd = [
        agy_bin,
        "--print=",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--mode", mode,
        "--sandbox",
    ]
    model = os.environ.get("TRI_AGENT_AGY_MODEL", "").strip()
    effort = os.environ.get("TRI_AGENT_AGY_EFFORT", "").strip()
    if model:
        cmd.extend(["--model", model])
    if effort:
        cmd.extend(["--effort", effort])
    with open(prompt_file, encoding="utf-8") as fh:
        prompt = fh.read()
    response: Any = None
    status: Any = None
    error = ""
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stdin_fh:
        stdin_fh.write(json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n")
        stdin_fh.flush()
        stdin_fh.seek(0)
        proc = subprocess.Popen(
            cmd,
            cwd=workdir,
            stdin=stdin_fh,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            close_fds=True,
        )
        with open(log_file, "w", encoding="utf-8") as log:
            assert proc.stdout is not None
            for line in proc.stdout:
                log.write(line)
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(event, dict) or event.get("event") != "result":
                    continue
                result = event.get("result")
                if not isinstance(result, dict):
                    continue
                status = result.get("status")
                response = result.get("response")
                err = result.get("error")
                error = err if isinstance(err, str) else (json.dumps(err, ensure_ascii=False) if err else "")
        code = proc.wait()
    if code == 0 and status == "SUCCESS" and isinstance(response, str):
        with open(out_file, "w", encoding="utf-8") as fh:
            fh.write(response)
        return 0
    if error:
        print(error, file=sys.stderr)
    return code if code else 1


# build_launch(bridge_sock, token_file, python_exec) ->
#   (launch_cmd, launch_env, stdin_file_or_none, stdout_to_out_file)
LaunchBuilder = Callable[[str, str, str], tuple[list[str], dict[str, str], Optional[str], bool]]
CustomSessionRunner = Callable[[str, str, str, Callable[[subprocess.Popen[Any]], None]], int]


# ---------------------------------------------------------------------------
# Antigravity ACP 客户端适配（会话级 mcpServers、权限回调与最终答复聚合）
# ---------------------------------------------------------------------------

ACP_PROTOCOL_VERSION = 1
ACP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
ACP_AUTH_PATTERN = re.compile(
    r"not logged in|please (log ?in|login)|sign ?in|authentication failed|authentication required|"
    r"unauthorized|invalid credentials|token[^\n]*expired|expired[^\n]*token|auth(entication)? expired|401",
    re.IGNORECASE,
)
ACP_QUOTA_PATTERN = re.compile(
    r"quota|rate[ _-]?limit|usage limit|limit reached|insufficient (quota|credits)|"
    r"exceeded[^\n]*(limit|quota)|too many requests|429|resets? at|resource[_ ]exhausted",
    re.IGNORECASE,
)
_EDIT_PATH_KEYS = frozenset({
    "path", "paths", "file", "filepath", "relativepath", "absolutepath",
    "uri", "targeturi", "targetfile", "targetpath",
    "sourcefile", "sourcepath", "destination", "destinationfile", "destinationpath",
    "oldpath", "newpath", "oldfile", "newfile",
    "directory", "dir", "folder",
})
_MOVE_PATH_KEYS = _EDIT_PATH_KEYS | frozenset({"target", "source"})
_COMMAND_KEYS = frozenset({"command", "cmd", "commandline"})
_BUILDER_TEST_TOOL_NAMES = frozenset({
    "ai-sota-test_builder_test",
    "mcp_ai-sota-test_builder_test",
    "ai-sota-test/builder_test",
})
_MCP_WRAPPER_TOOL_NAMES = frozenset({"call_mcp_tool"})
_MCP_SERVER_KEYS = frozenset({"servername", "mcpservername", "server", "mcpserver"})
_MCP_TOOL_KEYS = frozenset({"toolname", "mcptoolname", "tool"})
_PROTECTED_WORKSPACE_NAMES = frozenset({
    ".git", ".github", ".githooks", ".gemini",
    ".agents", ".agent", "_agents", "_agent",
    ".tri-agent", ".tri-agent-artifacts",
    ".sensitive-words", "site.local.json",
    "mcp_config.json", "hooks.json", "node_modules",
})
_PROTECTED_WORKSPACE_PREFIXES = (
    ".github/", ".githooks/", ".gemini/", ".git/", "scripts/ci/",
    "deploy/deploy.env", "deploy/site.local.json", "site.local.json", ".sensitive-words",
    ".tri-agent/", ".tri-agent-artifacts/", "node_modules/",
    "public/vendor/", "dist/", "data/", "backups/", "reports/",
)
_PROTECTED_MOVE_TARGETS = frozenset({"scripts", "deploy", "public"})


class _AcpError(Exception):
    def __init__(self, message: str, *, code: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code


class _AcpRpcError(_AcpError):
    pass


def _acp_error_exit_code(message: str, code: int | None = None) -> int:
    if ACP_AUTH_PATTERN.search(message) or code == -32000:
        return 10
    if ACP_QUOTA_PATTERN.search(message):
        return 11
    return 1


def _acp_exception_exit_code(exc: "_AcpError", tail: str) -> int:
    """结构化 RPC 错误码/消息优先；仅缺少 RPC 诊断时才结合 stderr 尾部。"""
    if isinstance(exc, _AcpRpcError):
        if exc.code == -32000:
            return 10
        return _acp_error_exit_code(exc.message or tail, exc.code)
    combined = f"{exc.message}\n{tail}" if tail else exc.message
    return _acp_error_exit_code(combined, exc.code)


def _clean_acp_diagnostic(value: Any, limit: int = 4096) -> str:
    text = str(value or "")
    text = "".join(ch for ch in text if ch in "\t\n" or ord(ch) >= 0x20)
    return text[:limit]


def _log_acp_event(log_fh: Any, payload: dict[str, Any]) -> None:
    try:
        log_fh.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
        log_fh.flush()
    except OSError:
        pass


def _normalize_permission_key(key: Any) -> str:
    return str(key).replace("_", "").replace("-", "").lower()


def _parse_permission_path(raw_path: Any) -> str | None:
    """解析权限载荷中的路径；仅接受本机路径或 file:// URI，拒绝其他未知 URI/控制字符。"""
    if not isinstance(raw_path, str):
        return None
    text = raw_path.strip()
    if not text or len(text) > 4096 or "\x00" in text or any(ord(ch) < 0x20 for ch in text):
        return None
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", text):
        parts = urllib.parse.urlsplit(text)
        if (parts.scheme.lower() != "file" or parts.netloc not in ("", "localhost")
                or parts.query or parts.fragment):
            return None
        text = urllib.parse.unquote(parts.path)
        if not text or "\x00" in text or any(ord(ch) < 0x20 for ch in text):
            return None
    return text


def _is_protected_workspace_path(relative: str, *, kind: str = "") -> bool:
    """按发布校验 FORBIDDEN_CODE_PATHS 口径拒绝控制面/敏感路径，精确路径与子路径均拦截。"""
    parts = [part.lower() for part in relative.replace("\\", "/").split("/") if part and part != "."]
    if not parts or ".." in parts:
        return True
    rel = "/".join(parts)
    if rel == "deploy/deploy.env.example":
        return False
    for name in parts:
        if (name in _PROTECTED_WORKSPACE_NAMES
                or name.startswith(".tri-agent")
                or name == ".env" or name.startswith(".env.")
                or name.startswith(".sensitive-words")):
            return True
    for prefix in _PROTECTED_WORKSPACE_PREFIXES:
        bare = prefix.rstrip("/")
        if rel == prefix or rel == bare or rel.startswith(prefix):
            return True
    if re.search(r"\.(db|db-wal|db-shm|sqlite3?)$", rel, re.IGNORECASE):
        return True
    if kind in ("delete", "move") and len(parts) == 1 and parts[0] in _PROTECTED_MOVE_TARGETS:
        return True
    return False


def _is_path_within_workspace(raw_path: Any, workspace: str, *, kind: str = "") -> bool:
    path = _parse_permission_path(raw_path)
    if path is None:
        return False
    try:
        root = os.path.realpath(workspace)
        candidate = path if os.path.isabs(path) else os.path.join(root, path)
        resolved = os.path.realpath(candidate)
        if resolved == root or os.path.commonpath([root, resolved]) != root:
            return False
        return not _is_protected_workspace_path(os.path.relpath(resolved, root), kind=kind)
    except (OSError, ValueError):
        return False


def _is_unrecognized_path_key(norm: str, allowed_keys: frozenset[str]) -> bool:
    if norm in allowed_keys:
        return False
    if any(token in norm for token in ("path", "file", "uri", "folder")):
        return True
    return norm == "directory" or norm == "dir" or norm.endswith(("dir", "directory"))


def _collect_tool_paths(tool_call: dict[str, Any], kind: str = "edit") -> tuple[list[str], bool]:
    """按操作类型收集路径并标记未知路径形态键；edit 的 Target/Edits[].Target 是源码文本而非路径。"""
    allowed_keys = _MOVE_PATH_KEYS if kind == "move" else _EDIT_PATH_KEYS
    paths: list[str] = []
    unrecognized = False

    def add(value: Any) -> None:
        nonlocal unrecognized
        if isinstance(value, str):
            if value.strip():
                paths.append(value.strip())
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, str):
                    if item.strip():
                        paths.append(item.strip())
                else:
                    unrecognized = True
        else:
            unrecognized = True

    def walk(value: Any) -> None:
        nonlocal unrecognized
        if isinstance(value, dict):
            for key, item in value.items():
                norm = _normalize_permission_key(key)
                if norm in allowed_keys:
                    add(item)
                else:
                    if _is_unrecognized_path_key(norm, allowed_keys):
                        unrecognized = True
                    if isinstance(item, (dict, list)):
                        walk(item)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, (dict, list)):
                    walk(item)

    for loc in tool_call.get("locations") or []:
        if isinstance(loc, dict):
            walk(loc)
    for item in tool_call.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "diff":
            walk(item)
    raw_input = tool_call.get("rawInput")
    if isinstance(raw_input, (dict, list)):
        walk(raw_input)
    return list(dict.fromkeys(paths)), unrecognized


def _has_command_field(tool_call: dict[str, Any]) -> bool:
    found = False

    def walk(value: Any) -> None:
        nonlocal found
        if found:
            return
        if isinstance(value, dict):
            for key, item in value.items():
                if _normalize_permission_key(key) in _COMMAND_KEYS:
                    found = True
                    return
                if isinstance(item, (dict, list)):
                    walk(item)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, (dict, list)):
                    walk(item)

    for field in ("rawInput", "content", "locations"):
        value = tool_call.get(field)
        if isinstance(value, (dict, list)):
            walk(value)
    return found


def _extract_mcp_identity(raw_input: Any) -> tuple[bool, str, str, bool]:
    if not isinstance(raw_input, dict):
        return False, "", "", False
    servers: list[str] = []
    tools: list[str] = []
    for key, value in raw_input.items():
        norm = _normalize_permission_key(key)
        if norm in _MCP_SERVER_KEYS:
            servers.append(value.strip() if isinstance(value, str) else "")
        elif norm in _MCP_TOOL_KEYS:
            tools.append(value.strip() if isinstance(value, str) else "")
    server = servers[-1] if servers else ""
    tool = tools[-1] if tools else ""
    conflict = len(set(servers)) > 1 or len(set(tools)) > 1
    return bool(servers or tools), server, tool, conflict


def _looks_like_mcp_tool_name(raw_name: str) -> bool:
    lower = raw_name.lower()
    return (lower in _BUILDER_TEST_TOOL_NAMES or lower in _MCP_WRAPPER_TOOL_NAMES
            or "mcp" in lower or "builder_test" in lower
            or "builder-test" in lower or "buildertest" in lower)


def _classify_builder_test_tool_call(tool_call: dict[str, Any], kind: str) -> str:
    """返回 allow / deny / none；MCP 身份仅接受精确结构化字段或已核实完整工具名。"""
    raw_input = tool_call.get("rawInput")
    raw_name = str(tool_call.get("name") or "").strip()
    structured, server, tool, conflict = _extract_mcp_identity(raw_input)
    mcp_like_name = _looks_like_mcp_tool_name(raw_name)
    mcp_request = structured or mcp_like_name
    if kind not in ("", "other", "read"):
        return "deny" if mcp_request else "none"
    if structured:
        if conflict:
            return "deny"
        matched = server == "ai-sota-test" and tool == "builder_test"
        if raw_name and raw_name not in _BUILDER_TEST_TOOL_NAMES and raw_name not in _MCP_WRAPPER_TOOL_NAMES:
            return "deny"
        return "allow" if matched else "deny"
    if raw_name in _BUILDER_TEST_TOOL_NAMES:
        return "allow"
    if mcp_like_name:
        return "deny"
    return "none"


def _agy_permission_allowed(tool_call: dict[str, Any], workspace: str) -> bool:
    if not isinstance(tool_call, dict):
        return False
    kind = str(tool_call.get("kind") or "").strip().lower()
    # 先拒绝 shell/命令类调用，避免 rawInput 中附带 server/tool 字段绕过 kind 隔离。
    if kind in ("execute", "shell", "terminal") or _has_command_field(tool_call):
        return False
    mcp_decision = _classify_builder_test_tool_call(tool_call, kind)
    if mcp_decision == "allow":
        return True
    if mcp_decision == "deny":
        return False
    if kind in ("edit", "delete", "move"):
        paths, unrecognized = _collect_tool_paths(tool_call, kind)
        if unrecognized or not paths:
            return False
        return all(_is_path_within_workspace(path, workspace, kind=kind) for path in paths)
    return False


def _select_permission_option(options: Any, *, allow: bool) -> str | None:
    if not isinstance(options, list):
        return None
    # 永远只申请单次授权；allow_always 会让后续操作跳过逐项路径与工具校验。
    order = ("allow_once",) if allow else ("reject_once", "reject_always")
    for kind in order:
        for option in options:
            if (isinstance(option, dict) and option.get("kind") == kind
                    and isinstance(option.get("optionId"), str) and option["optionId"]):
                return option["optionId"]
    return None


def _build_agy_acp_env(acp_home: str) -> dict[str, str]:
    source_home = os.environ.get("HOME", "")
    cli_dir = os.path.join(acp_home, ".gemini", "antigravity-cli")
    os.makedirs(cli_dir, mode=0o700, exist_ok=True)
    os.chmod(acp_home, 0o700)
    # 仅软链接订阅登录态中的令牌文件并隔离配置目录（不复制凭据、不加载用户配置/插件；
    # 若宿主机改用专用密钥环则沿用会话 D-Bus 环境，不额外创建令牌文件）。
    if source_home and os.path.isabs(source_home):
        source_token = os.path.join(source_home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
        if os.path.isfile(source_token):
            os.symlink(source_token, os.path.join(cli_dir, "antigravity-oauth-token"))
    for sub in (".config", ".local/share", ".local/state", ".cache"):
        os.makedirs(os.path.join(acp_home, sub), mode=0o700, exist_ok=True)
    env = os.environ.copy()
    env["HOME"] = acp_home
    env["XDG_CONFIG_HOME"] = os.path.join(acp_home, ".config")
    env["XDG_DATA_HOME"] = os.path.join(acp_home, ".local", "share")
    env["XDG_STATE_HOME"] = os.path.join(acp_home, ".local", "state")
    env["XDG_CACHE_HOME"] = os.path.join(acp_home, ".cache")
    return env


def _config_option_values(option: Any) -> list[str]:
    """展开 configOptions[].options，兼容扁平项与分组 options 嵌套。"""
    values: list[str] = []
    if not isinstance(option, dict) or not isinstance(option.get("options"), list):
        return values
    for item in option["options"]:
        if not isinstance(item, dict):
            continue
        value = item.get("value")
        if isinstance(value, str):
            values.append(value)
        nested = item.get("options")
        if isinstance(nested, list):
            values.extend(_config_option_values({"options": nested}))
    return list(dict.fromkeys(values))


class _AcpSession:
    def __init__(self, proc: subprocess.Popen[Any], log_fh: Any, workdir: str) -> None:
        self.proc = proc
        self.log_fh = log_fh
        self.workdir = workdir
        self.next_id = 0
        self.buffer = bytearray()
        self.session_id: str | None = None
        self.collect_messages = False
        self.message_segments: list[str] = []
        self.current_message_chunks: list[str] = []
        self.tool_calls: dict[str, dict[str, Any]] = {}
        self.can_close = False
        self.closed = False
        self.config_options: dict[str, dict[str, Any]] = {}
        self.available_models: set[str] = set()

    def _read_line(self, timeout: float | None = None) -> bytes | None:
        fd = self.proc.stdout.fileno()  # type: ignore[union-attr]
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            nl = self.buffer.find(b"\n")
            if nl != -1:
                line = bytes(self.buffer[:nl])
                del self.buffer[: nl + 1]
                return line
            if len(self.buffer) > ACP_MAX_MESSAGE_BYTES:
                raise _AcpError("Antigravity ACP 单行消息超过上限")
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise _AcpError("等待 Antigravity ACP 响应超时")
                ready, _, _ = select.select([fd], [], [], min(0.2, remaining))
                if not ready:
                    continue
            chunk = os.read(fd, 65536)
            if not chunk:
                if self.buffer:
                    raise _AcpError("Antigravity ACP 连接在换行前中断")
                return None
            self.buffer.extend(chunk)

    def _send(self, payload: dict[str, Any]) -> None:
        if self.proc.stdin is None:
            raise _AcpError("Antigravity ACP 标准输入不可用")
        try:
            self.proc.stdin.write((json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise _AcpError("Antigravity ACP 进程已退出，无法写入请求") from exc

    def _read_message(self, timeout: float | None = None) -> dict[str, Any] | None:
        line = self._read_line(timeout)
        if line is None:
            return None
        try:
            parsed = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _AcpError("Antigravity ACP 返回了无效 JSON") from exc
        if not isinstance(parsed, dict):
            raise _AcpError("Antigravity ACP 消息必须是 JSON 对象")
        return parsed

    def _store_tool_call(self, tool_call_id: str, merged: dict[str, Any]) -> None:
        if tool_call_id in self.tool_calls:
            self.tool_calls.pop(tool_call_id, None)
        elif len(self.tool_calls) >= 512:
            oldest = next(iter(self.tool_calls), None)
            if oldest is not None:
                self.tool_calls.pop(oldest, None)
        self.tool_calls[tool_call_id] = merged

    @staticmethod
    def _should_replace_cached(key: str, value: Any, old: Any) -> bool:
        if value is None:
            return False
        if (key in ("locations", "content", "rawInput") and old
                and isinstance(value, (list, dict)) and len(value) == 0):
            return False
        return True

    def _handle_tool_call_update(self, update: dict[str, Any]) -> None:
        tool_call_id = update.get("toolCallId")
        if not isinstance(tool_call_id, str) or not tool_call_id:
            return
        merged = dict(self.tool_calls.get(tool_call_id, {}))
        for key, value in update.items():
            if self._should_replace_cached(key, value, merged.get(key)):
                merged[key] = value
        self._store_tool_call(tool_call_id, merged)

    def _merge_tool_call(self, tool_call: dict[str, Any] | None) -> dict[str, Any]:
        if not isinstance(tool_call, dict):
            return {}
        tool_call_id = tool_call.get("toolCallId")
        if isinstance(tool_call_id, str) and tool_call_id:
            merged = dict(self.tool_calls.get(tool_call_id, {}))
            for key, value in tool_call.items():
                if self._should_replace_cached(key, value, merged.get(key)):
                    merged[key] = value
            self._store_tool_call(tool_call_id, merged)
            return merged
        return dict(tool_call)

    def mark_message_boundary(self) -> None:
        """在工具调用或权限请求后切分答复段，防止中间话术与最终答复粘连。"""
        if not self.collect_messages:
            return
        self.message_segments.append("".join(self.current_message_chunks))
        self.current_message_chunks.clear()

    def final_message_text(self) -> str:
        """优先取最后一次工具边界的最终答复段；若末段为空则以前段按空行分隔回退。"""
        if self.collect_messages:
            self.message_segments.append("".join(self.current_message_chunks))
            self.current_message_chunks.clear()
        if not self.message_segments:
            return ""
        if self.message_segments[-1].strip():
            return self.message_segments[-1]
        preceding = [segment for segment in self.message_segments[:-1] if segment.strip()]
        return "\n\n".join(preceding) if preceding else ""

    def _handle_permission_request(self, msg: dict[str, Any]) -> None:
        self.mark_message_boundary()
        params = msg.get("params")
        params = params if isinstance(params, dict) else {}
        tool_call = self._merge_tool_call(params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {})
        session_ok = not self.session_id or params.get("sessionId") in (None, self.session_id)
        allowed = session_ok and _agy_permission_allowed(tool_call, self.workdir)
        option_id = _select_permission_option(params.get("options"), allow=allowed)
        if option_id is None:
            result: dict[str, Any] = {"outcome": {"outcome": "cancelled"}}
            decision = "cancelled"
        else:
            result = {"outcome": {"outcome": "selected", "optionId": option_id}}
            decision = "allow" if allowed else "deny"
        self._send({"jsonrpc": "2.0", "id": msg.get("id"), "result": result})
        _log_acp_event(self.log_fh, {
            "event": "acp_permission",
            "decision": decision,
            "kind": _sanitize_field(tool_call.get("kind")),
            "name": _sanitize_field(tool_call.get("name")),
        })

    def _handle_update(self, msg: dict[str, Any]) -> None:
        params = msg.get("params")
        if not isinstance(params, dict):
            return
        if self.session_id and params.get("sessionId") not in (None, self.session_id):
            return
        update = params.get("update")
        if not isinstance(update, dict):
            return
        kind = update.get("sessionUpdate")
        if kind == "config_option_update":
            self.apply_config_updates(update)
            return
        if kind in ("tool_call", "tool_call_update"):
            self.mark_message_boundary()
            self._handle_tool_call_update(update)
            return
        if kind == "agent_message_chunk" and self.collect_messages:
            content = update.get("content")
            if isinstance(content, dict) and content.get("type") == "text" and isinstance(content.get("text"), str):
                self.current_message_chunks.append(content["text"])

    def _respond_agent_request(self, msg: dict[str, Any]) -> None:
        if msg.get("method") == "session/request_permission":
            self._handle_permission_request(msg)
            return
        self._send({
            "jsonrpc": "2.0",
            "id": msg.get("id"),
            "error": {"code": -32601, "message": "客户端不支持该方法"},
        })

    def request(self, method: str, params: dict[str, Any] | None = None, *, timeout: float | None = None) -> Any:
        self.next_id += 1
        rpc_id = self.next_id
        message: dict[str, Any] = {"jsonrpc": "2.0", "id": rpc_id, "method": method}
        if params is not None:
            message["params"] = params
        self._send(message)
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
            if remaining is not None and remaining <= 0:
                raise _AcpError("等待 Antigravity ACP 响应超时")
            msg = self._read_message(remaining)
            if msg is None:
                raise _AcpError("Antigravity ACP 进程提前退出")
            if "method" in msg and "id" in msg:
                self._respond_agent_request(msg)
                continue
            if msg.get("method") == "session/update":
                self._handle_update(msg)
                continue
            if "id" in msg and ("result" in msg or "error" in msg):
                if msg.get("id") != rpc_id:
                    continue
                if "error" in msg:
                    err = msg.get("error")
                    if isinstance(err, dict):
                        message_text = str(err.get("message") or "未知错误")
                        code = err.get("code")
                        code_int = code if isinstance(code, int) and not isinstance(code, bool) else None
                        raise _AcpRpcError(message_text, code=code_int)
                    raise _AcpRpcError(str(err))
                return msg.get("result")

    def apply_config_updates(self, result: Any) -> None:
        if isinstance(result, dict) and isinstance(result.get("configOptions"), list):
            options = {
                str(item.get("id")): item
                for item in result["configOptions"]
                if isinstance(item, dict) and isinstance(item.get("id"), str)
            }
            if options:
                self.config_options.update(options)

    def set_mode(self, mode_id: str) -> None:
        mode_opt = self.config_options.get("mode")
        if mode_id in _config_option_values(mode_opt):
            result = self.request(
                "session/set_config_option",
                {"sessionId": self.session_id, "configId": "mode", "value": mode_id},
                timeout=30,
            )
            self.apply_config_updates(result)
            current = self.config_options.get("mode", {}).get("currentValue")
            if current == mode_id:
                return
        self.request("session/set_mode", {"sessionId": self.session_id, "modeId": mode_id}, timeout=30)

    def apply_model_effort(self, model: str, effort: str) -> None:
        if model:
            model_values = set(_config_option_values(self.config_options.get("model")))
            if model in model_values:
                result = self.request(
                    "session/set_config_option",
                    {"sessionId": self.session_id, "configId": "model", "value": model},
                    timeout=30,
                )
                self.apply_config_updates(result)
                if self.config_options.get("model", {}).get("currentValue") != model:
                    raise _AcpError(f"Antigravity 未能应用模型配置: {model}")
            else:
                # 已核实可用模型与未知模型均交由服务端裁决并消费返回的 configOptions（如有）。
                result = self.request(
                    "session/set_model",
                    {"sessionId": self.session_id, "modelId": model},
                    timeout=30,
                )
                self.apply_config_updates(result)
        if effort:
            thought_values = _config_option_values(self.config_options.get("thought_level"))
            matched = next((value for value in thought_values if value.lower() == effort.lower()), None)
            if matched is None:
                raise _AcpError(f"不支持的 Antigravity 思考档位: {effort}")
            result = self.request(
                "session/set_config_option",
                {"sessionId": self.session_id, "configId": "thought_level", "value": matched},
                timeout=30,
            )
            self.apply_config_updates(result)
            if self.config_options.get("thought_level", {}).get("currentValue") != matched:
                raise _AcpError(f"Antigravity 未能应用思考档位: {effort}")

    def close_session(self) -> None:
        if self.closed:
            return
        self.closed = True
        if not self.session_id:
            return
        try:
            if self.can_close:
                self.request("session/close", {"sessionId": self.session_id}, timeout=5)
        except Exception:
            pass


def _terminate_acp_process(proc: subprocess.Popen[Any] | None) -> None:
    if proc is None:
        return
    try:
        if proc.stdin is not None:
            proc.stdin.close()
    except OSError:
        pass
    if proc.poll() is None:
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    pass


def _run_antigravity_acp_turn(
    *,
    agy_bin: str,
    bridge_sock: str,
    token_file: str,
    py_exec: str,
    mcp_script: str,
    workdir: str,
    runner_temp: str | None,
    prompt_file: str,
    out_file: str,
    log_file: str,
    bridge_dir: str,
    set_proc: Callable[[subprocess.Popen[Any]], None],
) -> int:
    acp_home: str | None = None
    cmd = [agy_bin, "acp", "--stdio", "--sandbox", "--include-default-customizations=false"]
    proc: subprocess.Popen[Any] | None = None
    session: _AcpSession | None = None
    stderr_tail: collections.deque[str] = collections.deque()
    stderr_size = [0]
    stderr_thread: threading.Thread | None = None
    log_fh = open(log_file, "w", encoding="utf-8")

    def redact(text: str) -> str:
        pairs = [
            (bridge_sock, "[REDACTED_BRIDGE]"),
            (token_file, "[REDACTED_BRIDGE]"),
            (bridge_dir, "[REDACTED_BRIDGE]"),
        ]
        if acp_home:
            pairs.append((acp_home, "[REDACTED_ACP_HOME]"))
        for path_value, kind_label in ((bridge_dir, "bridge"), (acp_home, "acp_home")):
            if path_value:
                real = os.path.realpath(path_value)
                if real and real != path_value:
                    pairs.append((real, "[REDACTED_ACP_HOME]" if kind_label == "acp_home" else "[REDACTED_BRIDGE]"))
        result = text
        for value, marker in sorted(pairs, key=lambda pair: len(pair[0]), reverse=True):
            if value:
                result = result.replace(value, marker)
        return result

    def read_stderr() -> None:
        if proc is None or proc.stderr is None:
            return
        try:
            while True:
                chunk = proc.stderr.read(4096)
                if not chunk:
                    return
                text = chunk.decode("utf-8", errors="replace")
                stderr_tail.append(text)
                stderr_size[0] += len(text)
                while stderr_size[0] > 32768 and len(stderr_tail) > 1:
                    stderr_size[0] -= len(stderr_tail.popleft())
        except Exception:
            return

    def error_tail() -> str:
        return "".join(stderr_tail)[-8192:]

    def collect_error_tail() -> str:
        if stderr_thread is not None:
            alive = proc is not None and proc.poll() is None
            stderr_thread.join(timeout=0.05 if alive else 0.5)
        return error_tail()

    try:
        acp_home = _create_private_temp_dir(
            workdir,
            runner_temp,
            prefix="ast-home-",
            label="Antigravity 临时 HOME",
        )
        env = _build_agy_acp_env(acp_home)
        proc = subprocess.Popen(
            cmd,
            cwd=workdir,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            bufsize=0,
            close_fds=True,
        )
        set_proc(proc)
        stderr_thread = threading.Thread(target=read_stderr, daemon=True)
        stderr_thread.start()
        session = _AcpSession(proc, log_fh, workdir)
        init = session.request("initialize", {
            "protocolVersion": ACP_PROTOCOL_VERSION,
            "clientCapabilities": {},
            "clientInfo": {"name": "ai-sota-builder-test", "version": "1.0.0"},
        }, timeout=30)
        if not isinstance(init, dict) or init.get("protocolVersion") != ACP_PROTOCOL_VERSION:
            raise _AcpError("Antigravity ACP initialize 协议版本不受支持")
        capabilities = init.get("agentCapabilities")
        capabilities = capabilities if isinstance(capabilities, dict) else {}
        session_caps = capabilities.get("sessionCapabilities")
        session.can_close = isinstance(session_caps, dict) and "close" in session_caps
        new_result = session.request("session/new", {
            "cwd": os.path.abspath(workdir),
            "mcpServers": [{
                "name": "ai-sota-test",
                "command": py_exec,
                "args": ["-I", mcp_script],
                "env": [
                    {"name": "AI_SOTA_TEST_BRIDGE", "value": bridge_sock},
                    {"name": "AI_SOTA_TEST_TOKEN_FILE", "value": token_file},
                ],
            }],
            # ai-sota-test 仅暴露 1 个极小 schema 工具；显式 eager 加载，避免 1.5.26+ 延迟加载触发读 schema 权限询问。
            "_meta": {"antigravity": {"eagerMcpServers": ["ai-sota-test"]}},
        }, timeout=60)
        if not isinstance(new_result, dict) or not isinstance(new_result.get("sessionId"), str) or not new_result["sessionId"]:
            raise _AcpError("Antigravity ACP session/new 未返回有效 sessionId")
        session.session_id = new_result["sessionId"]
        session.apply_config_updates(new_result)
        models = new_result.get("models")
        if isinstance(models, dict):
            available = models.get("availableModels")
            if isinstance(available, list):
                session.available_models = {
                    item["modelId"]
                    for item in available
                    if isinstance(item, dict) and isinstance(item.get("modelId"), str)
                }
        session.set_mode("accept-edits")
        session.apply_model_effort(
            os.environ.get("TRI_AGENT_AGY_MODEL", "").strip(),
            os.environ.get("TRI_AGENT_AGY_EFFORT", "").strip(),
        )
        with open(prompt_file, encoding="utf-8") as prompt_fh:
            prompt_text = prompt_fh.read()
        session.collect_messages = True
        prompt_result = session.request("session/prompt", {
            "sessionId": session.session_id,
            "prompt": [{"type": "text", "text": prompt_text}],
        }, timeout=None)
        stop_reason = prompt_result.get("stopReason") if isinstance(prompt_result, dict) else None
        if stop_reason != "end_turn":
            raise _AcpError(f"Antigravity ACP 结束原因异常: {stop_reason}")
        final_text = session.final_message_text()
        session.collect_messages = False
        with open(out_file, "w", encoding="utf-8") as out_fh:
            out_fh.write(final_text)
        return 0
    except _AcpError as exc:
        tail = collect_error_tail().strip()
        exit_code = _acp_exception_exit_code(exc, tail)
        error_text = _clean_acp_diagnostic(redact(exc.message))
        event: dict[str, Any] = {"event": "acp_error", "exit_code": exit_code, "error": error_text}
        if tail:
            stderr_text = _clean_acp_diagnostic(redact(tail))
            if stderr_text and stderr_text not in error_text:
                event["stderr"] = stderr_text
        _log_acp_event(log_fh, event)
        return exit_code
    except Exception as exc:
        tail = collect_error_tail().strip()
        error_text = _clean_acp_diagnostic(redact(f"{type(exc).__name__}: {exc}"))
        event = {"event": "acp_error", "exit_code": 1, "error": error_text}
        if tail:
            stderr_text = _clean_acp_diagnostic(redact(tail))
            if stderr_text and stderr_text not in error_text:
                event["stderr"] = stderr_text
        _log_acp_event(log_fh, event)
        return 1
    finally:
        if session is not None:
            session.close_session()
        _terminate_acp_process(proc)
        if stderr_thread is not None:
            stderr_thread.join(timeout=1.0)
        log_fh.close()
        if acp_home:
            shutil.rmtree(acp_home, ignore_errors=True)


KNOWN_OPS = ("js-check", "py-check", "test-file", "test-all")
TEST_LIMIT_SEC = {"test-file": 180, "test-all": 1500}
TEST_RESULTS = {"PASS", "TIMEOUT", "TEST_FAILED", "CANCELLED", "OOM", "CONTAINER_ERROR", "SNAPSHOT_STALE", "CLEANUP_FAILED"}
SAFE_TEST_PATH = re.compile(r"test/[a-zA-Z0-9_-]+[.]test[.]js|discuss/test_[a-zA-Z0-9_]+[.]py")
QUEUEABLE_OPS = frozenset({"js-check", "py-check"})
QUICK_CHECK_QUEUE_MAX_WAIT_SEC = 15.0
QUICK_CHECK_QUEUE_MAX_DEPTH = 16


def _report_slowest_tests(slowest: dict[str, tuple[int, str, str]]) -> None:
    """只展示各类测试的单次峰值，不把目标或耗时明细写入统计事件。"""
    lines = []
    for op, (duration_ms, path, category) in slowest.items():
        limit = TEST_LIMIT_SEC[op]
        target = f"{op} {path}" if op == "test-file" and SAFE_TEST_PATH.fullmatch(path) else op
        reason = category if category in TEST_RESULTS else "其他"
        # 向下取到小数点后一位，避免阈值以下的耗时显示为 80%。
        tenths = duration_ms // limit
        alert = "慢测试（达到硬限 80%） " if tenths >= 800 else ""
        line = (f"Builder 自测最慢目标 {target} ({reason}) "
                f"{duration_ms / 1000:.3f}s / {limit}s ({tenths / 10:.1f}%)")
        print(f"[builder-test] {alert}{line}", file=sys.stderr)
        lines.append(f"- {alert}`{line}`")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if lines and summary:
        try:
            with open(summary, "a", encoding="utf-8") as out:
                print("", *lines, sep="\n", file=out)
        except OSError:
            print("[builder-test] 无法写入自测耗时摘要", file=sys.stderr)


class _QueuedRun:
    __slots__ = ("request_id", "op", "enqueued_mono", "deadline_mono", "granted", "cancelled", "expired", "closed")

    def __init__(self, request_id: str, op: str, now_mono: float, max_wait_sec: float) -> None:
        self.request_id = request_id
        self.op = op
        self.enqueued_mono = now_mono
        self.deadline_mono = now_mono + max_wait_sec
        self.granted = False
        self.cancelled = False
        self.expired = False
        self.closed = False


class _SessionRunQueue:
    """会话级轻量快检（js-check/py-check）有界 FIFO 串行队列；非轻量检查并发直接返回 BUSY。"""

    def __init__(
        self,
        *,
        max_wait_sec: float = QUICK_CHECK_QUEUE_MAX_WAIT_SEC,
        max_depth: int = QUICK_CHECK_QUEUE_MAX_DEPTH,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_wait_sec = float(max_wait_sec)
        self._max_depth = int(max_depth)
        self._clock = clock
        # 锁顺序固定：_handoff_lock -> _cond -> client._state_lock / client._send_lock。
        # _handoff_lock 仅覆盖状态判定与控制套接字单行写入，绝不持锁等待条件变量或远端回执。
        self._handoff_lock = threading.Lock()
        self._cond = threading.Condition()
        self._active_request_id: str | None = None
        self._active_enqueued_mono: float | None = None
        self._active_deadline_mono: float | None = None
        self._active_forwarded = False
        self._active_cancelled_before_forward = False
        self._waiters: collections.deque[_QueuedRun] = collections.deque()
        self._waiters_by_id: dict[str, _QueuedRun] = {}
        self._early_cancelled: dict[str, float] = {}
        self._closed = False

    def _prune_early_cancelled(self, now_mono: float) -> None:
        cutoff = now_mono - 60.0
        stale = [rid for rid, ts in self._early_cancelled.items() if ts < cutoff]
        for rid in stale:
            self._early_cancelled.pop(rid, None)

    def _release_locked(self, request_id: str) -> None:
        if self._active_request_id != request_id:
            return
        self._active_request_id = None
        self._active_enqueued_mono = None
        self._active_deadline_mono = None
        self._active_forwarded = False
        self._active_cancelled_before_forward = False
        now = self._clock()
        while self._waiters:
            nxt = self._waiters.popleft()
            self._waiters_by_id.pop(nxt.request_id, None)
            if nxt.cancelled or nxt.closed or self._closed:
                continue
            if now >= nxt.deadline_mono:
                nxt.expired = True
                continue
            self._active_request_id = nxt.request_id
            self._active_enqueued_mono = nxt.enqueued_mono
            self._active_deadline_mono = nxt.deadline_mono
            self._active_forwarded = False
            self._active_cancelled_before_forward = False
            nxt.granted = True
            self._cond.notify_all()
            return
        self._cond.notify_all()

    def acquire(
        self,
        request_id: str,
        op: str,
        *,
        is_stopped: Callable[[], bool] | None = None,
    ) -> tuple[str, int | None, str]:
        with self._cond:
            now = self._clock()
            self._prune_early_cancelled(now)
            if self._closed or (is_stopped and is_stopped()):
                return "closed", None, "控制连接已关闭"
            if request_id in self._early_cancelled:
                self._early_cancelled.pop(request_id, None)
                if op in QUEUEABLE_OPS:
                    return "busy_cancelled", 0, "轻量检查在执行前已被调用方取消，已中止并返回 BUSY"
                return "cancelled_early", None, "请求在执行前已被调用方取消"
            if request_id == self._active_request_id or request_id in self._waiters_by_id:
                return "busy_immediate", None, "重复的请求标识"
            if self._active_request_id is None and not self._waiters:
                self._active_request_id = request_id
                self._active_enqueued_mono = None
                self._active_deadline_mono = None
                self._active_forwarded = False
                self._active_cancelled_before_forward = False
                return "acquired", None, ""
            if op not in QUEUEABLE_OPS:
                return "busy_immediate", None, "当前会话已有测试正在运行，非轻量检查不排队并立即返回 BUSY"
            if len(self._waiters) >= self._max_depth:
                return "busy_immediate", 0, "轻量检查排队队列已满，立即返回 BUSY"

            entry = _QueuedRun(request_id, op, now, self._max_wait_sec)
            self._waiters.append(entry)
            self._waiters_by_id[request_id] = entry
            try:
                while True:
                    if entry.cancelled:
                        waited_ms = max(0, int(round((self._clock() - entry.enqueued_mono) * 1000)))
                        return "busy_cancelled", waited_ms, "轻量检查排队期间已被调用方取消，已中止并返回 BUSY"
                    if entry.expired:
                        waited_ms = max(0, int(round((self._clock() - entry.enqueued_mono) * 1000)))
                        return (
                            "busy_timeout",
                            waited_ms,
                            f"轻量检查排队等待超过 {self._max_wait_sec:g} 秒上限，已中止并返回 BUSY",
                        )
                    if entry.granted:
                        now_wake = self._clock()
                        waited_ms = max(0, int(round((now_wake - entry.enqueued_mono) * 1000)))
                        if self._active_request_id == request_id and self._active_cancelled_before_forward:
                            self._release_locked(request_id)
                            return "busy_cancelled", waited_ms, "轻量检查排队期间已被调用方取消，已中止并返回 BUSY"
                        if now_wake >= entry.deadline_mono:
                            self._release_locked(request_id)
                            return (
                                "busy_timeout",
                                waited_ms,
                                f"轻量检查排队等待超过 {self._max_wait_sec:g} 秒上限，已中止并返回 BUSY",
                            )
                        return "acquired", waited_ms, ""
                    if self._closed or entry.closed or (is_stopped and is_stopped()):
                        waited_ms = max(0, int(round((self._clock() - entry.enqueued_mono) * 1000)))
                        return "closed", waited_ms, "控制连接已关闭"
                    remaining = entry.deadline_mono - self._clock()
                    if remaining <= 0:
                        waited_ms = max(0, int(round((self._clock() - entry.enqueued_mono) * 1000)))
                        return (
                            "busy_timeout",
                            waited_ms,
                            f"轻量检查排队等待超过 {self._max_wait_sec:g} 秒上限，已中止并返回 BUSY",
                        )
                    self._cond.wait(timeout=min(remaining, 0.2))
            finally:
                if not entry.granted and request_id in self._waiters_by_id:
                    self._waiters_by_id.pop(request_id, None)
                    try:
                        self._waiters.remove(entry)
                    except ValueError:
                        pass

    def coordinate_send(self, payload: dict[str, Any], send_fn: Callable[[], Any]) -> Any:
        """在 _handoff_lock 下原子协调 run/cancel 的状态判定与控制套接字写入顺序。"""
        msg_type = payload.get("type")
        rid = str(payload.get("request_id") or "")
        if msg_type == "cancel":
            with self._handoff_lock:
                with self._cond:
                    entry = self._waiters_by_id.pop(rid, None)
                    if entry is not None:
                        entry.cancelled = True
                        try:
                            self._waiters.remove(entry)
                        except ValueError:
                            pass
                        self._cond.notify_all()
                        return {"type": "cancel", "ok": True, "request_id": rid, "category": "CANCELLED"}
                    if self._active_request_id == rid and not self._active_forwarded:
                        self._active_cancelled_before_forward = True
                        self._cond.notify_all()
                        return {"type": "cancel", "ok": True, "request_id": rid, "category": "CANCELLED"}
                    if self._active_request_id != rid:
                        now = self._clock()
                        self._prune_early_cancelled(now)
                        self._early_cancelled[rid] = now
                return send_fn()

        if msg_type == "run":
            op = payload.get("op")
            path_val = payload.get("path")
            with self._handoff_lock:
                with self._cond:
                    enq = self._active_enqueued_mono
                    deadline = self._active_deadline_mono
                    now = self._clock()
                    waited_ms = max(0, int(round((now - enq) * 1000))) if enq is not None else None
                    if self._closed or self._active_request_id != rid:
                        resp: dict[str, Any] = {
                            "type": "run",
                            "ok": False,
                            "request_id": rid,
                            "op": op,
                            "path": path_val,
                            "started": False,
                            "exit_code": None,
                            "signal": None,
                            "category": "SESSION_CLOSED",
                            "duration_ms": 0,
                            "truncated": False,
                            "summary": "控制连接已关闭",
                        }
                        if waited_ms is not None:
                            resp["queue_wait_ms"] = waited_ms
                        return resp
                    if self._active_cancelled_before_forward:
                        resp = {
                            "type": "run",
                            "ok": False,
                            "request_id": rid,
                            "op": op,
                            "path": path_val,
                            "started": False,
                            "exit_code": None,
                            "signal": None,
                            "category": "BUSY" if op in QUEUEABLE_OPS else "CANCELLED",
                            "duration_ms": 0,
                            "truncated": False,
                            "summary": "轻量检查排队期间已被调用方取消，已中止并返回 BUSY" if op in QUEUEABLE_OPS else "请求在执行前已被调用方取消",
                        }
                        if waited_ms is not None:
                            resp["queue_wait_ms"] = waited_ms
                        return resp
                    if deadline is not None and now >= deadline:
                        return {
                            "type": "run",
                            "ok": False,
                            "request_id": rid,
                            "op": op,
                            "path": path_val,
                            "started": False,
                            "exit_code": None,
                            "signal": None,
                            "category": "BUSY",
                            "duration_ms": 0,
                            "truncated": False,
                            "queue_wait_ms": waited_ms,
                            "summary": f"轻量检查排队等待超过 {self._max_wait_sec:g} 秒上限，已中止并返回 BUSY",
                        }
                pending_or_err = send_fn()
                if not isinstance(pending_or_err, dict):
                    with self._cond:
                        if self._active_request_id == rid:
                            self._active_forwarded = True
                return pending_or_err

        return send_fn()

    def release(self, request_id: str) -> None:
        with self._cond:
            self._release_locked(request_id)

    def close(self) -> None:
        with self._cond:
            self._closed = True
            while self._waiters:
                entry = self._waiters.popleft()
                self._waiters_by_id.pop(entry.request_id, None)
                entry.closed = True
            self._cond.notify_all()


def _write_stats_best_effort(stats_out: str | None, payload: dict[str, Any]) -> None:
    """将自测会话统计 JSON 旁路落盘；写入失败仅告警，绝不中断主流程。"""
    if not stats_out:
        return
    try:
        parent = os.path.dirname(os.path.abspath(stats_out))
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(stats_out, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    except Exception as exc:
        print(f"[builder-test] 自测统计写入失败（已降级忽略）：{type(exc).__name__}", file=sys.stderr)


def _fallback_stats_payload(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    reason: str,
    admission_aborted: bool = False,
    admission_error: str = "",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "schema": 1,
        "stage": _sanitize_field(stage),
        "phase": _sanitize_field(phase),
        "run_id": int(run_id) if isinstance(run_id, int) and run_id > 0 else None,
        "run_attempt": int(run_attempt) if isinstance(run_attempt, int) and run_attempt > 0 else None,
        "status": "fallback_plain",
        "fallback_reason": _sanitize_field(reason, "session_unavailable"),
        "calls": None,
        "total_duration_ms": None,
        "queue_wait_ms": None,
        "pass_count": None,
        "test_failed_count": None,
        "busy_count": None,
        "other_count": None,
        "by_op": {},
    }
    safe_error = _sanitize_diagnostic(admission_error)
    if safe_error:
        payload["admission_error"] = safe_error
    if admission_aborted:
        payload["admission_aborted"] = True
    return payload


def check_required_tests(stage: str, stats_path: str) -> int:
    """按待导出补丁校验隔离会话回执。宿主只读 Git 索引，不加载工作区代码。"""
    paths = subprocess.check_output([
        "git", "diff", "--cached", "--no-renames", "--name-only", "-z", "--diff-filter=ACMT",
    ]).decode("utf-8", "surrogateescape").split("\0")
    required = {p for p in paths if re.fullmatch(r"discuss/test_[A-Za-z0-9_]+\.py", p)}
    if "discuss/worker.py" in paths:
        required.add("discuss/test_worker.py")
    if not required:
        return 0
    try:
        with open(stats_path, encoding="utf-8") as stream:
            stats = json.load(stream)
    except (OSError, ValueError):
        stats = {}
    if not isinstance(stats, dict):
        stats = {}
    sha = stats.get("final_snapshot_sha256")
    passed = stats.get("passed_files", {})
    if (not isinstance(passed, dict) or stats.get("stage") != stage or stats.get("phase") != "code"
            or stats.get("run_id") != int(os.environ["GITHUB_RUN_ID"])
            or stats.get("run_attempt") != int(os.environ["GITHUB_RUN_ATTEMPT"])
            or stats.get("verify_snapshot") != "MATCH"
            or not isinstance(sha, str) or not HEX64_RE.fullmatch(sha)):
        passed = {}
    missing = sorted(path for path in required if not sha or passed.get(path) != sha)
    if missing:
        print("::error::缺少最终快照的隔离 test-file 通过回执，请检查 Runner 准入和自测结果：" + ", ".join(missing))
        return 1
    return 0


def _abort_admission_failure(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    reason: str,
    log_file: str,
    stats_out: str | None,
    detail: str,
    admission_error: str = "",
) -> int:
    """严格准入模式下握手或入口未放行时记录脱敏统计与错误日志，立即阻断启动 Builder。"""
    safe_reason = _sanitize_field(reason, "ADMISSION_DENIED")
    _write_stats_best_effort(
        stats_out,
        _fallback_stats_payload(
            stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
            reason=safe_reason, admission_aborted=True, admission_error=admission_error,
        ),
    )
    msg = f"[builder-test] 严格准入未放行（category={safe_reason}），已中止启动 Builder：{detail}"
    print(f"::error::{msg}", file=sys.stderr)
    if log_file:
        try:
            parent = os.path.dirname(os.path.abspath(log_file))
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(log_file, "a", encoding="utf-8") as log_fh:
                log_fh.write(msg + "\n")
        except OSError:
            pass
    return ADMISSION_FAIL_EXIT_CODE


def _run_with_session(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    workdir: str,
    out_file: str,
    log_file: str,
    runner_temp: str | None,
    control_socket: str,
    mcp_script: str,
    python_bin: str | None,
    plain_run: Callable[[], int],
    build_launch: LaunchBuilder | None = None,
    custom_run: CustomSessionRunner | None = None,
    stats_out: str | None = None,
    require_admission: bool = False,
) -> int:
    """建立独占控制会话与私有桥接套接字，按 CLI 适配器启动进程并在退出后复核快照。"""
    ctrl_sock: socket.socket | None = None
    try:
        ctrl_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        os.set_inheritable(ctrl_sock.fileno(), False)
        ctrl_sock.connect(control_socket)
        _send_json_line(ctrl_sock, {"type": "handshake", "run_id": int(run_id), "run_attempt": int(run_attempt)})
        handshake_resp = _recv_json_line(ctrl_sock, MAX_HANDSHAKE_BYTES, timeout=HANDSHAKE_TIMEOUT_SEC)
    except Exception as exc:
        if ctrl_sock is not None:
            try:
                ctrl_sock.close()
            except OSError:
                pass
        reason = f"handshake_{type(exc).__name__}"
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason=reason, log_file=log_file, stats_out=stats_out,
                detail=f"控制握手不可用（{type(exc).__name__}），不再回退普通路径",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason=reason,
            ),
        )
        print(f"[builder-test] 控制握手不可用（{type(exc).__name__}），降级为原 CI 路径", file=sys.stderr)
        return plain_run()

    if (not isinstance(handshake_resp, dict) or handshake_resp.get("type") != "handshake"
            or handshake_resp.get("ok") is not True):
        try:
            ctrl_sock.close()
        except OSError:
            pass
        cat = _sanitize_field(handshake_resp.get("category") if isinstance(handshake_resp, dict) else "", "ADMISSION_DENIED")
        raw_error = handshake_resp.get("error") if isinstance(handshake_resp, dict) else ""
        host_error = _sanitize_diagnostic(raw_error) if isinstance(raw_error, str) else ""
        if host_error and isinstance(handshake_resp, dict) and handshake_resp.get("truncated") is True and not host_error.endswith("…"):
            host_error = host_error[:239] + "…"
        if require_admission:
            detail = (
                "工作流摘要与宿主机 allowed_workflow_sha256 不一致，请核对 origin/main:.github/workflows/tri-agent-dev.yml 并同步宿主机配置后重跑"
                if cat == "WORKFLOW_DIGEST_MISMATCH"
                else "受控自测入口未放行，不再回退普通路径；请检查宿主机 ai-sota-test 配置与服务状态"
            )
            if host_error:
                detail = f"{detail}；宿主诊断：{host_error}"
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason=cat, log_file=log_file, stats_out=stats_out, detail=detail,
                admission_error=host_error,
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason=cat, admission_error=host_error,
            ),
        )
        print(
            f"[builder-test] 控制准入未放行（category={cat}"
            + (f"，宿主诊断={host_error}" if host_error else "")
            + "），降级为原 CI 路径",
            file=sys.stderr,
        )
        return plain_run()

    py_exec = python_bin or sys.executable or "/usr/bin/python3"
    bridge_dir = _create_bridge_dir(workdir, runner_temp)
    bridge_sock_path = os.path.join(bridge_dir, "bridge.sock")
    token_file = os.path.join(bridge_dir, "token")
    session_token = secrets.token_hex(32)
    server_sock: socket.socket | None = None
    run_queue = _SessionRunQueue(
        max_wait_sec=QUICK_CHECK_QUEUE_MAX_WAIT_SEC,
        max_depth=QUICK_CHECK_QUEUE_MAX_DEPTH,
    )
    client = _ControlClient(ctrl_sock, send_coordinator=run_queue.coordinate_send)
    passed_files: dict[str, str] = {}
    stats_lock = threading.Lock()
    stats: dict[str, Any] = {
        "calls": 0,
        "timeout_count": 0,
        "pass_count": 0,
        "test_failed_count": 0,
        "busy_count": 0,
        "other_count": 0,
        "total_duration_ms": 0,
        "queue_wait_ms": None,
        "by_op": {},
        "last_op": "-",
        "last_category": "-",
        "last_exit": "-",
        "last_test_snapshot_sha256": "-",
    }
    pending: dict[tuple[str, str], str] = {}
    slowest: dict[str, tuple[int, str, str]] = {}
    verify_status, final_snapshot_sha256 = "SKIPPED", "-"
    stop_event = threading.Event()
    proc_state: dict[str, Any] = {"proc": None}

    is_main_thread = threading.current_thread() is threading.main_thread()
    old_sigterm = signal.getsignal(signal.SIGTERM) if is_main_thread else None
    old_sigint = signal.getsignal(signal.SIGINT) if is_main_thread else None

    def _on_signal(signum: int, _frame: Any) -> None:
        stop_event.set()
        run_queue.close()
        prog = proc_state.get("proc")
        if prog is not None and prog.poll() is None:
            try:
                prog.send_signal(signum)
            except OSError:
                pass
        client.close()

    def _set_proc(prog: subprocess.Popen[Any]) -> None:
        proc_state["proc"] = prog

    def _handle_bridge_conn(conn: socket.socket) -> None:
        try:
            req = _recv_json_line(conn, MAX_BRIDGE_REQ_BYTES, timeout=BRIDGE_IO_TIMEOUT_SEC)
            if req is None:
                return
            tok = req.get("token")
            if not isinstance(tok, str) or not secrets.compare_digest(tok, session_token):
                _send_json_line(conn, {"ok": False, "category": "UNAUTHORIZED", "error": "会话令牌无效"})
                return
            msg_type = req.get("type")
            if msg_type not in ("run", "cancel"):
                _send_json_line(conn, {"ok": False, "category": "INVALID_REQUEST", "error": "不支持的桥接消息类型"})
                return
            request_id = req.get("request_id")
            if not isinstance(request_id, str) or not request_id or len(request_id) > 128:
                _send_json_line(conn, {"ok": False, "category": "INVALID_REQUEST", "error": "缺少有效 request_id"})
                return

            if msg_type == "run":
                op = req.get("op")
                if not isinstance(op, str) or not op or len(op) > 32:
                    _send_json_line(conn, {"ok": False, "category": "INVALID_REQUEST", "error": "缺少有效 op"})
                    return
                path_val = req.get("path")
                if path_val is not None and (not isinstance(path_val, str) or len(path_val) > 1024):
                    _send_json_line(conn, {"ok": False, "category": "INVALID_REQUEST", "error": "path 参数无效"})
                    return
                forwarded: dict[str, Any] = {"type": "run", "request_id": request_id, "op": op}
                if path_val is not None:
                    forwarded["path"] = path_val
            else:
                forwarded = {"type": "cancel", "request_id": request_id}

            t0 = time.monotonic()
            if msg_type == "cancel":
                resp = client.request(forwarded, timeout=10)
            else:
                op = forwarded["op"]
                path_for_resp = forwarded.get("path")
                status, waited_ms, reason = run_queue.acquire(
                    request_id,
                    op,
                    is_stopped=lambda: stop_event.is_set() or client._closed,
                )
                if status == "acquired":
                    try:
                        resp = client.request(forwarded, timeout=BRIDGE_CALL_TIMEOUT_SEC)
                        if waited_ms is not None and resp.get("queue_wait_ms") is None:
                            resp = {**resp, "queue_wait_ms": waited_ms}
                    finally:
                        run_queue.release(request_id)
                elif status in ("busy_immediate", "busy_timeout", "busy_cancelled"):
                    resp = {
                        "type": "run",
                        "ok": False,
                        "request_id": request_id,
                        "op": op,
                        "path": path_for_resp,
                        "started": False,
                        "exit_code": None,
                        "signal": None,
                        "category": "BUSY",
                        "duration_ms": 0,
                        "truncated": False,
                        "summary": reason,
                    }
                    if waited_ms is not None:
                        resp["queue_wait_ms"] = waited_ms
                else:
                    resp = {
                        "type": "run",
                        "ok": False,
                        "request_id": request_id,
                        "op": op,
                        "path": path_for_resp,
                        "started": False,
                        "exit_code": None,
                        "signal": None,
                        "category": "CANCELLED" if status == "cancelled_early" else "SESSION_CLOSED",
                        "duration_ms": 0,
                        "truncated": False,
                        "summary": reason,
                    }
                    if waited_ms is not None:
                        resp["queue_wait_ms"] = waited_ms
            elapsed_ms = max(0, int(round((time.monotonic() - t0) * 1000)))
            if msg_type == "run":
                raw_dur = resp.get("duration_ms")
                call_dur_ms = (
                    raw_dur
                    if (isinstance(raw_dur, int) and not isinstance(raw_dur, bool) and raw_dur >= 0)
                    else elapsed_ms
                )
                raw_qw = resp.get("queue_wait_ms")
                call_qw_ms = (
                    raw_qw
                    if (isinstance(raw_qw, int) and not isinstance(raw_qw, bool) and raw_qw >= 0)
                    else None
                )
                cat = _sanitize_field(resp.get("category"))
                op_sanitized = _sanitize_field(forwarded["op"])
                op_key = op_sanitized if op_sanitized in KNOWN_OPS else "other"
                with stats_lock:
                    if (op_key in TEST_LIMIT_SEC and cat in TEST_RESULTS
                            and resp.get("started") is not False
                            and (op_key not in slowest or call_dur_ms > slowest[op_key][0])):
                        slowest[op_key] = (call_dur_ms, path_val or "", cat)
                    # 语法检查和行为测试分开计。同项复测通过才解除提示。
                    target = (op_key, path_val or "")
                    if cat == "PASS":
                        pending.pop(target, None)
                    elif cat != "INVALID_REQUEST":
                        pending[target] = cat
                    if cat == "TIMEOUT":
                        stats["timeout_count"] += 1
                    stats["calls"] += 1
                    stats["total_duration_ms"] += call_dur_ms
                    if call_qw_ms is not None:
                        stats["queue_wait_ms"] = (stats["queue_wait_ms"] or 0) + call_qw_ms
                    op_bucket = stats["by_op"].setdefault(op_key, {
                        "calls": 0,
                        "pass": 0,
                        "test_failed": 0,
                        "busy": 0,
                        "other": 0,
                        "duration_ms": 0,
                        "queue_wait_ms": None,
                    })
                    op_bucket["calls"] += 1
                    op_bucket["duration_ms"] += call_dur_ms
                    if call_qw_ms is not None:
                        op_bucket["queue_wait_ms"] = (op_bucket["queue_wait_ms"] or 0) + call_qw_ms
                    if cat == "PASS":
                        stats["pass_count"] += 1
                        op_bucket["pass"] += 1
                    elif cat == "TEST_FAILED":
                        stats["test_failed_count"] += 1
                        op_bucket["test_failed"] += 1
                    elif cat == "BUSY":
                        stats["busy_count"] += 1
                        op_bucket["busy"] += 1
                    else:
                        stats["other_count"] += 1
                        op_bucket["other"] += 1
                    stats["last_op"] = op_sanitized
                    stats["last_category"] = cat
                    exit_code = resp.get("exit_code")
                    stats["last_exit"] = (
                        str(exit_code) if (isinstance(exit_code, int) and not isinstance(exit_code, bool)) else "-"
                    )
                    snap_sha = resp.get("snapshot_sha256")
                    if op_key == "test-file" and path_val:
                        if (cat == "PASS" and resp.get("started") is True and exit_code == 0
                                and isinstance(snap_sha, str) and HEX64_RE.fullmatch(snap_sha)):
                            passed_files[path_val] = snap_sha
                        else:
                            passed_files.pop(path_val, None)
                    stats["last_test_snapshot_sha256"] = (
                        snap_sha if (isinstance(snap_sha, str) and HEX64_RE.match(snap_sha)) else "-"
                    )
            _send_json_line(conn, resp)
        except Exception as exc:
            try:
                _send_json_line(conn, {"ok": False, "category": "BRIDGE_ERROR", "error": f"桥接请求异常: {type(exc).__name__}"})
            except OSError:
                pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def _accept_loop(srv: socket.socket) -> None:
        srv.settimeout(0.2)
        while not stop_event.is_set():
            try:
                conn, _ = srv.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            os.set_inheritable(conn.fileno(), False)
            t = threading.Thread(target=_handle_bridge_conn, args=(conn,), daemon=True)
            t.start()

    try:
        _write_secret_token(token_file, session_token)
        server_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        os.set_inheritable(server_sock.fileno(), False)
        server_sock.bind(bridge_sock_path)
        os.chmod(bridge_sock_path, 0o600)
        server_sock.listen(16)
        accept_thread = threading.Thread(target=_accept_loop, args=(server_sock,), daemon=True)
        accept_thread.start()

        if is_main_thread:
            signal.signal(signal.SIGTERM, _on_signal)
            signal.signal(signal.SIGINT, _on_signal)

        if custom_run is not None:
            exit_code = custom_run(bridge_sock_path, token_file, py_exec, _set_proc)
        else:
            if build_launch is None:
                raise RuntimeError("缺少会话启动适配器")
            launch_cmd, launch_env, stdin_file, stdout_to_out = build_launch(bridge_sock_path, token_file, py_exec)
            with open(log_file, "w", encoding="utf-8") as log_fh:
                out_fh = open(out_file, "w", encoding="utf-8") if stdout_to_out else log_fh
                try:
                    if stdin_file:
                        with open(stdin_file, "rb") as prompt_fh:
                            proc = subprocess.Popen(
                                launch_cmd,
                                cwd=workdir,
                                stdin=prompt_fh,
                                stdout=out_fh,
                                stderr=log_fh,
                                env=launch_env,
                                close_fds=True,
                            )
                            _set_proc(proc)
                            exit_code = proc.wait()
                    else:
                        proc = subprocess.Popen(
                            launch_cmd,
                            cwd=workdir,
                            stdin=subprocess.DEVNULL,
                            stdout=out_fh,
                            stderr=log_fh,
                            env=launch_env,
                            close_fds=True,
                        )
                        _set_proc(proc)
                        exit_code = proc.wait()
                finally:
                    if stdout_to_out:
                        out_fh.close()

        stop_event.set()
        run_queue.close()
        try:
            server_sock.close()
        except OSError:
            pass
        accept_thread.join(timeout=2.0)

        if not client._closed:
            vresp = client.request({"type": "verify_snapshot"}, timeout=VERIFY_TIMEOUT_SEC)
            verify_status = _sanitize_field(vresp.get("status") or vresp.get("category"), "ERROR")
            vsha = vresp.get("snapshot_sha256")
            if isinstance(vsha, str) and HEX64_RE.match(vsha):
                final_snapshot_sha256 = vsha

        return exit_code
    finally:
        stop_event.set()
        run_queue.close()
        if is_main_thread and old_sigterm is not None:
            signal.signal(signal.SIGTERM, old_sigterm)
        if is_main_thread and old_sigint is not None:
            signal.signal(signal.SIGINT, old_sigint)
        if server_sock is not None:
            try:
                server_sock.close()
            except OSError:
                pass
        client.close()
        shutil.rmtree(bridge_dir, ignore_errors=True)
        # 正常与异常退出使用同一份待复核记录生成统计和注解。
        with stats_lock:
            stats_payload = {
                "schema": 1,
                "stage": _sanitize_field(stage),
                "phase": _sanitize_field(phase),
                "run_id": int(run_id) if isinstance(run_id, int) and run_id > 0 else None,
                "run_attempt": int(run_attempt) if isinstance(run_attempt, int) and run_attempt > 0 else None,
                "status": "ok" if stats["calls"] > 0 else "no_calls",
                "timeout_count": stats["timeout_count"],
                "pending_count": len(pending),
                "calls": stats["calls"],
                "total_duration_ms": stats["total_duration_ms"],
                "queue_wait_ms": stats["queue_wait_ms"],
                "pass_count": stats["pass_count"],
                "test_failed_count": stats["test_failed_count"],
                "busy_count": stats["busy_count"],
                "other_count": stats["other_count"],
                "by_op": stats["by_op"],
                "last_op": stats["last_op"],
                "last_category": stats["last_category"],
                "last_exit": stats["last_exit"],
                "passed_files": dict(passed_files),
                "verify_snapshot": verify_status,
                "last_test_snapshot_sha256": stats["last_test_snapshot_sha256"],
                "final_snapshot_sha256": final_snapshot_sha256,
            }
            print(
                f"[builder-test] session stage={_sanitize_field(stage)} calls={stats['calls']} "
                f"last_op={stats['last_op']} last_category={stats['last_category']} "
                f"last_exit={stats['last_exit']} last_test_snapshot_sha256={stats['last_test_snapshot_sha256']} "
                f"verify_snapshot={verify_status} final_snapshot_sha256={final_snapshot_sha256}",
                file=sys.stderr,
            )
            _report_slowest_tests(slowest)
            # 不把路径写入统计事件。注解仅展示受限的测试文件名，不输出工具原文。
            for (op, path), category in list(pending.items())[:8]:
                name = path if SAFE_TEST_PATH.fullmatch(path) else ""
                reason = category if category in {"TIMEOUT", "TEST_FAILED", "BUSY", "CANCELLED"} else "未完成"
                label = " ".join(filter(None, (op, name)))
                print(f"::warning::Builder 自测待复核 {label} ({reason})，以正式 CI 为准", file=sys.stderr)
        _write_stats_best_effort(stats_out, stats_payload)


def run_opencode_with_session(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    workdir: str,
    out_file: str,
    log_file: str,
    opencode_cmd: list[str],
    runner_temp: str | None = None,
    control_socket: str = CONTROL_SOCKET,
    mcp_script: str = MCP_SCRIPT,
    python_bin: str | None = None,
    stats_out: str | None = None,
    require_admission: bool = False,
) -> int:
    """运行受控 OpenCode 会话；入口未就绪或握手被拒时回退无 MCP 原配置（strict 时直接阻断）。"""
    if stage not in ("build", "revise", "ci-fix") or phase != "code" or run_id <= 0 or run_attempt <= 0:
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="non_target_stage", log_file=log_file, stats_out=stats_out,
                detail="非受控自测目标阶段或运行参数无效",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="non_target_stage"),
        )
        print("[builder-test] 非目标阶段或运行参数，保持无本地工具原路径", file=sys.stderr)
        return _run_plain_opencode(opencode_cmd, workdir, out_file, log_file, build_opencode_base_config())

    if not os.path.isfile(mcp_script):
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="missing_mcp_script", log_file=log_file, stats_out=stats_out,
                detail="未检测到宿主机受控 MCP 程序，不再回退普通路径",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="missing_mcp_script"),
        )
        print("[builder-test] 未检测到本地 MCP 程序，保持原路径", file=sys.stderr)
        return _run_plain_opencode(opencode_cmd, workdir, out_file, log_file, build_opencode_base_config())

    def build_launch(bridge_sock: str, token_file: str, py_exec: str) -> tuple[list[str], dict[str, str], str | None, bool]:
        merged_cfg = build_opencode_mcp_config(
            mcp_script=mcp_script,
            bridge_sock=bridge_sock,
            token_file=token_file,
            python_bin=py_exec,
        )
        env = os.environ.copy()
        env["OPENCODE_CONFIG_CONTENT"] = json.dumps(merged_cfg, ensure_ascii=False, separators=(",", ":"))
        return opencode_cmd, env, None, True

    return _run_with_session(
        stage=stage,
        phase=phase,
        run_id=run_id,
        run_attempt=run_attempt,
        workdir=workdir,
        out_file=out_file,
        log_file=log_file,
        runner_temp=runner_temp,
        control_socket=control_socket,
        mcp_script=mcp_script,
        python_bin=python_bin,
        plain_run=lambda: _run_plain_opencode(
            opencode_cmd, workdir, out_file, log_file, build_opencode_base_config()
        ),
        build_launch=build_launch,
        stats_out=stats_out,
        require_admission=require_admission,
    )


def run_codex_with_session(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    workdir: str,
    out_file: str,
    log_file: str,
    prompt_file: str,
    codex_cmd: list[str],
    runner_temp: str | None = None,
    control_socket: str = CONTROL_SOCKET,
    mcp_script: str = MCP_SCRIPT,
    python_bin: str | None = None,
    stats_out: str | None = None,
    require_admission: bool = False,
) -> int:
    """运行受控 Codex 会话；入口未就绪或握手被拒时回退原始 exec 参数（strict 时直接阻断）。"""
    if stage not in ("build", "revise", "ci-fix") or phase != "code" or run_id <= 0 or run_attempt <= 0:
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="non_target_stage", log_file=log_file, stats_out=stats_out,
                detail="非受控自测目标阶段或运行参数无效",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="non_target_stage"),
        )
        print("[builder-test] 非目标阶段或运行参数，保持无本地工具原路径", file=sys.stderr)
        return _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file)

    if not os.path.isfile(mcp_script):
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="missing_mcp_script", log_file=log_file, stats_out=stats_out,
                detail="未检测到宿主机受控 MCP 程序，不再回退普通路径",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="missing_mcp_script"),
        )
        print("[builder-test] 未检测到本地 MCP 程序，保持原路径", file=sys.stderr)
        return _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file)

    if len(codex_cmd) < 2 or codex_cmd[1] != "exec":
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="invalid_codex_cmd", log_file=log_file, stats_out=stats_out,
                detail="Codex 会话命令缺少 exec 子命令",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="invalid_codex_cmd"),
        )
        print("[builder-test] Codex 会话命令缺少 exec 子命令，保持原路径", file=sys.stderr)
        return _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file)

    def build_launch(bridge_sock: str, token_file: str, py_exec: str) -> tuple[list[str], dict[str, str], str | None, bool]:
        mcp_args = build_codex_mcp_args(
            mcp_script=mcp_script,
            bridge_sock=bridge_sock,
            token_file=token_file,
            python_bin=py_exec,
        )
        launch_cmd = build_codex_session_cmd(codex_cmd, mcp_args)
        return launch_cmd, os.environ.copy(), prompt_file, False

    return _run_with_session(
        stage=stage,
        phase=phase,
        run_id=run_id,
        run_attempt=run_attempt,
        workdir=workdir,
        out_file=out_file,
        log_file=log_file,
        runner_temp=runner_temp,
        control_socket=control_socket,
        mcp_script=mcp_script,
        python_bin=python_bin,
        plain_run=lambda: _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file),
        build_launch=build_launch,
        stats_out=stats_out,
        require_admission=require_admission,
    )


def run_antigravity_with_session(
    *,
    stage: str,
    phase: str,
    run_id: int,
    run_attempt: int,
    workdir: str,
    out_file: str,
    log_file: str,
    prompt_file: str,
    agy_bin: str,
    runner_temp: str | None = None,
    control_socket: str = CONTROL_SOCKET,
    mcp_script: str = MCP_SCRIPT,
    python_bin: str | None = None,
    stats_out: str | None = None,
    require_admission: bool = False,
) -> int:
    """运行受控 Antigravity ACP 会话；入口未就绪或握手被拒时回退原 --print 路径（strict 时直接阻断）。"""
    def plain_run() -> int:
        return _run_plain_antigravity(agy_bin, workdir, prompt_file, out_file, log_file)

    if stage not in ("build", "revise", "ci-fix") or phase != "code" or run_id <= 0 or run_attempt <= 0:
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="non_target_stage", log_file=log_file, stats_out=stats_out,
                detail="非受控自测目标阶段或运行参数无效",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="non_target_stage"),
        )
        print("[builder-test] 非目标阶段或运行参数，保持无本地工具原路径", file=sys.stderr)
        return plain_run()

    if not os.path.isfile(mcp_script):
        if require_admission:
            return _abort_admission_failure(
                stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt,
                reason="missing_mcp_script", log_file=log_file, stats_out=stats_out,
                detail="未检测到宿主机受控 MCP 程序，不再回退普通路径",
            )
        _write_stats_best_effort(
            stats_out,
            _fallback_stats_payload(stage=stage, phase=phase, run_id=run_id, run_attempt=run_attempt, reason="missing_mcp_script"),
        )
        print("[builder-test] 未检测到本地 MCP 程序，保持原路径", file=sys.stderr)
        return plain_run()

    if not agy_bin:
        print("[builder-test] 缺少 Antigravity CLI 路径，保持原路径", file=sys.stderr)
        return 2

    def custom_run(
        bridge_sock: str,
        token_file: str,
        py_exec: str,
        set_proc: Callable[[subprocess.Popen[Any]], None],
    ) -> int:
        return _run_antigravity_acp_turn(
            agy_bin=agy_bin,
            bridge_sock=bridge_sock,
            token_file=token_file,
            py_exec=py_exec,
            mcp_script=mcp_script,
            workdir=workdir,
            runner_temp=runner_temp,
            prompt_file=prompt_file,
            out_file=out_file,
            log_file=log_file,
            bridge_dir=os.path.dirname(bridge_sock),
            set_proc=set_proc,
        )

    return _run_with_session(
        stage=stage,
        phase=phase,
        run_id=run_id,
        run_attempt=run_attempt,
        workdir=workdir,
        out_file=out_file,
        log_file=log_file,
        runner_temp=runner_temp,
        control_socket=control_socket,
        mcp_script=mcp_script,
        python_bin=python_bin,
        plain_run=plain_run,
        custom_run=custom_run,
        stats_out=stats_out,
        require_admission=require_admission,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="代码 Builder 受控自测会话桥接层")
    parser.add_argument("--cli", choices=["opencode", "codex", "antigravity"], default="opencode")
    parser.add_argument("--stage", required=True, choices=["build", "revise", "ci-fix"])
    parser.add_argument("--phase", required=True)
    parser.add_argument("--run-id", required=True, type=int)
    parser.add_argument("--run-attempt", required=True, type=int)
    parser.add_argument("--workdir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--runner-temp", default="")
    parser.add_argument("--stdin-file", default="")
    parser.add_argument("--stats-out", default="")
    parser.add_argument("--require-admission", action="store_true")
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    cmd = list(args.cmd)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        print("缺少要执行的 Builder CLI 命令", file=sys.stderr)
        return 2
    stats_out = args.stats_out or None
    # 生产 CLI 强制只使用硬编码系统控制路径，不从环境或命令行读取路径覆写。
    if args.cli == "codex":
        if not args.stdin_file or not os.path.isfile(args.stdin_file):
            print("Codex 受控会话缺少有效提示词文件", file=sys.stderr)
            return 2
        return run_codex_with_session(
            stage=args.stage,
            phase=args.phase,
            run_id=args.run_id,
            run_attempt=args.run_attempt,
            workdir=args.workdir,
            out_file=args.out,
            log_file=args.log,
            prompt_file=args.stdin_file,
            codex_cmd=cmd,
            runner_temp=args.runner_temp or None,
            control_socket=CONTROL_SOCKET,
            mcp_script=MCP_SCRIPT,
            stats_out=stats_out,
            require_admission=args.require_admission,
        )
    if args.cli == "antigravity":
        if not args.stdin_file or not os.path.isfile(args.stdin_file):
            print("Antigravity 受控会话缺少有效提示词文件", file=sys.stderr)
            return 2
        if len(cmd) != 1:
            print("Antigravity 受控会话只接受单个 CLI 路径参数", file=sys.stderr)
            return 2
        return run_antigravity_with_session(
            stage=args.stage,
            phase=args.phase,
            run_id=args.run_id,
            run_attempt=args.run_attempt,
            workdir=args.workdir,
            out_file=args.out,
            log_file=args.log,
            prompt_file=args.stdin_file,
            agy_bin=cmd[0],
            runner_temp=args.runner_temp or None,
            control_socket=CONTROL_SOCKET,
            mcp_script=MCP_SCRIPT,
            stats_out=stats_out,
            require_admission=args.require_admission,
        )
    return run_opencode_with_session(
        stage=args.stage,
        phase=args.phase,
        run_id=args.run_id,
        run_attempt=args.run_attempt,
        workdir=args.workdir,
        out_file=args.out,
        log_file=args.log,
        opencode_cmd=cmd,
        runner_temp=args.runner_temp or None,
        control_socket=CONTROL_SOCKET,
        mcp_script=MCP_SCRIPT,
        stats_out=stats_out,
        require_admission=args.require_admission,
    )


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--check-required":
        sys.exit(check_required_tests(sys.argv[2], sys.argv[3]))
    sys.exit(main())

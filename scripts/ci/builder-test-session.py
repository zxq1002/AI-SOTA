#!/usr/bin/env python3
"""
代码阶段 Builder（OpenCode / Codex）受控自测会话桥接层（纯 Python 3 标准库）。

职责：
1. 在受控 build/revise 专用步骤内，独占连接主机可信测试入口 Unix 套接字；
2. 仅发送正整数 run_id 与 run_attempt 进行会话握手（拒绝凭据/角色等自述字段）；
3. 握手成功时在工作区外创建 0700 临时目录与会话级 bridge socket / 随机令牌：
   - OpenCode：保留原有 4 条 deny 权限（含 shell deny），按 OpenCode v2.5.1 规范合入
     `mcp.servers.ai-sota-test`、`policies` (`mcp.use`) 与 `<server>_<tool>` 权限规则后启动 OpenCode；
   - Codex：在 `exec` 参数中追加 `--ignore-user-config` 与仅含 `ai-sota-test` 的
     `-c mcp_servers.ai-sota-test.*` 覆盖，保留原 workspace-write 沙箱与输出参数，并屏蔽
     用户配置及未受信任工作区配置；
   Antigravity 的 agy --print 模式（含 --settings）无会话级 MCP 配置入口且工作区
   `.agents/mcp_config.json` 可被 Builder 写入；agy 内置 agy acp 虽支持会话级 mcpServers 注入，
   但偏离方案 §4.6 当前的 --print/stream-json 约定，本片保持关闭，由 run-agent.sh 走原路径，
   不从全局或工作区配置注入；
4. 转发允许列表内（run/cancel）工具请求并屏蔽底层套接字与令牌细节；每次 `run` 覆盖完整结果元组，
   CLI 退出后单独执行一次快照复核（verify_snapshot）并在脱敏摘要中将上次自测哈希与最终工作树哈希分开记录；
5. 主机入口不可用、握手失败或异常时安全降级回原始 CLI 路径，不放宽任何沙箱边界。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
from typing import Any, Callable

# 生产固定路径常量：严禁通过环境变量或参数覆写。
CONTROL_SOCKET = "/run/ai-sota-test/control.sock"
MCP_SCRIPT = "/usr/local/lib/ai-sota-test/mcp.py"

HANDSHAKE_TIMEOUT_SEC = 35.0
BRIDGE_IO_TIMEOUT_SEC = 10.0
BRIDGE_CALL_TIMEOUT_SEC = 1500.0
VERIFY_TIMEOUT_SEC = 15.0
MAX_HANDSHAKE_BYTES = 65536
MAX_BRIDGE_REQ_BYTES = 65536
MAX_CONTROL_LINE_BYTES = 131072
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._:/-]+$")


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
        "-c", "mcp_servers.ai-sota-test.tool_timeout_sec=1500",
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


def _create_bridge_dir(workdir: str, runner_temp: str | None) -> str:
    """在工作区之外创建仅属当前用户的 0700 临时目录承载 bridge socket 与令牌（确保 AF_UNIX 路径长度在跨平台安全上限内）。"""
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
    last_err: Exception | None = None
    for parent in candidates:
        try:
            d = tempfile.mkdtemp(prefix="ast-", dir=parent)
            if len(os.path.join(d, "bridge.sock").encode("utf-8")) > 95:
                shutil.rmtree(d, ignore_errors=True)
                continue
            os.chmod(d, 0o700)
            return d
        except OSError as exc:
            last_err = exc
    raise RuntimeError(f"无法创建会话桥接临时目录: {last_err}")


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


class _ControlClient:
    """在单条独占控制连接上串行发送、按消息类型和 request_id 多路复用等待响应的线程安全客户端。"""

    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock
        self._sock.settimeout(None)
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

    def request(self, payload: dict[str, Any], *, timeout: float | None = None) -> dict[str, Any]:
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

        if not ev.wait(timeout=timeout):
            with self._state_lock:
                self._waiters.pop(key, None)
            return {"ok": False, "category": "SESSION_TIMEOUT", "error": "控制入口响应超时"}
        return box.get("resp", {"ok": False, "category": "SESSION_CLOSED", "error": "无响应"})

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


# build_launch(bridge_sock, token_file, python_exec) ->
#   (launch_cmd, launch_env, stdin_file_or_none, stdout_to_out_file)
LaunchBuilder = Callable[[str, str, str], tuple[list[str], dict[str, str], str | None, bool]]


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
    build_launch: LaunchBuilder,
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
        print(f"[builder-test] 控制握手不可用（{type(exc).__name__}），降级为原 CI 路径", file=sys.stderr)
        return plain_run()

    if (not isinstance(handshake_resp, dict) or handshake_resp.get("type") != "handshake"
            or handshake_resp.get("ok") is not True):
        try:
            ctrl_sock.close()
        except OSError:
            pass
        cat = _sanitize_field(handshake_resp.get("category") if isinstance(handshake_resp, dict) else "", "ADMISSION_DENIED")
        print(f"[builder-test] 控制准入未放行（category={cat}），降级为原 CI 路径", file=sys.stderr)
        return plain_run()

    py_exec = python_bin or sys.executable or "/usr/bin/python3"
    bridge_dir = _create_bridge_dir(workdir, runner_temp)
    bridge_sock_path = os.path.join(bridge_dir, "bridge.sock")
    token_file = os.path.join(bridge_dir, "token")
    session_token = secrets.token_hex(32)
    server_sock: socket.socket | None = None
    client = _ControlClient(ctrl_sock)
    stats_lock = threading.Lock()
    stats: dict[str, Any] = {
        "calls": 0,
        "last_op": "-",
        "last_category": "-",
        "last_exit": "-",
        "last_test_snapshot_sha256": "-",
    }
    stop_event = threading.Event()
    proc: subprocess.Popen[Any] | None = None

    is_main_thread = threading.current_thread() is threading.main_thread()
    old_sigterm = signal.getsignal(signal.SIGTERM) if is_main_thread else None
    old_sigint = signal.getsignal(signal.SIGINT) if is_main_thread else None

    def _on_signal(signum: int, _frame: Any) -> None:
        stop_event.set()
        if proc is not None and proc.poll() is None:
            try:
                proc.send_signal(signum)
            except OSError:
                pass
        client.close()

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

            resp = client.request(forwarded, timeout=10 if msg_type == "cancel" else BRIDGE_CALL_TIMEOUT_SEC)
            if msg_type == "run":
                with stats_lock:
                    stats["calls"] += 1
                    stats["last_op"] = _sanitize_field(forwarded["op"])
                    stats["last_category"] = _sanitize_field(resp.get("category"))
                    exit_code = resp.get("exit_code")
                    stats["last_exit"] = (
                        str(exit_code) if (isinstance(exit_code, int) and not isinstance(exit_code, bool)) else "-"
                    )
                    snap_sha = resp.get("snapshot_sha256")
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
                    exit_code = proc.wait()
            finally:
                if stdout_to_out:
                    out_fh.close()

        stop_event.set()
        try:
            server_sock.close()
        except OSError:
            pass
        accept_thread.join(timeout=2.0)

        verify_status = "SKIPPED"
        final_snapshot_sha256 = "-"
        if not client._closed:
            vresp = client.request({"type": "verify_snapshot"}, timeout=VERIFY_TIMEOUT_SEC)
            verify_status = _sanitize_field(vresp.get("status") or vresp.get("category"), "ERROR")
            vsha = vresp.get("snapshot_sha256")
            if isinstance(vsha, str) and HEX64_RE.match(vsha):
                final_snapshot_sha256 = vsha

        with stats_lock:
            print(
                f"[builder-test] session stage={_sanitize_field(stage)} calls={stats['calls']} "
                f"last_op={stats['last_op']} last_category={stats['last_category']} "
                f"last_exit={stats['last_exit']} last_test_snapshot_sha256={stats['last_test_snapshot_sha256']} "
                f"verify_snapshot={verify_status} final_snapshot_sha256={final_snapshot_sha256}",
                file=sys.stderr,
            )
        return exit_code
    finally:
        stop_event.set()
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
) -> int:
    """运行受控 OpenCode 会话；入口未就绪或握手被拒时安全回退无 MCP 的原配置。"""
    if stage not in ("build", "revise") or phase != "code" or run_id <= 0 or run_attempt <= 0:
        print("[builder-test] 非目标阶段或运行参数，保持无本地工具原路径", file=sys.stderr)
        return _run_plain_opencode(opencode_cmd, workdir, out_file, log_file, build_opencode_base_config())

    if not os.path.isfile(mcp_script):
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
) -> int:
    """运行受控 Codex 会话；入口未就绪或握手被拒时回退原始 exec 参数与用户配置。"""
    if stage not in ("build", "revise") or phase != "code" or run_id <= 0 or run_attempt <= 0:
        print("[builder-test] 非目标阶段或运行参数，保持无本地工具原路径", file=sys.stderr)
        return _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file)

    if not os.path.isfile(mcp_script):
        print("[builder-test] 未检测到本地 MCP 程序，保持原路径", file=sys.stderr)
        return _run_plain_codex(codex_cmd, workdir, out_file, log_file, prompt_file)

    if len(codex_cmd) < 2 or codex_cmd[1] != "exec":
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
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="代码 Builder 受控自测会话桥接层")
    parser.add_argument("--cli", choices=["opencode", "codex"], default="opencode")
    parser.add_argument("--stage", required=True, choices=["build", "revise"])
    parser.add_argument("--phase", required=True)
    parser.add_argument("--run-id", required=True, type=int)
    parser.add_argument("--run-attempt", required=True, type=int)
    parser.add_argument("--workdir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--runner-temp", default="")
    parser.add_argument("--stdin-file", default="")
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    cmd = list(args.cmd)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        print("缺少要执行的 Builder CLI 命令", file=sys.stderr)
        return 2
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
    )


if __name__ == "__main__":
    sys.exit(main())

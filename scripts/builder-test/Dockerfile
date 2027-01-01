# syntax=docker/dockerfile:1
# AI-SOTA Builder 隔离自测共享镜像（固定 Debian Bookworm slim + Node 26.15.0 linux/amd64 摘要）
# 构建上下文仅包含依赖清单、vendor 脚本与测试镜像构建文件，不含完整仓库源码或凭据。

FROM --platform=linux/amd64 node@sha256:da84d761a68a1237f1305159c7230fb84b9b8f9c1ad14b59be8042c853902a40 AS deps

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY . /build

RUN set -eu; \
  if find /build -type l | grep -q .; then \
    echo "构建上下文禁止包含符号链接" >&2; \
    exit 1; \
  fi; \
  mkdir -p /opt/ai-sota-deps; \
  python3 -I /build/scripts/builder-test/fingerprint.py compute --root /build --output /opt/ai-sota-deps/deps-hash.txt; \
  grep -Eq '^[0-9a-f]{64}$' /opt/ai-sota-deps/deps-hash.txt; \
  npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/; \
  node /build/scripts/vendor.mjs; \
  test -s /build/public/vendor/mermaid.min.js; \
  cp -a /build/node_modules /opt/ai-sota-deps/node_modules; \
  mkdir -p /opt/ai-sota-deps/public; \
  cp -a /build/public/vendor /opt/ai-sota-deps/public/vendor; \
  npm cache clean --force; \
  rm -rf /build /root/.npm

FROM --platform=linux/amd64 node@sha256:da84d761a68a1237f1305159c7230fb84b9b8f9c1ad14b59be8042c853902a40

LABEL org.opencontainers.image.source="https://github.com/zxq1002/AI-SOTA" \
      org.opencontainers.image.description="AI-SOTA isolated builder test image"

RUN DEBIAN_FRONTEND=noninteractive apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 git ca-certificates jq curl tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/ai-sota-deps /usr/local/lib/ai-sota-test /snapshot /work \
  && chown node:node /work

COPY --from=deps /opt/ai-sota-deps /opt/ai-sota-deps

COPY <<'PY' /usr/local/lib/ai-sota-test/container-run.py
#!/usr/bin/env python3
"""
AI-SOTA 测试容器内置受控执行入口。
从只读 /snapshot 安全复制普通文件到可写 /work，为测试创建一次性无远端 Git 夹具，
接入预装的 /opt/ai-sota-deps 依赖，然后以固定 argv 执行白名单检查命令。
"""
from __future__ import annotations

import os
import re
import shutil
import signal
import stat
import subprocess
import sys
from pathlib import Path

DEFAULT_SNAPSHOT_DIR = Path("/snapshot")
DEFAULT_WORK_DIR = Path("/work")
DEFAULT_DEPS_DIR = Path("/opt/ai-sota-deps")
DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin"
DEFAULT_NODE_BIN = "/usr/local/bin/node"
DEFAULT_PYTHON_BIN = sys.executable
DEFAULT_CGROUP_DIR = Path("/sys/fs/cgroup")

ALLOWED_OPS = frozenset({"js-check", "py-check", "test-file", "test-all"})
INTERNAL_TIMEOUTS = {"js-check": 30, "py-check": 30, "test-file": 180, "test-all": 1500}
SHELL_BAD_RE = re.compile(r"""[*?\[\]{}|;&$><`'"]""")
TEST_JS_FILE_RE = re.compile(r"^test/([^/]+\.test\.js)$")
TEST_PY_FILE_RE = re.compile(r"^discuss/(test_[A-Za-z0-9_]+\.py)$")
TEST_FILE_RE = TEST_JS_FILE_RE
CROSS_REPO_COMPAT_PATH = "discuss/test_discussion_compat.py"


class ContainerRunError(ValueError):
    """非法操作或路径校验失败。"""


def validate_rel_path(op: str, rel_path: str | None) -> str | None:
    """校验操作与可选相对路径白名单。"""
    if op not in ALLOWED_OPS:
        raise ContainerRunError(f"不支持的操作: {op!r}")

    if op == "test-all":
        if rel_path is not None:
            raise ContainerRunError("test-all 不接受路径参数")
        return None

    if not rel_path or not isinstance(rel_path, str):
        raise ContainerRunError(f"{op} 需要提供目标相对路径")
    if rel_path.startswith("/") or "\\" in rel_path or SHELL_BAD_RE.search(rel_path):
        raise ContainerRunError(f"非法路径字符: {rel_path!r}")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in rel_path):
        raise ContainerRunError(f"路径包含控制字符: {rel_path!r}")

    parts = rel_path.split("/")
    for part in parts:
        if not part or part in (".", "..") or part.startswith("-"):
            raise ContainerRunError(f"非法路径段: {rel_path!r}")

    if op == "js-check":
        if not rel_path.endswith((".js", ".mjs", ".cjs")):
            raise ContainerRunError(f"js-check 仅允许 .js/.mjs/.cjs 文件: {rel_path!r}")
    elif op == "py-check":
        if not rel_path.endswith(".py"):
            raise ContainerRunError(f"py-check 仅允许 .py 文件: {rel_path!r}")
    elif op == "test-file":
        m_js = TEST_JS_FILE_RE.fullmatch(rel_path)
        m_py = TEST_PY_FILE_RE.fullmatch(rel_path)
        if not ((m_js and not m_js.group(1).startswith(".")) or m_py):
            raise ContainerRunError(f"test-file 仅允许 test/ 直属非隐藏 .test.js 或 discuss/ 直属 test_*.py 文件: {rel_path!r}")

    return rel_path


def _ensure_safe_target(snapshot_dir: Path, rel_path: str) -> Path:
    parts = rel_path.split("/")
    cur = snapshot_dir
    for idx, part in enumerate(parts):
        cur = cur / part
        is_last = idx == len(parts) - 1
        try:
            st = os.lstat(cur)
        except OSError as exc:
            raise ContainerRunError(f"快照中不存在目标路径 {rel_path!r}: {exc}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise ContainerRunError(f"拒绝快照符号链接: {rel_path!r}")
        if is_last:
            if not stat.S_ISREG(st.st_mode):
                raise ContainerRunError(f"目标路径不是普通文件: {rel_path!r}")
        else:
            if not stat.S_ISDIR(st.st_mode):
                raise ContainerRunError(f"中间路径不是目录: {rel_path!r}")
    return cur


def _copy_regular_file(src: Path, dst: Path) -> None:
    st = os.lstat(src)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ContainerRunError(f"拒绝非普通文件: {src}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst, follow_symlinks=False)
    mode = 0o755 if (st.st_mode & stat.S_IXUSR) else 0o644
    os.chmod(dst, mode)


def _raise_walk_error(exc: OSError) -> None:
    raise ContainerRunError(f"快照目录扫描失败: {exc}") from exc


def _copy_snapshot_tree(snapshot_dir: Path, work_dir: Path) -> None:
    snap_st = os.lstat(snapshot_dir)
    if stat.S_ISLNK(snap_st.st_mode) or not stat.S_ISDIR(snap_st.st_mode):
        raise ContainerRunError("快照根目录必须是真实目录")

    for dirpath, dirnames, filenames in os.walk(
        snapshot_dir,
        topdown=True,
        followlinks=False,
        onerror=_raise_walk_error,
    ):
        dp = Path(dirpath)
        rel_dir = dp.relative_to(snapshot_dir)
        # 按名称排序并校验每一级子目录非符号链接且非特殊文件
        dirnames.sort()
        filenames.sort()
        for dname in dirnames:
            dpath = dp / dname
            dst = os.lstat(dpath)
            if stat.S_ISLNK(dst.st_mode) or not stat.S_ISDIR(dst.st_mode):
                raise ContainerRunError(f"拒绝快照内非普通目录或符号链接: {dpath}")
            (work_dir / rel_dir / dname).mkdir(parents=True, exist_ok=True)
        for fname in filenames:
            fpath = dp / fname
            _copy_regular_file(fpath, work_dir / rel_dir / fname)


def _enumerate_test_files(snapshot_dir: Path) -> list[str]:
    test_dir = snapshot_dir / "test"
    try:
        st = os.lstat(test_dir)
    except OSError as exc:
        raise ContainerRunError(f"快照缺少 test/ 目录: {exc}") from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise ContainerRunError("test/ 必须是普通目录")

    files: list[str] = []
    for entry in sorted(os.listdir(test_dir)):
        if not entry.endswith(".test.js"):
            continue
        rel = validate_rel_path("test-file", f"test/{entry}")
        assert rel is not None
        p = test_dir / entry
        est = os.lstat(p)
        if stat.S_ISLNK(est.st_mode) or not stat.S_ISREG(est.st_mode):
            raise ContainerRunError(f"{rel} 包含符号链接或非普通文件")
        files.append(rel)
    if not files:
        raise ContainerRunError("test/ 目录下未找到 *.test.js 测试文件")
    return files


def _clean_work_dir(work_dir: Path) -> None:
    work_dir.mkdir(parents=True, exist_ok=True)
    for child in list(work_dir.iterdir()):
        if child.is_symlink() or not child.is_dir():
            child.unlink()
        else:
            shutil.rmtree(child)


def _build_clean_env(tmp_dir: Path, *, path_env: str = DEFAULT_PATH) -> dict[str, str]:
    home_dir = tmp_dir / "home"
    pycache_dir = tmp_dir / "pycache"
    home_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(home_dir, 0o700)
    pycache_dir.mkdir(parents=True, exist_ok=True)
    return {
        "PATH": path_env,
        "HOME": str(home_dir),
        "TMPDIR": str(tmp_dir),
        "PYTHONPYCACHEPREFIX": str(pycache_dir),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "NODE_ENV": "test",
        "NODE_OPTIONS": "--max-old-space-size=384",
        "CI": "1",
        "TZ": "Asia/Shanghai",
    }


def _log_cgroup_peaks(cgroup_dir: Path = DEFAULT_CGROUP_DIR) -> None:
    """尽最大努力读取当前容器 cgroup v2 资源峰值，便于校准 2C/1G 主机上限。"""
    metrics = []
    for name in ("memory.peak", "memory.swap.peak", "pids.peak"):
        p = cgroup_dir / name
        try:
            if p.is_file():
                metrics.append(f"{name}={p.read_text(encoding='utf-8').strip()}")
        except OSError:
            pass
    if metrics:
        print(f"[builder-test] cgroup {' '.join(metrics)}", file=sys.stderr)


def _read_memory_events(cgroup_dir: Path = DEFAULT_CGROUP_DIR) -> dict[str, int]:
    """读取当前容器 cgroup v2 memory.events 事件计数；不可读时返回空字典。"""
    events: dict[str, int] = {}
    p = cgroup_dir / "memory.events"
    try:
        text = p.read_text(encoding='utf-8')
    except OSError:
        return events
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].isdigit():
            events[parts[0]] = int(parts[1])
    return events


def _log_oom_diagnosis(op: str, rc: int, cgroup_dir: Path = DEFAULT_CGROUP_DIR) -> None:
    """test-all 失败时结合 memory.events 输出 OOM 诊断，避免只看到无上下文的 'test failed'。"""
    if op != "test-all" or rc == 0:
        return
    events = _read_memory_events(cgroup_dir)
    if events:
        fields = ("oom", "oom_kill", "oom_group_kill", "max")
        summary = " ".join(f"{name}={events[name]}" for name in fields if name in events)
        print(f"[builder-test] cgroup memory.events {summary}".rstrip(), file=sys.stderr)
    oom_kills = events.get("oom_kill", 0) + events.get("oom_group_kill", 0)
    if rc == 137 or oom_kills > 0:
        if oom_kills > 0:
            detail = (
                f"检测到 cgroup OOM 终止事件 oom_kill={events.get('oom_kill', 0)} "
                f"oom_group_kill={events.get('oom_group_kill', 0)}"
            )
        else:
            detail = "退出码 137（SIGKILL），但 memory.events 未记录 OOM 终止事件"
        print(
            f"CONTAINER_RUN_ERROR: {op} 疑似内存耗尽被 OOM 终止（{detail}）；"
            "子进程被内核杀死时测试文件往往只显示 'test failed'，请检查常驻进程清理或容器内存限额",
            file=sys.stderr,
        )


def _run_checked(argv: list[str], cwd: Path, env: dict[str, str]) -> None:
    proc = subprocess.run(argv, cwd=str(cwd), env=env, shell=False, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"夹具命令失败 ({' '.join(argv)}): {proc.stderr or proc.stdout}")


def init_git_fixture(work_dir: Path, env: dict[str, str]) -> None:
    """在隔离可写副本内创建无远端、禁 hooks 的一次性 Git 基线（含 origin/main）。"""
    _run_checked(["git", "init", "-q", "--template=", "-b", "main"], work_dir, env)
    _run_checked(["git", "config", "core.hooksPath", "/dev/null"], work_dir, env)
    _run_checked(["git", "config", "commit.gpgsign", "false"], work_dir, env)
    _run_checked(["git", "config", "user.name", "AI-SOTA Test Fixture"], work_dir, env)
    _run_checked(["git", "config", "user.email", "fixture@example.invalid"], work_dir, env)
    _run_checked(["git", "add", "-A"], work_dir, env)
    _run_checked(["git", "commit", "-q", "--no-verify", "--allow-empty", "-m", "snapshot baseline"], work_dir, env)
    _run_checked(["git", "update-ref", "refs/remotes/origin/main", "HEAD"], work_dir, env)


def attach_deps(work_dir: Path, deps_dir: Path) -> None:
    """接入镜像预装 node_modules（只读符号链接）与 public/vendor（实体目录副本）。"""
    nm_src = deps_dir / "node_modules"
    nm_dst = work_dir / "node_modules"
    if not nm_src.is_dir():
        raise ContainerRunError(f"镜像缺少预装依赖目录: {nm_src}")
    if nm_dst.exists() or nm_dst.is_symlink():
        if nm_dst.is_symlink() or not nm_dst.is_dir():
            nm_dst.unlink()
        else:
            shutil.rmtree(nm_dst)
    os.symlink(nm_src, nm_dst)

    vendor_src = deps_dir / "public" / "vendor"
    vendor_dst = work_dir / "public" / "vendor"
    if not vendor_src.is_dir():
        raise ContainerRunError(f"镜像缺少预装前端产物目录: {vendor_src}")
    if vendor_dst.exists() or vendor_dst.is_symlink():
        if vendor_dst.is_symlink() or not vendor_dst.is_dir():
            vendor_dst.unlink()
        else:
            shutil.rmtree(vendor_dst)
    vendor_dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(vendor_src, vendor_dst, symlinks=False)


def run_operation(
    op: str,
    rel_path: str | None = None,
    *,
    snapshot_dir: Path = DEFAULT_SNAPSHOT_DIR,
    work_dir: Path = DEFAULT_WORK_DIR,
    deps_dir: Path = DEFAULT_DEPS_DIR,
    tmp_dir: Path = Path("/tmp"),
    attach_dependencies: bool = True,
    node_bin: str = DEFAULT_NODE_BIN,
    python_bin: str = DEFAULT_PYTHON_BIN,
    path_env: str = DEFAULT_PATH,
    timeout_sec: float | None = None,
) -> int:
    """准备隔离工作区并执行对应白名单操作，施加内部硬超时并按进程组回收，返回子进程退出码。"""
    validated = validate_rel_path(op, rel_path)
    effective_timeout = INTERNAL_TIMEOUTS[op] if timeout_sec is None else timeout_sec
    _clean_work_dir(work_dir)
    clean_env = _build_clean_env(tmp_dir, path_env=path_env)

    if op in ("js-check", "py-check"):
        assert validated is not None
        src_file = _ensure_safe_target(snapshot_dir, validated)
        _copy_regular_file(src_file, work_dir / validated)
        if op == "js-check" and validated != "package.json" and (snapshot_dir / "package.json").exists():
            pkg_file = _ensure_safe_target(snapshot_dir, "package.json")
            _copy_regular_file(pkg_file, work_dir / "package.json")
        if op == "js-check":
            argv = [node_bin, "--check", validated]
        else:
            argv = [python_bin, "-I", "-m", "py_compile", validated]
    elif op == "test-file":
        assert validated is not None
        _ensure_safe_target(snapshot_dir, validated)
        _copy_snapshot_tree(snapshot_dir, work_dir)
        init_git_fixture(work_dir, clean_env)
        if TEST_PY_FILE_RE.fullmatch(validated):
            if validated == CROSS_REPO_COMPAT_PATH:
                print(
                    "[builder-test] note: 真实跨仓兼容校验（DISCUSSION_GROUP_DIR）已跳过，本次仅执行本仓 fixture 用例，以正式 CI 为准",
                    file=sys.stderr,
                )
            # 不传 -I：isolated 模式会移除 cwd 导致无法 import discuss 包；改用 -B -s 配合净化环境隔离 user-site 且不写字节码。
            argv = [python_bin, "-B", "-s", "-m", "unittest", validated]
        else:
            if attach_dependencies:
                attach_deps(work_dir, deps_dir)
            argv = [node_bin, "--test", validated]
    else:  # test-all
        test_files = _enumerate_test_files(snapshot_dir)
        _copy_snapshot_tree(snapshot_dir, work_dir)
        init_git_fixture(work_dir, clean_env)
        if attach_dependencies:
            attach_deps(work_dir, deps_dir)
        argv = [node_bin, "--test", "--test-concurrency=1", *test_files]

    proc = subprocess.Popen(
        argv,
        cwd=str(work_dir),
        env=clean_env,
        shell=False,
        start_new_session=True,
    )
    try:
        rc = proc.wait(timeout=effective_timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        if op == "test-all":
            _log_cgroup_peaks()
        print(f"CONTAINER_RUN_ERROR: {op} 执行超过内部硬时限 {effective_timeout}s 已按进程组终止", file=sys.stderr)
        return 124
    if op == "test-all":
        _log_cgroup_peaks()
    return_code = 128 + abs(rc) if rc < 0 else rc
    if op == "test-all":
        _log_oom_diagnosis(op, return_code)
    return return_code


def main(argv: list[str] | None = None) -> int:
    if os.geteuid() == 0:
        print("CONTAINER_RUN_ERROR: 禁止以 root 身份运行测试容器入口", file=sys.stderr)
        return 126
    args = sys.argv[1:] if argv is None else argv
    if len(args) not in (1, 2):
        print("用法: container-run.py <js-check|py-check|test-file|test-all> [rel_path]", file=sys.stderr)
        return 2
    op = args[0]
    rel = args[1] if len(args) == 2 else None
    try:
        return run_operation(
            op,
            rel,
            snapshot_dir=DEFAULT_SNAPSHOT_DIR,
            work_dir=DEFAULT_WORK_DIR,
            deps_dir=DEFAULT_DEPS_DIR,
            tmp_dir=Path("/tmp"),
            attach_dependencies=True,
        )
    except (ContainerRunError, RuntimeError) as exc:
        print(f"CONTAINER_RUN_ERROR: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
PY

RUN chmod 0755 /usr/local/lib/ai-sota-test/container-run.py \
  && python3 -I -m py_compile /usr/local/lib/ai-sota-test/container-run.py \
  && chown -R root:root /opt/ai-sota-deps /usr/local/lib/ai-sota-test

ENV PATH="/usr/local/bin:/usr/bin:/bin" \
    HOME="/tmp/home" \
    TMPDIR="/tmp" \
    PYTHONPYCACHEPREFIX="/tmp/pycache" \
    NODE_ENV="test"

WORKDIR /work
USER node

ENTRYPOINT ["python3", "-I", "/usr/local/lib/ai-sota-test/container-run.py"]

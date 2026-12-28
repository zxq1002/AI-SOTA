#!/usr/bin/env python3
"""启动 Builder 前的受控自测依赖锁预检。

对可信主干快照指纹、可信主干 `.github/test-image.lock` 与当前工作快照指纹做三方比对，
不一致时快速失败并给出原因，避免 Builder 完成开发后才在自测阶段遇到 DEPENDENCY_MISMATCH。
"""
from __future__ import annotations

import argparse
import importlib.util
import io
import json
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

LOCK_REL_PATH = ".github/test-image.lock"
REQUIRED_INPUTS = (
    "package.json",
    "package-lock.json",
    "scripts/vendor.mjs",
    "scripts/builder-test/Dockerfile",
    "scripts/builder-test/fingerprint.py",
)
REASON_HINTS = {
    "lock_behind_main": (
        "可信主干 .github/test-image.lock 的 DEPS_HASH 落后于主干依赖指纹；"
        "请等待主干 test-image 构建产出锁候选并通过独立 PR 审入锁文件后重跑（Builder 未启动）"
    ),
    "unmerged_dependency_change": (
        "当前快照依赖指纹与可信主干不一致（存在未合入的依赖变更）；"
        "请先同步主干并按流程更新测试镜像后重跑（Builder 未启动）"
    ),
    "stale_branch_against_main": (
        "当前分支依赖指纹与可信主干不一致（分支依赖已过期）；"
        "请同步最新 main 后重跑（Builder 未启动）"
    ),
    "all_hashes_diverged": (
        "当前快照、可信主干与锁文件三方依赖指纹均不一致；"
        "请同步最新 main 并等待主干锁更新后重跑（Builder 未启动）"
    ),
}


def _load_fingerprint(path: Path):
    if not path.is_file():
        raise RuntimeError(f"缺少可信 fingerprint.py: {path}")
    spec = importlib.util.spec_from_file_location("ai_sota_fingerprint", str(path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载可信 fingerprint.py: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _extract_main_inputs(workdir: Path, main_ref: str, dest: Path) -> None:
    """仅从可信主干提取依赖指纹输入与锁文件，不检出可执行代码。"""
    paths = [*REQUIRED_INPUTS, LOCK_REL_PATH]
    probe = subprocess.run(
        ["git", "-C", str(workdir), "cat-file", "-e", f"{main_ref}:.npmrc"],
        capture_output=True,
    )
    if probe.returncode == 0:
        paths.append(".npmrc")
    archive = subprocess.run(
        ["git", "-C", str(workdir), "archive", "--format=tar", main_ref, "--", *paths],
        capture_output=True,
    )
    if archive.returncode != 0:
        detail = archive.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"无法读取可信主干 {main_ref} 的依赖输入: {detail}")
    allowed = set(paths)
    with tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as tf:
        for member in tf.getmembers():
            if member.isdir():
                continue
            if member.name not in allowed:
                continue
            if not member.isfile():
                raise RuntimeError(f"可信主干输入不是普通文件: {member.name}")
            stream = tf.extractfile(member)
            if stream is None:
                raise RuntimeError(f"无法读取可信主干输入: {member.name}")
            target = dest / member.name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(stream.read())


def _format_failure(result: dict) -> str:
    status = result.get("status") or "UNKNOWN"
    reason = result.get("reason") or "unknown"
    hint = REASON_HINTS.get(reason, "受控自测依赖锁校验未通过（Builder 未启动）")
    details = [f"status={status}", f"reason={reason}"]
    for key in ("main_deps_hash", "lock_deps_hash", "frozen_deps_hash"):
        value = result.get(key)
        if isinstance(value, str) and value:
            details.append(f"{key}={value}")
    return f"DEPENDENCY_LOCK_ERROR: {hint}（{'，'.join(details)}）"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="受控自测启动前依赖锁预检")
    parser.add_argument("--workdir", required=True, help="待检出的当前工作区")
    parser.add_argument("--main-ref", default="origin/main", help="可信主干 Git ref")
    parser.add_argument("--fingerprint-script", required=True, help="来自可信主干的 fingerprint.py 路径")
    parser.add_argument("--runner-temp", default="", help="可选临时目录根")
    args = parser.parse_args(argv)

    workdir = Path(args.workdir)
    try:
        fingerprint = _load_fingerprint(Path(args.fingerprint_script))
        with tempfile.TemporaryDirectory(
            prefix="builder-lock-preflight-", dir=args.runner_temp or None
        ) as tmp:
            main_dir = Path(tmp)
            _extract_main_inputs(workdir, args.main_ref, main_dir)
            lock_path = main_dir / LOCK_REL_PATH
            try:
                lock_text = lock_path.read_text(encoding="utf-8")
            except OSError as exc:
                raise RuntimeError(f"可信主干缺少可读的 {LOCK_REL_PATH}: {exc}") from None
            main_hash = fingerprint.compute_fingerprint(main_dir)
            snapshot_hash = fingerprint.compute_fingerprint(workdir)
            result = fingerprint.match_dependency_state(
                snapshot_hash, main_hash, lock_text=lock_text
            )
    except Exception as exc:  # noqa: BLE001 - 预检必须 Fail-Closed 并输出可读原因
        print(
            f"DEPENDENCY_LOCK_ERROR: 无法完成受控自测依赖锁校验（Builder 未启动）："
            f"{type(exc).__name__}: {exc}",
            file=sys.stderr,
        )
        return 3

    print(json.dumps(result, ensure_ascii=False))
    if result.get("status") == "MATCH":
        return 0
    print(_format_failure(result), file=sys.stderr)
    if result.get("status") == "DEPENDENCY_MISMATCH":
        return 2
    return 3


if __name__ == "__main__":
    sys.exit(main())

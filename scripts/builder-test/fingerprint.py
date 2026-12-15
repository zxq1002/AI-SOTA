#!/usr/bin/env python3
"""
AI-SOTA 测试镜像依赖指纹计算、锁文件校验与三方一致性判定。
仅使用 Python 3 标准库，支持 `python3 -I` 隔离模式运行。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

FORMAT_VERSION = "ai-sota-builder-test-fingerprint-v1"
IMAGE_REPO = "ghcr.io/zxq1002/ai-sota-test"

REQUIRED_INPUT_PATHS = (
    "package.json",
    "package-lock.json",
    "scripts/vendor.mjs",
    "scripts/builder-test/Dockerfile",
    "scripts/builder-test/fingerprint.py",
)
OPTIONAL_INPUT_PATHS = (".npmrc",)
ALL_INPUT_PATHS = REQUIRED_INPUT_PATHS + OPTIONAL_INPUT_PATHS

MAX_INPUT_BYTES = 32 * 1024 * 1024

SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
IMAGE_DIGEST_RE = re.compile(r"^ghcr\.io/zxq1002/ai-sota-test@sha256:[0-9a-f]{64}$")
INTEGRITY_RE = re.compile(r"^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$")
FORBIDDEN_SPEC_PREFIXES = (
    "git:",
    "git+",
    "file:",
    "link:",
    "github:",
    "gitlab:",
    "bitbucket:",
    "workspace:",
    "npm:",
    "http:",
    "https:",
    "ssh:",
)
DEPENDENCY_SPEC_FIELDS = (
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
    "overrides",
)
ALLOWED_REGISTRIES = frozenset({"https://registry.npmjs.org", "https://registry.npmjs.org/"})
ALLOWED_NPMRC_KEYS = frozenset(
    {
        "registry",
        "fund",
        "audit",
        "loglevel",
        "progress",
        "fetch-retries",
        "fetch-retry-mintimeout",
        "fetch-retry-maxtimeout",
        "fetch-timeout",
        "prefer-offline",
    }
)
ALLOWED_NPMRC_LOGLEVELS = frozenset({"silent", "error", "warn", "notice", "http", "info"})
SHELL_METACHARS_RE = re.compile(r"""[$`|&;"'<>\\]|\bexport\s+""")


class FingerprintError(ValueError):
    """输入文件、JSON 结构或安全校验失败。"""


class LockUnavailableError(ValueError):
    """镜像锁文件缺失或格式不合法。"""


def _validate_rel_path(rel_path: str) -> tuple[str, ...]:
    if not rel_path or not isinstance(rel_path, str):
        raise FingerprintError("输入相对路径不能为空")
    if "\x00" in rel_path or "\\" in rel_path or rel_path.startswith("/"):
        raise FingerprintError(f"非法的相对路径: {rel_path!r}")
    parts = rel_path.split("/")
    for part in parts:
        if not part or part in (".", ".."):
            raise FingerprintError(f"相对路径包含非法段: {rel_path!r}")
    return tuple(parts)


def read_regular_file(root: Path | str, rel_path: str, *, required: bool = True) -> bytes | None:
    """沿根目录逐段校验非符号链接并读取受限大小的普通文件。"""
    parts = _validate_rel_path(rel_path)
    root_path = Path(root)
    try:
        root_st = os.lstat(root_path)
    except OSError as exc:
        raise FingerprintError(f"无法访问根目录 {root}: {exc}") from exc
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise FingerprintError(f"根目录必须是真实目录（非符号链接）: {root}")

    cur = root_path
    for idx, part in enumerate(parts):
        cur = cur / part
        is_last = idx == len(parts) - 1
        try:
            st = os.lstat(cur)
        except FileNotFoundError as exc:
            if not required and is_last:
                return None
            raise FingerprintError(f"缺少必要输入文件或目录: {rel_path}") from exc
        except OSError as exc:
            raise FingerprintError(f"无法检查输入路径 {rel_path}: {exc}") from exc

        if stat.S_ISLNK(st.st_mode):
            raise FingerprintError(f"拒绝符号链接输入: {rel_path}")
        if is_last:
            if not stat.S_ISREG(st.st_mode):
                raise FingerprintError(f"输入路径必须为普通文件: {rel_path}")
            if st.st_size > MAX_INPUT_BYTES:
                raise FingerprintError(f"输入文件超过体积上限 ({st.st_size} > {MAX_INPUT_BYTES}): {rel_path}")
        else:
            if not stat.S_ISDIR(st.st_mode):
                raise FingerprintError(f"中间路径不是目录: {rel_path}")

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(cur, flags)
    except OSError as exc:
        raise FingerprintError(f"无法安全打开输入文件 {rel_path}: {exc}") from exc

    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            raise FingerprintError(f"打开后的对象不是普通文件: {rel_path}")
        if fst.st_size > MAX_INPUT_BYTES:
            raise FingerprintError(f"输入文件超过体积上限: {rel_path}")
        chunks: list[bytes] = []
        total = 0
        while True:
            data = os.read(fd, 65536)
            if not data:
                break
            total += len(data)
            if total > MAX_INPUT_BYTES:
                raise FingerprintError(f"读取时超出体积上限: {rel_path}")
            chunks.append(data)
        return b"".join(chunks)
    finally:
        os.close(fd)


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for k, v in pairs:
        if k in obj:
            raise FingerprintError(f"JSON 包含重复键: {k!r}")
        obj[k] = v
    return obj


def _reject_constant(token: str) -> Any:
    raise FingerprintError(f"JSON 包含非法数值常量: {token}")


def _strict_json_loads(raw_bytes: bytes, label: str) -> dict[str, Any]:
    try:
        text = raw_bytes.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise FingerprintError(f"{label} 不是有效的 UTF-8 文本: {exc}") from exc
    try:
        parsed = json.loads(
            text,
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except FingerprintError:
        raise
    except Exception as exc:
        raise FingerprintError(f"{label} JSON 解析失败: {exc}") from exc
    if not isinstance(parsed, dict):
        raise FingerprintError(f"{label} 顶层必须是 JSON 对象")
    return parsed


def _canonical_json_bytes(obj: dict[str, Any]) -> bytes:
    return json.dumps(
        obj,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _validate_public_tarball_url(url: str, label: str) -> None:
    if not isinstance(url, str) or not url:
        raise FingerprintError(f"{label} 缺少有效的 resolved 下载地址")
    parsed = urlsplit(url)
    if (
        parsed.scheme != "https"
        or parsed.hostname != "registry.npmjs.org"
        or parsed.port is not None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query != ""
        or parsed.fragment != ""
        or not parsed.path.startswith("/")
        or not parsed.path.endswith(".tgz")
        or ".." in parsed.path
        or "\\" in parsed.path
    ):
        raise FingerprintError(f"{label} 使用了未授权的依赖来源: {url!r}")


def _validate_pkg_specifier_str(value: Any, label: str) -> None:
    if not isinstance(value, str):
        raise FingerprintError(f"{label} 依赖声明类型非法")
    spec = value.strip()
    lower = spec.lower()
    if (
        "://" in spec
        or "#" in spec
        or "\\" in spec
        or lower.startswith(FORBIDDEN_SPEC_PREFIXES)
        or ("/" in spec and not spec.startswith("@"))
    ):
        raise FingerprintError(f"{label} 使用了受禁的非公开 npm 依赖说明符: {spec!r}")


def _validate_pkg_specifiers(node: Any, label: str, *, allow_nested: bool = False) -> None:
    if isinstance(node, dict):
        for key, val in node.items():
            if isinstance(val, dict):
                if not allow_nested:
                    raise FingerprintError(f"{label}.{key} 依赖声明类型非法")
                _validate_pkg_specifiers(val, f"{label}.{key}", allow_nested=True)
            else:
                _validate_pkg_specifier_str(val, f"{label}.{key}")
        return
    _validate_pkg_specifier_str(node, label)


def _validate_dependency_fields(obj: dict[str, Any], label: str) -> None:
    for field in DEPENDENCY_SPEC_FIELDS:
        if field in obj:
            if not isinstance(obj[field], dict):
                raise FingerprintError(f"{label}.{field} 必须是对象")
            _validate_pkg_specifiers(
                obj[field],
                f"{label}.{field}",
                allow_nested=(field == "overrides"),
            )


def _validate_legacy_lock_deps(deps: Any, label: str) -> None:
    if not isinstance(deps, dict):
        raise FingerprintError(f"{label} 必须是 JSON 对象")
    for name, entry in deps.items():
        if not isinstance(entry, dict):
            raise FingerprintError(f"{label}.{name} 必须是 JSON 对象")
        if "version" in entry:
            _validate_pkg_specifier_str(entry["version"], f"{label}.{name}.version")
        if "resolved" in entry:
            _validate_public_tarball_url(entry["resolved"], f"{label}.{name}")
        if "requires" in entry:
            if not isinstance(entry["requires"], dict):
                raise FingerprintError(f"{label}.{name}.requires 必须是对象")
            _validate_pkg_specifiers(entry["requires"], f"{label}.{name}.requires")
        if "dependencies" in entry:
            _validate_legacy_lock_deps(entry["dependencies"], f"{label}.{name}.dependencies")


def validate_dependency_sources(pkg: dict[str, Any], lock: dict[str, Any]) -> None:
    """校验包清单与锁文件仅包含官方公开 npm 源及受完整性校验的 tarball。"""
    pub_cfg = pkg.get("publishConfig")
    if isinstance(pub_cfg, dict) and "registry" in pub_cfg:
        reg = str(pub_cfg["registry"]).strip()
        if reg not in ALLOWED_REGISTRIES:
            raise FingerprintError(f"package.json publishConfig.registry 不被允许: {reg!r}")

    _validate_dependency_fields(pkg, "package.json")

    if "bundledDependencies" in pkg or "bundleDependencies" in pkg:
        raise FingerprintError("测试镜像禁止打包依赖字段 (bundledDependencies)")

    lock_ver = lock.get("lockfileVersion")
    if isinstance(lock_ver, bool) or lock_ver not in (2, 3):
        raise FingerprintError(f"不支持的 package-lock.json lockfileVersion: {lock_ver!r}")

    packages = lock.get("packages") or {}
    if not isinstance(packages, dict):
        raise FingerprintError("package-lock.json packages 必须是对象")
    for pkg_path, entry in packages.items():
        if pkg_path == "":
            if not isinstance(entry, dict):
                raise FingerprintError("package-lock.json packages[''] 必须是对象")
            if entry.get("link"):
                raise FingerprintError("package-lock.json 禁止工作区/本地链接包: ''")
            if "bundledDependencies" in entry or "bundleDependencies" in entry:
                raise FingerprintError("测试镜像禁止打包依赖字段 (bundledDependencies)")
            if "resolved" in entry:
                _validate_public_tarball_url(entry["resolved"], "packages['']")
            _validate_dependency_fields(entry, "packages['']")
            continue
        if not isinstance(pkg_path, str) or not pkg_path.startswith("node_modules/") or ".." in pkg_path or "\\" in pkg_path:
            raise FingerprintError(f"package-lock.json 包含非法包路径: {pkg_path!r}")
        if not isinstance(entry, dict):
            raise FingerprintError(f"package-lock.json packages[{pkg_path!r}] 必须是对象")
        if entry.get("link"):
            raise FingerprintError(f"package-lock.json 禁止工作区/本地链接包: {pkg_path!r}")
        _validate_public_tarball_url(entry.get("resolved", ""), f"packages[{pkg_path!r}]")
        integrity = entry.get("integrity")
        if not isinstance(integrity, str) or not INTEGRITY_RE.fullmatch(integrity):
            raise FingerprintError(f"packages[{pkg_path!r}] 缺少合法的 integrity 校验摘要")
        _validate_dependency_fields(entry, f"packages[{pkg_path!r}]")

    if "dependencies" in lock:
        _validate_legacy_lock_deps(lock["dependencies"], "package-lock.json.dependencies")


def normalize_package_pair(pkg_bytes: bytes, lock_bytes: bytes) -> tuple[bytes, bytes]:
    """校验并剥离包清单与锁文件中的项目自身版本字段，返回规范化 UTF-8 字节。"""
    pkg = _strict_json_loads(pkg_bytes, "package.json")
    lock = _strict_json_loads(lock_bytes, "package-lock.json")

    pkg_ver = pkg.get("version")
    lock_ver = lock.get("version")
    if not isinstance(pkg_ver, str) or not SEMVER_RE.fullmatch(pkg_ver):
        raise FingerprintError("package.json 必须包含合法的 x.y.z version 字段")
    if not isinstance(lock_ver, str) or not SEMVER_RE.fullmatch(lock_ver):
        raise FingerprintError("package-lock.json 必须包含合法的 x.y.z 顶层 version 字段")

    packages = lock.get("packages")
    if not isinstance(packages, dict) or "" not in packages or not isinstance(packages[""], dict):
        raise FingerprintError("package-lock.json 必须包含 packages[''] 对象")
    root_pkg = packages[""]
    root_ver = root_pkg.get("version")
    if not isinstance(root_ver, str) or not SEMVER_RE.fullmatch(root_ver):
        raise FingerprintError("package-lock.json packages[''].version 必须是合法的 x.y.z 版本号")

    if pkg_ver != lock_ver or pkg_ver != root_ver:
        raise FingerprintError(
            f"根版本号不一致: package.json={pkg_ver}, package-lock.json={lock_ver}, packages['']={root_ver}"
        )

    validate_dependency_sources(pkg, lock)

    pkg_norm = {k: v for k, v in pkg.items() if k != "version"}
    root_norm = {k: v for k, v in root_pkg.items() if k != "version"}
    packages_norm = {k: (root_norm if k == "" else v) for k, v in packages.items()}
    lock_norm = {k: (packages_norm if k == "packages" else v) for k, v in lock.items() if k != "version"}

    return _canonical_json_bytes(pkg_norm), _canonical_json_bytes(lock_norm)


def validate_npmrc(raw_bytes: bytes) -> bytes:
    """按严格白名单校验 .npmrc，拒绝私有源、凭据、关闭校验或修改安装语义的选项。"""
    if b"\x00" in raw_bytes:
        raise FingerprintError(".npmrc 包含空字节")
    try:
        text = raw_bytes.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise FingerprintError(f".npmrc 不是有效的 UTF-8 文本: {exc}") from exc

    for lineno, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if "${" in line:
            raise FingerprintError(f".npmrc 第 {lineno} 行包含禁止的环境变量展开")
        if "=" not in line:
            raise FingerprintError(f".npmrc 第 {lineno} 行格式非法（缺少 '='）")

        key, value = line.split("=", 1)
        key_clean = key.strip().lower()
        val_clean = value.strip().strip('"').strip("'")
        if key_clean not in ALLOWED_NPMRC_KEYS:
            raise FingerprintError(f".npmrc 第 {lineno} 行包含未在安全白名单内的配置键: {key_clean!r}")
        if key_clean == "registry":
            if val_clean not in ALLOWED_REGISTRIES:
                raise FingerprintError(f".npmrc 第 {lineno} 行只允许官方公开 npm 源: {val_clean!r}")
        elif key_clean in ("fund", "audit"):
            if val_clean.lower() != "false":
                raise FingerprintError(f".npmrc 第 {lineno} 行 {key_clean} 只允许为 false")
        elif key_clean in ("progress", "prefer-offline"):
            if val_clean.lower() not in ("true", "false"):
                raise FingerprintError(f".npmrc 第 {lineno} 行 {key_clean} 必须为布尔值")
        elif key_clean == "loglevel":
            if val_clean.lower() not in ALLOWED_NPMRC_LOGLEVELS:
                raise FingerprintError(f".npmrc 第 {lineno} 行 loglevel 取值不被允许: {val_clean!r}")
        elif key_clean.startswith("fetch-"):
            if not val_clean.isdigit():
                raise FingerprintError(f".npmrc 第 {lineno} 行 {key_clean} 必须为非负整数")

    return raw_bytes


def _feed_frame(hasher: "hashlib._Hash", chunk: bytes) -> None:
    hasher.update(f"{len(chunk)}:".encode("ascii"))
    hasher.update(chunk)
    hasher.update(b"\n")


def compute_fingerprint(root: Path | str) -> str:
    """按固定路径顺序与长度分帧计算测试镜像依赖指纹（64 位小写 SHA-256）。"""
    root_path = Path(root)
    pkg_bytes = read_regular_file(root_path, "package.json", required=True)
    lock_bytes = read_regular_file(root_path, "package-lock.json", required=True)
    assert pkg_bytes is not None and lock_bytes is not None
    pkg_norm, lock_norm = normalize_package_pair(pkg_bytes, lock_bytes)

    hasher = hashlib.sha256()
    _feed_frame(hasher, FORMAT_VERSION.encode("utf-8"))

    for rel_path in ALL_INPUT_PATHS:
        _feed_frame(hasher, rel_path.encode("utf-8"))
        if rel_path == "package.json":
            _feed_frame(hasher, b"PRESENT")
            _feed_frame(hasher, pkg_norm)
        elif rel_path == "package-lock.json":
            _feed_frame(hasher, b"PRESENT")
            _feed_frame(hasher, lock_norm)
        elif rel_path == ".npmrc":
            npmrc_bytes = read_regular_file(root_path, rel_path, required=False)
            if npmrc_bytes is None:
                _feed_frame(hasher, b"ABSENT")
                _feed_frame(hasher, b"")
            else:
                validated = validate_npmrc(npmrc_bytes)
                _feed_frame(hasher, b"PRESENT")
                _feed_frame(hasher, validated)
        else:
            raw = read_regular_file(root_path, rel_path, required=True)
            assert raw is not None
            _feed_frame(hasher, b"PRESENT")
            _feed_frame(hasher, raw)

    return hasher.hexdigest()


def parse_lockfile(text: str) -> dict[str, str]:
    """严格解析 .github/test-image.lock：仅允许两行精确键值，禁止 shell 语法。"""
    if not isinstance(text, str) or "\x00" in text:
        raise LockUnavailableError("锁文件内容无效")
    lines = text.splitlines()
    if len(lines) != 2:
        raise LockUnavailableError(f"锁文件必须严格包含两行 (当前 {len(lines)} 行)")

    parsed: dict[str, str] = {}
    for idx, line in enumerate(lines, start=1):
        if line != line.strip() or not line or "=" not in line:
            raise LockUnavailableError(f"锁文件第 {idx} 行格式非法")
        if SHELL_METACHARS_RE.search(line):
            raise LockUnavailableError(f"锁文件第 {idx} 行包含禁止的 shell 语法")
        key, value = line.split("=", 1)
        if key not in ("IMAGE_DIGEST", "DEPS_HASH"):
            raise LockUnavailableError(f"锁文件第 {idx} 行存在未授权键名: {key!r}")
        if key in parsed:
            raise LockUnavailableError(f"锁文件存在重复键: {key}")
        parsed[key] = value

    if set(parsed) != {"IMAGE_DIGEST", "DEPS_HASH"}:
        raise LockUnavailableError("锁文件缺少必要字段")
    if not IMAGE_DIGEST_RE.fullmatch(parsed["IMAGE_DIGEST"]):
        raise LockUnavailableError(f"IMAGE_DIGEST 格式不合法: {parsed['IMAGE_DIGEST']!r}")
    if not SHA256_RE.fullmatch(parsed["DEPS_HASH"]):
        raise LockUnavailableError(f"DEPS_HASH 格式不合法: {parsed['DEPS_HASH']!r}")

    return parsed


def match_dependency_state(
    frozen_hash: str,
    main_hash: str,
    *,
    lock_text: str | None = None,
    lock_path: Path | str | None = None,
) -> dict[str, Any]:
    """三方比对（冻结源码指纹、可信 main 指纹、可信锁 DEPS_HASH）。"""
    if not isinstance(frozen_hash, str) or not SHA256_RE.fullmatch(frozen_hash):
        return {
            "status": "LOCK_UNAVAILABLE",
            "reason": "invalid_frozen_deps_hash",
            "image_digest": None,
            "deps_hash": None,
        }
    if not isinstance(main_hash, str) or not SHA256_RE.fullmatch(main_hash):
        return {
            "status": "LOCK_UNAVAILABLE",
            "reason": "invalid_main_deps_hash",
            "image_digest": None,
            "deps_hash": None,
        }

    if lock_text is None:
        if lock_path is None:
            return {
                "status": "LOCK_UNAVAILABLE",
                "reason": "missing_lockfile",
                "image_digest": None,
                "deps_hash": None,
            }
        p = Path(lock_path)
        try:
            raw = read_regular_file(p.parent, p.name, required=True)
            assert raw is not None
            lock_text = raw.decode("utf-8", errors="strict")
        except (FingerprintError, UnicodeDecodeError, OSError) as exc:
            return {
                "status": "LOCK_UNAVAILABLE",
                "reason": f"lock_read_failed: {exc}",
                "image_digest": None,
                "deps_hash": None,
            }

    try:
        lock = parse_lockfile(lock_text)
    except LockUnavailableError as exc:
        return {
            "status": "LOCK_UNAVAILABLE",
            "reason": f"invalid_lockfile: {exc}",
            "image_digest": None,
            "deps_hash": None,
        }

    lock_hash = lock["DEPS_HASH"]
    if frozen_hash == main_hash == lock_hash:
        return {
            "status": "MATCH",
            "reason": "matched",
            "image_digest": lock["IMAGE_DIGEST"],
            "deps_hash": lock_hash,
        }

    if frozen_hash != main_hash and main_hash == lock_hash:
        reason = "unmerged_dependency_change"
    elif frozen_hash == main_hash and main_hash != lock_hash:
        reason = "lock_behind_main"
    elif frozen_hash == lock_hash and frozen_hash != main_hash:
        reason = "stale_branch_against_main"
    else:
        reason = "all_hashes_diverged"

    return {
        "status": "DEPENDENCY_MISMATCH",
        "reason": reason,
        "image_digest": lock["IMAGE_DIGEST"],
        "lock_deps_hash": lock_hash,
        "frozen_deps_hash": frozen_hash,
        "main_deps_hash": main_hash,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="AI-SOTA 测试镜像依赖指纹与锁文件工具")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_compute = sub.add_parser("compute", help="计算指定目录的依赖指纹")
    p_compute.add_argument("--root", default=".", help="待检查的源码根目录")
    p_compute.add_argument("--output", default=None, help="可选：将结果写入目标文件")

    p_validate = sub.add_parser("validate-lock", help="校验镜像锁文件格式")
    p_validate.add_argument("--lock-file", required=True, help="锁文件路径")

    p_check = sub.add_parser("check-lock", help="执行三方依赖一致性比对")
    p_check.add_argument("--lock-file", required=True, help="锁文件路径")
    p_check.add_argument("--frozen-hash", required=True, help="冻结快照依赖指纹")
    p_check.add_argument("--main-hash", required=True, help="可信主干依赖指纹")

    sub.add_parser("manifest", help="输出依赖指纹输入路径清单 JSON")

    args = parser.parse_args(argv)

    if args.cmd == "manifest":
        print(
            json.dumps(
                {
                    "format_version": FORMAT_VERSION,
                    "image_repo": IMAGE_REPO,
                    "required": list(REQUIRED_INPUT_PATHS),
                    "optional": list(OPTIONAL_INPUT_PATHS),
                    "all": list(ALL_INPUT_PATHS),
                },
                ensure_ascii=False,
            )
        )
        return 0

    if args.cmd == "compute":
        try:
            digest = compute_fingerprint(args.root)
        except FingerprintError as exc:
            print(f"FINGERPRINT_ERROR: {exc}", file=sys.stderr)
            return 1
        if args.output:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(f"{digest}\n", encoding="utf-8")
        print(digest)
        return 0

    if args.cmd == "validate-lock":
        p = Path(args.lock_file)
        try:
            raw = read_regular_file(p.parent, p.name, required=True)
            assert raw is not None
            parsed = parse_lockfile(raw.decode("utf-8", errors="strict"))
        except (FingerprintError, LockUnavailableError, UnicodeDecodeError, OSError) as exc:
            print(f"LOCK_ERROR: {exc}", file=sys.stderr)
            return 3
        print(
            json.dumps(
                {"image_digest": parsed["IMAGE_DIGEST"], "deps_hash": parsed["DEPS_HASH"]},
                ensure_ascii=False,
            )
        )
        return 0

    if args.cmd == "check-lock":
        result = match_dependency_state(
            args.frozen_hash,
            args.main_hash,
            lock_path=args.lock_file,
        )
        print(json.dumps(result, ensure_ascii=False))
        if result["status"] == "MATCH":
            return 0
        if result["status"] == "DEPENDENCY_MISMATCH":
            return 2
        return 3

    return 1


if __name__ == "__main__":
    sys.exit(main())

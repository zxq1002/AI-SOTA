#!/usr/bin/env python3
"""讨论执行器的用量采集脚本（只读）：按时间窗汇总模型用户本机的 Claude Code、Codex 与 Antigravity (agy) 会话记录中的 token 用量。

由执行器经限定启动器以模型用户身份、在独立 cgroup 中运行（见 worker.py 的 collect_usage），只读不写；
结果以 JSON 输出到标准输出（version=2 统一输出 sessions[] 与 supported_runners），执行器按不可信数据校验后计算 API 等价成本、
按会话归属到宿主或席位。

  python3 usage_collect.py --since <ISO 时间> --until <ISO 时间> [--marker 讨论目录名] [--claude-dir 目录] [--codex-dir 目录] [--agy-dir 目录]

--marker：当前议题的讨论目录名。会话记录中任意一行出现该名称时标记 marker_seen=true，执行器据此确认席位会话属于
当前议题（研讨任务都引用该目录下的文件）；同一账号同期的其他研讨不会出现该名称，不被认领。

数据来源：
  Claude Code  ~/.claude/projects/<项目>/<会话>.jsonl：assistant 消息的 message.usage，
               按“消息 ID + 请求 ID”去重（同一次请求的多个内容块会重复记录同一份用量）；
  Codex        ~/.codex/sessions/**/rollout-*.jsonl：token_count 事件的累计用量 total_token_usage，
               取时间窗内最后一次累计值减去时间窗开始前最后一次累计值，跨窗口的会话只计窗内部分；
  Antigravity  ~/.gemini/antigravity-cli/brain/<会话ID>/.system_generated/logs/transcript.jsonl（缺失时回退 transcript_full.jsonl）：
               PLANNER_RESPONSE 步骤的 input_tokens / cache_read_tokens / output_tokens，按 step_index 去重并按模型累计；
               工作目录从 conversation_summaries.db 的 conversation_summaries.workspace_uris 只读关联。
只依赖 Python 3 标准库。
"""
import argparse
import json
import os
import sqlite3
import stat
import sys
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

VERSION = 2
# 一次采集最多读取的字节数与文件数，防止异常增长的记录拖慢阶段收尾；超过时在 errors 中注明
MAX_BYTES = 512 * 1024 * 1024
MAX_FILES = 5000
# 只看时间窗开始前不久仍在修改的文件：更早修改的文件不可能含有窗内记录
MTIME_SLACK_SEC = 120
# Claude Haiku 5.5 按单次请求的提示长度分档计价（10 万 token 以上为高档），按请求分开累计
LONG_PROMPT_TOKENS = 100000
CLAUDE_KEYS = ("input", "output", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_unsplit")
CODEX_KEYS = ("input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens")
AGY_KEYS = ("input_tokens", "cache_read_tokens", "output_tokens")
SUPPORTED_RUNNERS = ("claude", "codex", "agy")


def parse_ts(value):
    """ISO 8601 时间（含 Z 结尾）转 Unix 秒；无法解析时返回 None"""
    if not isinstance(value, str) or not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")[:-4] + "Z"


def num(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else 0


class Budget:
    def __init__(self, max_bytes, max_files):
        self.bytes, self.files = max_bytes, max_files
        self.exhausted = False

    def take(self, path):
        try:
            size = path.stat().st_size
        except OSError:
            return False
        if self.files <= 0 or size > self.bytes:
            self.exhausted = True
            return False
        self.files -= 1
        self.bytes -= size
        return True


def candidate_files(root, pattern, since, errors):
    """root 下按修改时间可能含窗内记录的文件；不跟随符号链接"""
    out = []
    if not root.is_dir():
        return out
    for directory, dirs, names in os.walk(root, followlinks=False):
        for name in names:
            if not name.endswith(".jsonl") or (pattern and not name.startswith(pattern)):
                continue
            path = Path(directory) / name
            try:
                st = path.lstat()
            except OSError as e:
                errors.append(f"无法读取 {name}：{e.strerror}")
                continue
            if st.st_mtime >= since - MTIME_SLACK_SEC and not path.is_symlink():
                out.append((st.st_mtime, path))
    return [p for _, p in sorted(out)]


def collect_claude(root, since, until, budget, errors, marker=""):
    sessions, seen, duplicates, marked = {}, set(), 0, set()
    for path in candidate_files(root, "", since, errors):
        if not budget.take(path):
            continue
        project = path.parent.name
        try:
            fh = open(path, encoding="utf-8", errors="replace")
        except OSError as e:
            errors.append(f"无法打开 {path.name}：{e.strerror}")
            continue
        with fh:
            file_marked = False
            for lineno, line in enumerate(fh):
                if marker and not file_marked and marker in line:
                    file_marked = True
                    marked.add(str(path))
                if '"usage"' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(e, dict) or e.get("type") != "assistant":
                    continue
                m = e.get("message") if isinstance(e.get("message"), dict) else {}
                u = m.get("usage")
                ts = parse_ts(e.get("timestamp"))
                if not isinstance(u, dict) or ts is None or not since <= ts <= until:
                    continue
                model = m.get("model") if isinstance(m.get("model"), str) else "unknown"
                if model == "<synthetic>":
                    continue  # CLI 自行生成的占位消息，没有实际请求
                mid, rid = m.get("id"), e.get("requestId")
                key = (mid, rid) if isinstance(mid, str) and isinstance(rid, str) else (str(path), lineno)
                if key in seen:
                    duplicates += 1
                    continue
                seen.add(key)
                cc = u.get("cache_creation") if isinstance(u.get("cache_creation"), dict) else None
                row = {
                    "input": num(u.get("input_tokens")), "output": num(u.get("output_tokens")),
                    "cache_read": num(u.get("cache_read_input_tokens")),
                    "cache_write_5m": num(cc.get("ephemeral_5m_input_tokens")) if cc else 0,
                    "cache_write_1h": num(cc.get("ephemeral_1h_input_tokens")) if cc else 0,
                }
                total_write = num(u.get("cache_creation_input_tokens"))
                # 旧版记录没有按 TTL 拆分的缓存写入：单列，计价时按 1 小时（较高的一档）估算并注明
                row["cache_write_unsplit"] = max(0, total_write - row["cache_write_5m"] - row["cache_write_1h"])
                prompt = row["input"] + row["cache_read"] + total_write
                tier = "long" if prompt > LONG_PROMPT_TOKENS else ""
                sid = e.get("sessionId") if isinstance(e.get("sessionId"), str) else path.stem
                s = sessions.setdefault(sid, {"session_id": sid[:80], "project": project[:200],
                                              "cwd": str(e.get("cwd") or "")[:300], "first_at": ts, "last_at": ts,
                                              "subagent_messages": 0, "models": {}, "files": set()})
                s["files"].add(str(path))
                s["first_at"], s["last_at"] = min(s["first_at"], ts), max(s["last_at"], ts)
                if not s["cwd"] and isinstance(e.get("cwd"), str):
                    s["cwd"] = e["cwd"][:300]
                if e.get("isSidechain") is True:
                    s["subagent_messages"] += 1
                bucket = s["models"].setdefault(f"{model[:80]}|{tier}", {"model": model[:80], "tier": tier, "messages": 0,
                                                                        **{k: 0 for k in CLAUDE_KEYS}})
                bucket["messages"] += 1
                for k in CLAUDE_KEYS:
                    bucket[k] += row[k]
    out = []
    for s in sessions.values():
        # 会话记录在一个或多个文件中（同一会话 ID）；任一文件出现过标记即视为属于当前议题。整份文件都扫描，
        # 不限于时间窗：研讨任务通常写在会话开头的用户消息里
        s["marker_seen"] = bool(s.pop("files") & marked)
        s["models"] = list(s["models"].values())
        s["first_at"], s["last_at"] = iso(s["first_at"]), iso(s["last_at"])
        out.append(s)
    return sorted(out, key=lambda s: s["first_at"]), duplicates


def collect_codex(root, since, until, budget, errors, marker=""):
    out = []
    for path in candidate_files(root, "rollout-", since, errors):
        if not budget.take(path):
            continue
        meta = {"session_id": path.stem[-36:], "cwd": "", "model": None, "effort": None}
        before, inside, after = None, None, False
        first, last, marked = None, None, False
        try:
            fh = open(path, encoding="utf-8", errors="replace")
        except OSError as e:
            errors.append(f"无法打开 {path.name}：{e.strerror}")
            continue
        with fh:
            for line in fh:
                if marker and not marked and marker in line:
                    marked = True
                if not any(k in line for k in ('"token_count"', '"session_meta"', '"turn_context"')):
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(e, dict):
                    continue
                p = e.get("payload") if isinstance(e.get("payload"), dict) else {}
                ts = parse_ts(e.get("timestamp"))
                if e.get("type") == "session_meta":
                    if isinstance(p.get("id"), str):
                        meta["session_id"] = p["id"][:80]
                    if isinstance(p.get("cwd"), str):
                        meta["cwd"] = p["cwd"][:300]
                elif e.get("type") == "turn_context":
                    if ts is not None and ts > until:
                        continue
                    if isinstance(p.get("model"), str):
                        meta["model"] = p["model"][:80]
                    effort = p.get("effort") or p.get("reasoning_effort")
                    if isinstance(effort, str):
                        meta["effort"] = effort[:20]
                elif p.get("type") == "token_count" and ts is not None:
                    info = p.get("info") if isinstance(p.get("info"), dict) else {}
                    total = info.get("total_token_usage")
                    if not isinstance(total, dict):
                        continue
                    usage = {k: num(total.get(k)) for k in CODEX_KEYS}
                    if ts < since:
                        before = usage
                    elif ts <= until:
                        inside = usage
                        first = ts if first is None else first
                        last = ts
                    else:
                        after = True
        if inside is None:
            continue
        base = before or {k: 0 for k in CODEX_KEYS}
        out.append({**meta, "first_at": iso(first), "last_at": iso(last),
                    "usage": {k: max(0, inside[k] - base[k]) for k in CODEX_KEYS},
                    "partial": before is not None or after, "marker_seen": marked})
    return sorted(out, key=lambda s: s["first_at"])


def _parse_workspace_uris(raw):
    """解析 conversation_summaries.workspace_uris 的 file:// URI 列表；优先返回含 octopus-consultative 的路径"""
    if not isinstance(raw, str) or not raw:
        return ""
    try:
        uris = json.loads(raw)
    except ValueError:
        return ""
    if not isinstance(uris, list):
        return ""
    paths = []
    for u in uris:
        if not isinstance(u, str) or not u.startswith("file://"):
            continue
        parsed = urllib.parse.urlparse(u)
        if parsed.scheme != "file":
            continue
        path = urllib.parse.unquote(parsed.path or "")
        if path:
            paths.append(path)
    for p in paths:
        if "octopus-consultative" in p:
            return p
    return paths[0] if paths else ""


def _query_agy_db(uri):
    con = sqlite3.connect(uri, uri=True, timeout=2.0)
    try:
        return con.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries").fetchall()
    finally:
        con.close()


def _load_agy_workspaces(root, errors):
    """只读打开 conversation_summaries.db，返回 ({conversation_id: cwd}, db_ok)；缺失或损坏记入 errors"""
    db_path = root / "conversation_summaries.db"
    try:
        st = db_path.lstat()
    except FileNotFoundError:
        errors.append("缺少 conversation_summaries.db，无法获取 agy 会话工作目录")
        return {}, False
    except OSError as e:
        errors.append(f"无法读取 conversation_summaries.db：{e.strerror}")
        return {}, False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        errors.append("conversation_summaries.db 不是普通文件或为符号链接，已跳过")
        return {}, False
    quoted = urllib.parse.quote(os.path.abspath(str(db_path)), safe="/")
    try:
        try:
            rows = _query_agy_db(f"file:{quoted}?mode=ro")
        except sqlite3.OperationalError:
            rows = _query_agy_db(f"file:{quoted}?mode=ro&immutable=1")
    except sqlite3.Error as e:
        errors.append(f"读取 conversation_summaries.db 失败：{e}")
        return {}, False
    out = {}
    for cid, ws_raw in rows:
        if isinstance(cid, str) and cid:
            cwd = _parse_workspace_uris(ws_raw)
            if cwd:
                out[cid] = cwd
    return out, True


def _agy_transcript_path(conv_dir, errors):
    """定位单个 agy 会话的日志路径：优先 transcript.jsonl，缺失时回退 transcript_full.jsonl；绝不跟随符号链接"""
    logs_dir = conv_dir / ".system_generated" / "logs"
    for name in ("transcript.jsonl", "transcript_full.jsonl"):
        tp = logs_dir / name
        try:
            st = tp.lstat()
        except FileNotFoundError:
            continue
        except OSError as e:
            errors.append(f"无法读取 {conv_dir.name}/{name}：{e.strerror}")
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        return tp, st
    return None, None


def collect_agy(root, since, until, budget, errors, marker=""):
    """汇总 Antigravity (agy) 会话在时间窗内的 PLANNER_RESPONSE token 用量"""
    brain_dir = root / "brain"
    try:
        bst = brain_dir.lstat()
    except FileNotFoundError:
        return []
    except OSError as e:
        errors.append(f"无法读取 brain 目录：{e.strerror}")
        return []
    if stat.S_ISLNK(bst.st_mode) or not stat.S_ISDIR(bst.st_mode):
        return []
    candidates = []
    try:
        with os.scandir(brain_dir) as it:
            for entry in it:
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError as e:
                    errors.append(f"无法读取 {entry.name}：{e.strerror}")
                    continue
                tp, st = _agy_transcript_path(Path(entry.path), errors)
                if tp is not None and st.st_mtime >= since - MTIME_SLACK_SEC:
                    candidates.append((st.st_mtime, entry.name, tp))
    except OSError as e:
        errors.append(f"无法遍历 brain 目录：{e.strerror}")
        return []
    if not candidates:
        return []
    parsed = []
    for _, conv_id, tp in sorted(candidates):
        if not budget.take(tp):
            continue
        try:
            fh = open(tp, encoding="utf-8", errors="replace")
        except OSError as e:
            errors.append(f"无法打开 {tp.name}：{e.strerror}")
            continue
        seen_steps, buckets, before, after, marked = set(), {}, False, False, False
        with fh:
            for line in fh:
                if marker and not marked and marker in line:
                    marked = True
                if '"input_tokens"' not in line and '"output_tokens"' not in line and '"cache_read_tokens"' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(e, dict) or e.get("type") != "PLANNER_RESPONSE":
                    continue
                if not any(isinstance(e.get(k), int) and not isinstance(e.get(k), bool) for k in AGY_KEYS):
                    continue
                si = e.get("step_index")
                if isinstance(si, int) and not isinstance(si, bool):
                    if si in seen_steps:
                        continue
                    seen_steps.add(si)
                ts = parse_ts(e.get("created_at"))
                if ts is None:
                    continue
                if ts < since:
                    before = True
                    continue
                if ts > until:
                    after = True
                    continue
                model = e["model"][:80] if isinstance(e.get("model"), str) and e.get("model") else None
                effort = e.get("effort")[:20] if isinstance(e.get("effort"), str) and e.get("effort") else None
                b = buckets.setdefault(model or "", {"model": model, "effort": effort, "first_at": ts, "last_at": ts,
                                                     "usage": {k: 0 for k in AGY_KEYS}})
                b["first_at"], b["last_at"] = min(b["first_at"], ts), max(b["last_at"], ts)
                if not b["effort"] and effort:
                    b["effort"] = effort
                for k in AGY_KEYS:
                    b["usage"][k] += num(e.get(k))
        if buckets:
            parsed.append((conv_id, buckets, before or after, marked))
    if not parsed:
        return []
    workspaces, db_ok = _load_agy_workspaces(root, errors)
    out = []
    missing_cwd = 0
    for conv_id, buckets, partial, marked in parsed:
        cwd = workspaces.get(conv_id, "")[:300]
        if db_ok and not cwd:
            missing_cwd += 1
        for b in buckets.values():
            out.append({
                "runnerType": "agy",
                "session_id": conv_id[:80],
                "cwd": cwd,
                "model": b["model"],
                "effort": b["effort"],
                "first_at": iso(b["first_at"]),
                "last_at": iso(b["last_at"]),
                "usage": b["usage"],
                "partial": partial,
                "marker_seen": marked,
            })
    if db_ok and missing_cwd:
        errors.append(f"conversation_summaries.db 缺少 {missing_cwd} 个 agy 会话的工作目录记录")
    return sorted(out, key=lambda s: s["first_at"])


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--since", required=True)
    ap.add_argument("--until", required=True)
    ap.add_argument("--marker", default="")
    ap.add_argument("--claude-dir", default=str(Path.home() / ".claude" / "projects"))
    ap.add_argument("--codex-dir", default=str(Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"))
    ap.add_argument("--agy-dir", default=str(Path(os.environ.get("AGY_HOME") or Path.home() / ".gemini" / "antigravity-cli")))
    ap.add_argument("--max-bytes", type=int, default=MAX_BYTES)
    args = ap.parse_args(argv)
    since, until = parse_ts(args.since), parse_ts(args.until)
    if since is None or until is None or until < since:
        ap.error("时间窗无效")
    errors = []
    budget = Budget(args.max_bytes, MAX_FILES)
    claude, duplicates = collect_claude(Path(args.claude_dir), since, until, budget, errors, args.marker)
    codex = collect_codex(Path(args.codex_dir), since, until, budget, errors, args.marker)
    agy = collect_agy(Path(args.agy_dir), since, until, budget, errors, args.marker)
    if budget.exhausted:
        errors.append("会话记录超过单次采集上限，部分文件未读取")
    sessions = (
        [{"runnerType": "claude", **s} for s in claude]
        + [{"runnerType": "codex", **s} for s in codex]
        + agy
    )
    json.dump({
        "version": VERSION,
        "since": iso(since),
        "until": iso(until),
        "supported_runners": list(SUPPORTED_RUNNERS),
        "sessions": sessions,
        "claude_duplicates": duplicates,
        "errors": errors[:50],
    }, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

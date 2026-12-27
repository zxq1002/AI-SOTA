"""席位用量入档（方案 D）：python3 -m unittest discuss/test_usage.py（npm test 会一并运行）

用合成的会话记录验证只读采集脚本 usage_collect.py 与执行器的归属、计价、对账和账号额度变化：
并发会话、重复消息、重试、阶段跨界、窗口重置与采集失败。
"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
os.environ.setdefault("WORKER_STATE_DIR", tempfile.mkdtemp(prefix="worker-state-"))
os.environ.setdefault("WORKER_USAGE_SNAPSHOTS", "0")
os.environ.setdefault("DISCUSSION_SCRIPTS_DIR", str(Path(__file__).parent / "fixtures" / "fake-codex-review"))
import worker  # noqa: E402

COLLECTOR = Path(__file__).parent / "usage_collect.py"
SINCE, UNTIL = "2026-10-20T10:00:00.000Z", "2026-10-20T11:00:00.000Z"
HOST, SEAT, OTHER, UNRELATED = "host-session", "seat-session", "other-session", "unrelated-council-session"
AGY_SEAT, AGY_UNRELATED = "agy-seat-conv", "agy-unrelated-conv"
MARKER = "001-sota-x"
# 插件的席位临时目录：octopus-consultative.<派发 shell 的进程号>.<随机数>.<6 位>/workspace
SEAT_PID, CODEX_PID, AGY_PID, UNRELATED_PID, AGY_UNRELATED_PID = 4242, 4343, 4444, 9999, 8888
SEAT_CWD = f"/tmp/octopus-consultative.{SEAT_PID}.123456.AbCdEf/workspace"
UNRELATED_CWD = f"/tmp/octopus-consultative.{UNRELATED_PID}.777.XyZabc/workspace"
CODEX_CWD = f"/tmp/octopus-consultative.{CODEX_PID}.55.QwErTy/workspace"
AGY_CWD = f"/tmp/octopus-consultative.{AGY_PID}.66.AgYws1/workspace"
AGY_UNRELATED_CWD = f"/tmp/octopus-consultative.{AGY_UNRELATED_PID}.99.AgYws2/workspace"
OWNER_PIDS = frozenset({SEAT_PID, CODEX_PID, AGY_PID, 1, 2})
USAGE = ("Current session: {s}% used · resets {r5}\n"
         "Current week (all models): {w}% used · resets Oct 27, 3am (Asia/Shanghai)\n")


def assistant(ts, session, cwd, model, mid, rid, usage, sidechain=False):
    return json.dumps({"type": "assistant", "timestamp": ts, "sessionId": session, "cwd": cwd, "requestId": rid,
                       "isSidechain": sidechain, "message": {"id": mid, "model": model, "usage": usage}})


def user_line(session, cwd, text):
    return json.dumps({"type": "user", "timestamp": "2026-10-20T10:09:00.000Z", "sessionId": session, "cwd": cwd,
                       "message": {"role": "user", "content": text}}, ensure_ascii=False)


def agy_step(step_index, ts, model, inp, cache_read, out, effort=None):
    obj = {"step_index": step_index, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
           "created_at": ts, "input_tokens": inp, "cache_read_tokens": cache_read, "output_tokens": out}
    if model is not None:
        obj["model"] = model
    if effort is not None:
        obj["effort"] = effort
    return json.dumps(obj)


def write_agy_db(agy_root, rows):
    db = agy_root / "conversation_summaries.db"
    con = sqlite3.connect(str(db))
    con.execute("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL)")
    con.executemany("INSERT INTO conversation_summaries VALUES (?, ?)", rows)
    con.commit()
    con.close()
    return db


def write_fixture(root, home, marker=MARKER):
    """合成服务器上的会话记录：宿主、Claude 席位（任务引用当前讨论目录）、同期另一个研讨的席位（同样在 octopus 临时目录，
    但没有出现当前讨论目录名）、同期无关会话、Codex 席位、Antigravity (agy) 席位与同期无关 agy 会话"""
    claude = root / "claude"
    (claude / "-data-dg").mkdir(parents=True)
    (claude / f"-tmp-octopus-consultative-{SEAT_PID}-123456-AbCdEf-workspace").mkdir()
    (claude / "-Users-x-other").mkdir()
    host = [
        # 窗口开始前的消息：不计入
        assistant("2026-10-20T09:59:59.000Z", HOST, home, "claude-opus-5-5", "m0", "r0", {"input_tokens": 999, "output_tokens": 999}),
        assistant("2026-10-20T10:01:00.000Z", HOST, home, "claude-opus-5-5", "m1", "r1",
                  {"input_tokens": 1000, "output_tokens": 2000, "cache_read_input_tokens": 10000, "cache_creation_input_tokens": 7000,
                   "cache_creation": {"ephemeral_5m_input_tokens": 3000, "ephemeral_1h_input_tokens": 4000}}),
        # 同一请求的另一个内容块：重复记录同一份用量，去重
        assistant("2026-10-20T10:01:00.500Z", HOST, home, "claude-opus-5-5", "m1", "r1",
                  {"input_tokens": 1000, "output_tokens": 2000, "cache_read_input_tokens": 10000, "cache_creation_input_tokens": 7000,
                   "cache_creation": {"ephemeral_5m_input_tokens": 3000, "ephemeral_1h_input_tokens": 4000}}),
        # 子代理消息（同一会话）
        assistant("2026-10-20T10:02:00.000Z", HOST, home, "claude-haiku-5-5", "m2", "r2",
                  {"input_tokens": 150000, "output_tokens": 100}, sidechain=True),
        # CLI 占位消息
        assistant("2026-10-20T10:03:00.000Z", HOST, home, "<synthetic>", "m3", "r3", {"input_tokens": 0, "output_tokens": 0}),
        # 窗口结束后：不计入
        assistant("2026-10-20T11:00:01.000Z", HOST, home, "claude-opus-5-5", "m4", "r4", {"input_tokens": 999, "output_tokens": 999}),
    ]
    (claude / "-data-dg" / f"{HOST}.jsonl").write_text("\n".join(host) + "\nnot json\n")
    seat_cwd = SEAT_CWD
    (claude / f"-tmp-octopus-consultative-{SEAT_PID}-123456-AbCdEf-workspace" / f"{SEAT}.jsonl").write_text("\n".join([
        user_line(SEAT, seat_cwd, f"复审任务：按 debates/{marker}/report/r-v0.2.md:行号 标注问题位置"),
        assistant("2026-10-20T10:10:00.000Z", SEAT, seat_cwd, "claude-sonnet-5-5", "s1", "q1",
                  {"input_tokens": 100, "output_tokens": 1000, "cache_read_input_tokens": 20000, "cache_creation_input_tokens": 5000}),
    ]) + "\n")
    # 同期另一个研讨（不在本次尝试的 cgroup 里）：任务引用另一议题，但列目录的工具输出恰好含当前讨论目录名
    unrelated_dir = f"-tmp-octopus-consultative-{UNRELATED_PID}-777-XyZabc-workspace"
    (claude / unrelated_dir).mkdir()
    (claude / unrelated_dir / f"{UNRELATED}.jsonl").write_text("\n".join([
        user_line(UNRELATED, UNRELATED_CWD, "复审任务：按 debates/002-sota-other/report/x.md:行号 标注"),
        json.dumps({"type": "user", "timestamp": "2026-10-20T10:11:00.000Z", "sessionId": UNRELATED, "cwd": UNRELATED_CWD,
                    "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1",
                                                             "content": f"{marker}\n002-sota-other\n"}]}}, ensure_ascii=False),
        assistant("2026-10-20T10:12:00.000Z", UNRELATED, UNRELATED_CWD, "claude-opus-5-5", "u1", "v1",
                  {"input_tokens": 1000000, "output_tokens": 1000})]) + "\n")
    (claude / "-Users-x-other" / f"{OTHER}.jsonl").write_text(
        assistant("2026-10-20T10:20:00.000Z", OTHER, "/home/aidg/other", "claude-opus-5-5", "o1", "p1", {"input_tokens": 10, "output_tokens": 10}) + "\n")
    codex = root / "codex" / "2026" / "10" / "20"
    codex.mkdir(parents=True)
    def tc(ts, total):
        return json.dumps({"timestamp": ts, "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": total}}})
    (codex / "rollout-2026-10-20T09-50-00-codexseat.jsonl").write_text("\n".join([
        json.dumps({"timestamp": "2026-10-20T09:50:00.000Z", "type": "session_meta", "payload": {"id": "codex-seat", "cwd": CODEX_CWD}}),
        json.dumps({"timestamp": "2026-10-20T09:50:01.000Z", "type": "turn_context", "payload": {"model": "gpt-6.1-sol", "effort": "high"}}),
        json.dumps({"timestamp": "2026-10-20T09:50:02.000Z", "type": "response_item", "payload": {"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": f"按 debates/{marker}/report/r-v0.2.md:行号 复核"}]}}, ensure_ascii=False),
        tc("2026-10-20T09:55:00.000Z", {"input_tokens": 100, "cached_input_tokens": 50, "output_tokens": 10, "reasoning_output_tokens": 1}),
        tc("2026-10-20T10:30:00.000Z", {"input_tokens": 300, "cached_input_tokens": 150, "output_tokens": 30, "reasoning_output_tokens": 3}),
        tc("2026-10-20T11:30:00.000Z", {"input_tokens": 900, "cached_input_tokens": 450, "output_tokens": 90, "reasoning_output_tokens": 9}),
    ]) + "\n")
    agy = root / "agy"
    for cid, lines in (
        (AGY_SEAT, [
            json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-10-20T09:54:00.000Z",
                        "content": f"复核 debates/{marker}/report/r-v0.2.md"}, ensure_ascii=False),
            agy_step(1, "2026-10-20T09:55:00.000Z", "gemini-3.8-flash-high", 999, 100, 99),
            agy_step(2, "2026-10-20T10:15:00.000Z", "gemini-3.8-flash-high", 1000, 500, 200),
            agy_step(2, "2026-10-20T10:15:01.000Z", "gemini-3.8-flash-high", 1000, 500, 200),
            agy_step(3, "2026-10-20T10:16:00.000Z", "gemini-3.8-flash-high", 300, 0, 100),
        ]),
        (AGY_UNRELATED, [
            json.dumps({"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-10-20T10:20:00.000Z",
                        "content": "其他议题"}, ensure_ascii=False),
            agy_step(1, "2026-10-20T10:21:00.000Z", "gemini-3.8-flash-high", 5000, 1000, 500),
        ]),
    ):
        logs_dir = agy / "brain" / cid / ".system_generated" / "logs"
        logs_dir.mkdir(parents=True)
        (logs_dir / "transcript.jsonl").write_text("\n".join(lines) + "\n")
    write_agy_db(agy, [
        (AGY_SEAT, json.dumps([f"file://{AGY_CWD}"])),
        (AGY_UNRELATED, json.dumps([f"file://{AGY_UNRELATED_CWD}"])),
    ])
    return claude, root / "codex", agy


def collect(root, home):
    claude, codex, agy = write_fixture(root, home)
    r = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL, "--marker", MARKER,
                        "--claude-dir", str(claude), "--codex-dir", str(codex), "--agy-dir", str(agy)],
                       capture_output=True, text=True, check=True)
    return r.stdout


class Collector(unittest.TestCase):
    def test_dedupe_window_and_cumulative_codex_delta(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw = collect(Path(tmp), "/data/dg/debates/001-sota-x")
        raw_obj = json.loads(raw)
        self.assertEqual(raw_obj["version"], 2)
        self.assertEqual(raw_obj["supported_runners"], ["claude", "codex", "agy"])
        data = worker.validate_collected(raw)
        self.assertEqual(data["supported_runners"], ["claude", "codex", "agy"])
        self.assertEqual(data["claude_duplicates"], 1)
        sessions = {s["session_id"]: s for s in data["claude"]}
        self.assertEqual(set(sessions), {HOST, SEAT, OTHER, UNRELATED})
        self.assertTrue(sessions[SEAT]["marker_seen"])
        self.assertTrue(sessions[UNRELATED]["marker_seen"], "工具输出恰好含当前目录名：正文命中不能作为归属依据")
        host = {(b["model"], b["tier"]): b for b in sessions[HOST]["models"]}
        self.assertEqual(set(host), {("claude-opus-5-5", ""), ("claude-haiku-5-5", "long")}, "窗外、占位消息不计；长提示单独分档")
        opus = host[("claude-opus-5-5", "")]
        self.assertEqual((opus["messages"], opus["input"], opus["cache_write_5m"], opus["cache_write_1h"]), (1, 1000, 3000, 4000))
        self.assertEqual(sessions[HOST]["subagent_messages"], 1)
        self.assertEqual(sessions[SEAT]["models"][0]["cache_write_unsplit"], 5000, "旧记录没有按 TTL 拆分")
        [cx] = data["codex"]
        self.assertEqual(cx["usage"]["input_tokens"], 200, "只计窗口内的累计增量")
        self.assertTrue(cx["partial"])
        self.assertEqual((cx["model"], cx["effort"]), ("gpt-6.1-sol", "high"))
        self.assertTrue(cx["marker_seen"])
        agy_sessions = {s["session_id"]: s for s in data["agy"]}
        self.assertEqual(set(agy_sessions), {AGY_SEAT, AGY_UNRELATED})
        agy_seat = agy_sessions[AGY_SEAT]
        self.assertEqual(agy_seat["cwd"], AGY_CWD)
        self.assertEqual(agy_seat["model"], "gemini-3.8-flash-high")
        self.assertEqual(agy_seat["usage"], {"input_tokens": 1300, "cache_read_tokens": 500, "output_tokens": 300})
        self.assertTrue(agy_seat["partial"])
        self.assertTrue(agy_seat["marker_seen"])

    def test_agy_db_missing_corrupted_uri_fallback_and_multimodel(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            empty = root / "empty"
            empty.mkdir()
            # 1. DB 缺失时在 errors 中明确报错，缺失 transcript.jsonl 回退 transcript_full.jsonl，且空 cwd 的 agy 归为 unbound（不是 other）
            agy1 = root / "agy1"
            logs1 = agy1 / "brain" / "conv-fallback" / ".system_generated" / "logs"
            logs1.mkdir(parents=True)
            (logs1 / "transcript_full.jsonl").write_text("\n".join([
                agy_step(1, "2026-10-20T10:05:00.000Z", "gemini-3.8-flash-high", 100, 20, 30),
                agy_step(2, "2026-10-20T10:06:00.000Z", "gemini-4-neon-high", 200, 50, 40),
            ]) + "\n")
            r1 = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL,
                                 "--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy1)],
                                capture_output=True, text=True, check=True)
            d1 = worker.validate_collected(r1.stdout)
            self.assertTrue(any("缺少 conversation_summaries.db" in e for e in d1["errors"]))
            self.assertEqual(len(d1["agy"]), 2)
            self.assertTrue(all(s["cwd"] == "" for s in d1["agy"]))
            calls1, totals1 = worker.usage_attribution(d1, "", [], {("agy", "gemini-3.8-flash-high"): ["advisor"],
                                                                     ("agy", "gemini-4-neon-high"): ["advisor"]}, "/home")
            self.assertEqual(len(calls1), 2)
            self.assertTrue(all(c["kind"] == "unbound" for c in calls1))
            self.assertNotIn("other", totals1)
            self.assertEqual(totals1["unbound"]["sessions"], 1)
            # 2. DB 损坏时在 errors 中记录，不阻塞 token 采集，且空 cwd 归为 unbound
            (agy1 / "conversation_summaries.db").write_text("not a sqlite file")
            r2 = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL,
                                 "--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy1)],
                                capture_output=True, text=True, check=True)
            d2 = worker.validate_collected(r2.stdout)
            self.assertEqual(len(d2["agy"]), 2)
            self.assertTrue(any("conversation_summaries.db" in e for e in d2["errors"]))
            calls2, _ = worker.usage_attribution(d2, "", [], {("agy", "gemini-3.8-flash-high"): ["advisor"],
                                                              ("agy", "gemini-4-neon-high"): ["advisor"]}, "/home")
            self.assertTrue(all(c["kind"] == "unbound" for c in calls2))
            # 3. DB 存在但缺少会话行时明确报缺行并归为 unbound
            agy_missing_row = root / "agy_missing_row"
            logs_mr = agy_missing_row / "brain" / "conv-no-row" / ".system_generated" / "logs"
            logs_mr.mkdir(parents=True)
            (logs_mr / "transcript.jsonl").write_text(agy_step(1, "2026-10-20T10:07:00.000Z", "gemini-3.8-flash-high", 50, 0, 20) + "\n")
            write_agy_db(agy_missing_row, [("other-conv", json.dumps([f"file://{AGY_CWD}"]))])
            r_mr = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL,
                                   "--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy_missing_row)],
                                  capture_output=True, text=True, check=True)
            d_mr = worker.validate_collected(r_mr.stdout)
            self.assertTrue(any("缺少 1 个 agy 会话的工作目录记录" in e for e in d_mr["errors"]))
            calls_mr, totals_mr = worker.usage_attribution(d_mr, "", [], {("agy", "gemini-3.8-flash-high"): ["advisor"]}, "/home")
            self.assertEqual(calls_mr[0]["kind"], "unbound")
            self.assertNotIn("other", totals_mr)
            # 4. 多 URI 与 URL 编码路径优先选择 octopus-consultative，且同时存在 transcript.jsonl 与 transcript_full.jsonl 不双计
            agy2 = root / "agy2"
            logs2 = agy2 / "brain" / "conv-uri" / ".system_generated" / "logs"
            logs2.mkdir(parents=True)
            (logs2 / "transcript.jsonl").write_text("\n".join([
                agy_step(1, "2026-10-20T10:10:00.000Z", "gemini-3.8-flash-high", 111, 22, 33),
                agy_step(2, "2026-10-20T10:11:00.000Z", "gemini-4-neon-high", 200, 0, 50),
            ]) + "\n")
            (logs2 / "transcript_full.jsonl").write_text(
                agy_step(1, "2026-10-20T10:10:00.000Z", "gemini-3.8-flash-high", 9999, 9999, 9999) + "\n")
            encoded_seat = f"/tmp/dir%20with%20space/octopus-consultative.{AGY_PID}.1.abcdef/workspace"
            write_agy_db(agy2, [("conv-uri", json.dumps(["file:///tmp/other%20dir", f"file://{encoded_seat}"]))])
            r3 = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL,
                                 "--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy2)],
                                capture_output=True, text=True, check=True)
            d3 = worker.validate_collected(r3.stdout)
            self.assertEqual(d3["errors"], [])
            self.assertEqual(len(d3["agy"]), 2)
            expected_cwd = f"/tmp/dir with space/octopus-consultative.{AGY_PID}.1.abcdef/workspace"
            self.assertTrue(all(s["cwd"] == expected_cwd for s in d3["agy"]))
            _, totals3 = worker.usage_attribution(d3, "", [], {("agy", "gemini-3.8-flash-high"): ["advisor"],
                                                               ("agy", "gemini-4-neon-high"): ["advisor"]}, "/home",
                                                  owner_pids=OWNER_PIDS)
            self.assertEqual(totals3["seat:agy:顾问席"]["tokens"], 111 + 22 + 33 + 200 + 50)
            self.assertEqual(totals3["seat:agy:顾问席"]["sessions"], 1, "单会话切模型时去重计数会话数")

    def test_agy_missing_model_and_symlink_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            empty = root / "empty"
            empty.mkdir()
            agy = root / "agy"
            logs = agy / "brain" / "conv-nomodel" / ".system_generated" / "logs"
            logs.mkdir(parents=True)
            # transcript.jsonl 为符号链接时跳过（不跟随）并回退读取普通文件 transcript_full.jsonl；且真实无 model 字段
            outside = root / "outside.jsonl"
            outside.write_text(agy_step(99, "2026-10-20T10:12:00.000Z", "evil", 99999, 0, 99999) + "\n")
            (logs / "transcript.jsonl").symlink_to(outside)
            (logs / "transcript_full.jsonl").write_text("\n".join([
                agy_step(1, "2026-10-20T10:12:00.000Z", None, 400, 100, 250),
                agy_step(2, "2026-10-20T10:13:00.000Z", None, 100, 0, 50),
            ]) + "\n")
            write_agy_db(agy, [("conv-nomodel", json.dumps([f"file://{AGY_CWD}"]))])
            r = subprocess.run([sys.executable, "-I", str(COLLECTOR), "--since", SINCE, "--until", UNTIL,
                                "--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy)],
                               capture_output=True, text=True, check=True)
            d = worker.validate_collected(r.stdout)
            self.assertEqual(d["errors"], [])
            self.assertEqual(len(d["agy"]), 1)
            self.assertIsNone(d["agy"][0]["model"])
            self.assertEqual(d["agy"][0]["usage"], {"input_tokens": 500, "cache_read_tokens": 100, "output_tokens": 300})

            # 1. 唯一 agy 席位时回退归属到顾问席，不记成 unknown
            calls_one, totals_one = worker.usage_attribution(
                d, "", [], {("agy", "gemini-3.8-flash-high"): ["advisor"]}, "/home", owner_pids=OWNER_PIDS)
            self.assertEqual(calls_one[0]["seat"], "顾问席")
            self.assertIn("seat:agy:顾问席", totals_one)
            self.assertNotIn("seat:agy:unknown", totals_one)
            self.assertEqual(totals_one["seat:agy:顾问席"]["tokens"], 900)

            # 2. 多个 agy 席位时不猜测，在 seat_usage_record 标记归属不完整并在摘要提示
            w = worker.Worker()
            w.topic = {"id": 1, "publicId": "u"}
            w.agent_pids = set(OWNER_PIDS)
            w.model_config = {
                "protocol": 2,
                "bindings": {
                    "b-adv": {"runnerType": "agy", "modelId": "gemini-3.8-flash-high"},
                    "b-sec": {"runnerType": "agy", "modelId": "gemini-4-neon-high"},
                },
                "council": {"seats": [{"id": "advisor", "bindingRef": "b-adv"}, {"id": "secondary-chair", "bindingRef": "b-sec"}]},
            }
            with patch.object(worker, "USAGE_SNAPSHOTS", True), patch.object(w, "collect_usage", return_value=(d, None)):
                rec_multi = w.seat_usage_record(root, "r1", "r1-1", SINCE, UNTIL, None, None, {}, 0, [])
            self.assertTrue(rec_multi.get("incomplete_attribution"))
            self.assertEqual(rec_multi.get("attribution_issues"), ["agy席位模型缺失"])
            self.assertIn("agy席位模型缺失", worker.seat_usage_summary(rec_multi))

            # 3. 单 agy 席位下完整 seat_usage_record 正常归属顾问席且无告警
            w.model_config["council"]["seats"] = [{"id": "advisor", "bindingRef": "b-adv"}]
            with patch.object(worker, "USAGE_SNAPSHOTS", True), patch.object(w, "collect_usage", return_value=(d, None)):
                rec_single = w.seat_usage_record(root, "r1", "r1-1", SINCE, UNTIL, None, None, {}, 0, [])
            self.assertFalse(rec_single.get("incomplete_attribution"))
            summary_single = worker.seat_usage_summary(rec_single)
            self.assertIn("顾问席（agy）", summary_single)
            self.assertNotIn("unknown", summary_single)

    def test_untrusted_output_is_validated(self):
        self.assertIsNone(worker.validate_collected("not json"))
        self.assertIsNone(worker.validate_collected(json.dumps({"version": 2, "claude": [], "codex": []})))
        v = worker.validate_collected(json.dumps({"version": 1, "claude": [{"session_id": "s", "models": [{"model": "m", "input": -5, "output": True}]}],
                                                  "codex": [{"usage": {"input_tokens": "9"}}]}))
        self.assertEqual((v["claude"][0]["models"][0]["input"], v["claude"][0]["models"][0]["output"]), (0, 0))
        self.assertEqual(v["codex"][0]["usage"]["input_tokens"], 0)
        self.assertEqual(v["supported_runners"], ["claude", "codex"])


class Attribution(unittest.TestCase):
    def test_kinds_seats_costs_and_concurrency(self):
        home = "/data/dg"
        with tempfile.TemporaryDirectory() as tmp:
            data = worker.validate_collected(collect(Path(tmp), home + "/debates/001-sota-x"))
        seat_models = {("claude", "claude-sonnet-5-5"): ["primary-chair"], ("claude", "claude-opus-5-5"): ["verifier"],
                       ("codex", "gpt-6.1-sol"): ["skeptic"], ("agy", "gemini-3.8-flash-high"): ["advisor"]}
        calls, totals = worker.usage_attribution(data, HOST, ["r2-1"], seat_models, home, on="2026-10-20", workdir=home + "/debates/" + MARKER,
                                                 owner_pids=OWNER_PIDS)
        kinds = {(c["provider"], c["session_id"]): c["kind"] for c in calls}
        self.assertEqual(kinds[("claude", HOST)], "host")
        self.assertEqual(kinds[("claude", SEAT)], "seat")
        self.assertEqual(kinds[("claude", OTHER)], "other")
        self.assertEqual(kinds[("claude", UNRELATED)], "unbound", "属主进程不在本次尝试的 cgroup 中，正文含目录名也不认领")
        self.assertEqual(kinds[("agy", AGY_SEAT)], "seat")
        self.assertEqual(kinds[("agy", AGY_UNRELATED)], "unbound")
        # 属主进程在 cgroup 中出现过才是席位；不在则即使任务引用当前目录也不认领
        self.assertEqual(worker.classify_session("claude", "s", SEAT_CWD, "", HOST, home, "", False, OWNER_PIDS), "seat")
        self.assertEqual(worker.classify_session("claude", "s", SEAT_CWD, "", HOST, home, "", True, frozenset({1})), "unbound")
        self.assertEqual(worker.classify_session("claude", "s", "/tmp/octopus-consultative.abcdef/workspace", "", HOST, home, "", True, OWNER_PIDS),
                         "unbound", "目录名格式无法取出属主进程号时不认领")
        self.assertEqual(worker.seat_owner_pid("", f"-tmp-octopus-consultative-{SEAT_PID}-123456-AbCdEf-workspace"), SEAT_PID)
        self.assertNotIn("seat:claude:核验席", totals, "同期另一个研讨的 Opus 会话不计入本议题的核验席")
        self.assertIsNone([c for c in calls if c["session_id"] == UNRELATED][0]["archive"])
        self.assertEqual(kinds[("codex", "codex-seat")], "seat")
        # Opus 5.5：1000×4 + 2000×20 + 10000×0.20 + 3000×5 + 4000×8 = 93000 → $0.093；Haiku 5.5 长提示档 150000×0.50 + 100×2.50
        host_cost = 0.093 + (150000 * 0.50 + 100 * 2.50) / 1e6
        self.assertAlmostEqual(totals["host"]["cost_usd"], host_cost, places=6)
        # Sonnet 5.5 席位：100×2 + 1000×10 + 20000×0.10 + 5000×4（未拆分的缓存写入按 1 小时单价估算）
        seat = totals["seat:claude:主主持"]
        self.assertAlmostEqual(seat["cost_usd"], (200 + 10000 + 2000 + 20000) / 1e6, places=6)
        self.assertTrue([c for c in calls if c["session_id"] == SEAT][0]["cost_estimated"])
        self.assertFalse(totals["seat:codex:质疑席"]["priced"], "Codex 没有登记单价，只记 token")
        self.assertFalse(totals["seat:agy:顾问席"]["priced"], "Antigravity 没有登记单价，只记 token")
        self.assertEqual(totals["seat:agy:顾问席"]["tokens"], 2100)
        self.assertEqual([c["archive"] for c in calls if c["kind"] == "seat"], ["r2-1", "r2-1", "r2-1"])
        # Codex 的缓存输入、推理输出分别是输入、输出的分项：合计只取输入加输出（窗内增量 200 + 20）
        self.assertEqual(totals["seat:codex:质疑席"]["tokens"], 220)
        self.assertEqual(worker.call_total_tokens("codex", {"input_tokens": 1000, "cached_input_tokens": 900,
                                                            "output_tokens": 100, "reasoning_output_tokens": 80}), 1100)
        self.assertEqual(worker.call_total_tokens("agy", {"input_tokens": 1000, "cache_read_tokens": 400, "output_tokens": 200}), 1600)
        self.assertEqual(totals["other"]["sessions"], 1)
        self.assertIsNone(worker.price_for("gpt-6.1-sol")[0])
        self.assertEqual(worker.price_for("claude-opus-5-5-20261001")[1], "claude-opus-5-5", "最长前缀优先")
        self.assertEqual(worker.price_for("claude-opus-5")[1], "claude-opus-5")

    def test_reset_time_jitter_is_the_same_window(self):
        """/usage 对同一窗口的重置时间有 1 分钟抖动（2026-10-22 线上实测）：数分钟内视为同一窗口，真正跨过重置仍识别"""
        same = worker.same_reset_window
        self.assertTrue(same("Oct 22, 8:19am (Asia/Shanghai)", "Oct 22, 8:20am (Asia/Shanghai)"))
        self.assertTrue(same("Oct 28, 2:59am (Asia/Shanghai)", "Oct 28, 3am (Asia/Shanghai)"))
        from datetime import datetime as dt
        # 按判定时刻所在的真实年份处理闰年与跨年（重置时间的文字不带年份）
        self.assertTrue(same("Dec 31, 11:59pm (Asia/Shanghai)", "Jan 1, 12am (Asia/Shanghai)", dt(2026, 12, 31, 20)), "跨年")
        self.assertTrue(same("Dec 31, 11:59pm (Asia/Shanghai)", "Jan 1, 12am (Asia/Shanghai)", dt(2027, 1, 1, 0, 5)), "跨年后判定")
        self.assertTrue(same("Feb 28, 11:59pm (Asia/Shanghai)", "Mar 1, 12am (Asia/Shanghai)", dt(2026, 2, 28, 20)), "非闰年二月末")
        self.assertTrue(same("Feb 28, 11:59pm (Asia/Shanghai)", "Mar 1, 12am (Asia/Shanghai)", dt(2027, 3, 1, 1)), "非闰年二月末之后判定")
        self.assertTrue(same("Feb 29, 11:59pm (Asia/Shanghai)", "Mar 1, 12am (Asia/Shanghai)", dt(2028, 2, 29, 20)), "闰年二月末")
        self.assertFalse(same("Feb 28, 11:59pm (Asia/Shanghai)", "Mar 1, 12am (Asia/Shanghai)", dt(2028, 2, 28, 20)),
                         "闰年中 2 月 28 日与 3 月 1 日相差一天，是不同窗口")
        self.assertTrue(same("Oct 22, 12pm", "Oct 22, 12:01pm"))
        self.assertFalse(same("Oct 22, 3:20am (Asia/Shanghai)", "Oct 22, 8:20am (Asia/Shanghai)"), "5 小时窗口真正重置")
        self.assertFalse(same("Oct 21, 3am (Asia/Shanghai)", "Oct 28, 3am (Asia/Shanghai)"), "周窗口真正重置")
        self.assertFalse(same("Oct 22, 8:19am (Asia/Shanghai)", "Oct 22, 8:20am (UTC)"), "时区不同按文字比较")
        self.assertFalse(same("in 2 hours", "in 3 hours"), "无法解析按文字比较")
        self.assertIsNone(worker.reset_datetime("Feb 30, 1am", dt(2026, 2, 1)))
        self.assertIsNone(worker.reset_datetime("Feb 29, 1am", dt(2026, 7, 1)), "2025–2027 年都不是闰年，2 月 29 日不存在")
        # 审查反例：非闰年二月末的 1 分钟跨日不再误判为跨过重置
        feb = lambda pct, t: json.dumps({"result": f"Current session: {pct}% used · resets {t} (Asia/Shanghai)\n"})
        ch = worker.account_change(feb(30, "Feb 28, 11:59pm"), feb(48, "Mar 1, 12am"), False, now=dt(2026, 2, 28, 20))
        self.assertEqual((ch["session"]["status"], ch["session"]["net"]), ("ok", 18.0))
        pre = json.dumps({"result": "Current session: 30% used · resets Oct 22, 8:19am (Asia/Shanghai)\n"
                                    "Current week (all models): 31% used · resets Oct 28, 2:59am (Asia/Shanghai)\n"})
        post = json.dumps({"result": "Current session: 48% used · resets Oct 22, 8:20am (Asia/Shanghai)\n"
                                     "Current week (all models): 33% used · resets Oct 28, 3am (Asia/Shanghai)\n"})
        ch = worker.account_change(pre, post, False)
        self.assertEqual((ch["session"]["status"], ch["session"]["net"], ch["week"]["net"]), ("ok", 18.0, 2.0),
                         "007 执笔阶段的真实快照：不再误判为跨过重置")

    def test_account_change_is_net_only_without_reset_concurrency_or_gaps(self):
        pre = json.dumps({"result": USAGE.format(s=10, w=40, r5="Oct 20, 1pm (Asia/Shanghai)")})
        same = json.dumps({"result": USAGE.format(s=16, w=41, r5="Oct 20, 1pm (Asia/Shanghai)")})
        reset = json.dumps({"result": USAGE.format(s=3, w=41, r5="Oct 20, 6pm (Asia/Shanghai)")})
        ok = worker.account_change(pre, same, False)
        self.assertEqual((ok["session"]["status"], ok["session"]["net"], ok["week"]["net"]), ("ok", 6.0, 1.0))
        self.assertEqual(worker.account_change(pre, reset, False)["session"]["status"], "reset")
        self.assertEqual(worker.account_change(pre, same, True)["session"]["status"], "concurrent")
        self.assertEqual(worker.account_change(pre, same, None)["session"]["status"], "unverified")
        self.assertEqual(worker.account_change(pre, None, False)["session"]["status"], "missing")
        # 任一端取不到重置时间：无法确认中间是否跨过重置，不算净消耗
        bare_pre = json.dumps({"result": "Current session: 10% used\nCurrent week (all models): 40% used\n"})
        bare_post = json.dumps({"result": "Current session: 15% used\nCurrent week (all models): 41% used\n"})
        for a, b in ((bare_pre, bare_post), (pre, bare_post), (bare_pre, same)):
            item = worker.account_change(a, b, False)["session"]
            self.assertEqual((item["status"], item["net"]), ("reset_unknown", None))
        self.assertIsNone(worker.account_change(pre, None, False)["session"]["net"])
        self.assertIn("其他设备", ok["label"])


class StageRecords(unittest.TestCase):
    """每次尝试（含失败、超时与重试）各写一份 seats.json；采集失败不影响讨论"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="usage-")
        self.home = Path(self.tmp.name) / "dg"
        self.home.mkdir()
        (self.home / ".claude").mkdir()
        (self.home / ".claude" / "council-seats.json").write_text(json.dumps({"seats": [
            {"id": "primary-chair", "provider": "claude", "model": "claude-sonnet-5-5"},
            {"id": "skeptic", "provider": "codex", "model": "gpt-6.1-sol"},
            {"id": "advisor", "provider": "agy", "model": "gemini-3.8-flash-high"}]}))
        self.patches = [patch.object(worker, "HOME", self.home), patch.object(worker, "AGENT_USER", ""),
                        patch.object(worker, "USAGE_SNAPSHOTS", True)]
        for p in self.patches:
            p.start()
        self.wd = worker.ensure_workdir({"id": 1, "publicId": "u", "title": "t", "body": "b"})

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_retries_each_get_their_own_record_from_real_collector(self):
        claude, codex, agy = write_fixture(Path(self.tmp.name), str(self.wd), marker=self.wd.name)
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        w.host_session = HOST
        w.agent_pids = set(OWNER_PIDS)
        pre = json.dumps({"result": USAGE.format(s=10, w=40, r5="Oct 20, 1pm")})
        post = json.dumps({"result": USAGE.format(s=14, w=40, r5="Oct 20, 1pm")})
        with patch.object(worker, "USAGE_COLLECT_ARGS", ["--claude-dir", str(claude), "--codex-dir", str(codex), "--agy-dir", str(agy)]), \
                patch.object(worker, "now_iso", return_value=UNTIL), patch.object(w, "report") as report:
            w.record_stage_usage(self.wd, "r2", "r2-x-a1", SINCE, pre, post, {"timed_out": True, "is_error": True}, 1, ["r2-1"])
            w.record_stage_usage(self.wd, "r2", "r2-x-a2", SINCE, pre, post, {"total_cost_usd": 0.2}, 0, ["r2-2"])
        first = json.loads((self.wd / "sota/usage/r2-x-a1/seats.json").read_text())
        second = json.loads((self.wd / "sota/usage/r2-x-a2/seats.json").read_text())
        self.assertTrue(first["timed_out"])
        self.assertEqual(first["exit_code"], 1)
        self.assertEqual(second["archives"], ["r2-2"])
        self.assertEqual(first["account"]["session"]["status"], "concurrent", "窗口内有无关会话，额度变化不算净消耗")
        self.assertEqual(first["totals"]["unbound"]["sessions"], 2)
        self.assertIn("seat:claude:主主持", first["totals"])
        self.assertEqual(first["totals"]["seat:agy:顾问席"]["tokens"], 2100)
        self.assertFalse(first.get("incomplete_attribution"))
        self.assertIsNotNone(second["reconcile"]["diff_usd"], "与 CLI 自报的宿主成本对账")
        summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
        self.assertIn("席位：顾问席（agy）", summary)
        self.assertIn("主主持（claude）$", summary)
        self.assertNotIn("agy未采集", summary)
        self.assertIn("质疑席（codex）", summary)
        self.assertIn("同期其他会话 1 个（不计入）", summary)
        self.assertIn("账号额度变化不计净消耗（有同期会话）", summary)

    def test_agy_missing_db_marks_incomplete_and_reports_unbound_in_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            agy_only = Path(tmp) / "agy"
            logs = agy_only / "brain" / "conv-nodb" / ".system_generated" / "logs"
            logs.mkdir(parents=True)
            (logs / "transcript.jsonl").write_text(
                agy_step(1, "2026-10-20T10:15:00.000Z", "gemini-3.8-flash-high", 100, 0, 50) + "\n")
            empty = Path(tmp) / "empty"
            empty.mkdir()
            w = worker.Worker()
            w.topic = {"id": 1, "publicId": "u"}
            w.host_session = HOST
            w.agent_pids = set(OWNER_PIDS)
            with patch.object(worker, "USAGE_COLLECT_ARGS", ["--claude-dir", str(empty), "--codex-dir", str(empty), "--agy-dir", str(agy_only)]), \
                    patch.object(worker, "now_iso", return_value=UNTIL), patch.object(w, "report") as report:
                w.record_stage_usage(self.wd, "r1", "r1-x-a1", SINCE, None, None, {}, 0, ["r1-1"])
            rec = json.loads((self.wd / "sota/usage/r1-x-a1/seats.json").read_text())
            self.assertTrue(rec.get("incomplete_attribution"))
            self.assertEqual(rec.get("attribution_issues"), ["agy工作目录缺失"])
            self.assertTrue(any("conversation_summaries.db" in warn for warn in rec.get("collect_warnings", [])))
            self.assertEqual(rec["totals"]["unbound"]["sessions"], 1)
            self.assertNotIn("other", rec["totals"])
            summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
            self.assertIn("agy工作目录缺失", summary)
            self.assertIn("未能证明属于本议题的席位会话 1 个（不计入）", summary)
            self.assertNotIn("同期其他会话", summary)

    def test_run_claude_records_cgroup_pids_for_seat_binding(self):
        """阶段会话运行期间每秒记录一次本次尝试 cgroup 中的进程号，供席位归属使用"""
        cg = Path(self.tmp.name) / "cgroup"
        cg.mkdir()
        fake = Path(self.tmp.name) / "claude"
        fake.write_text(f"#!{sys.executable}\nimport json,time\ntime.sleep(2.5)\nprint(json.dumps({{'type':'result'}}))\n")
        fake.chmod(0o755)
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        samples = iter([[SEAT_PID], [SEAT_PID, CODEX_PID], [CODEX_PID]] + [[]] * 100)
        with patch.object(worker, "CGROUP_BASE", cg), patch.object(worker, "CLAUDE_BIN", str(fake)), \
                patch.object(worker, "STATE_DIR", Path(self.tmp.name) / "state"), \
                patch.object(worker.AgentScope, "enter", lambda self: None), patch.object(worker.AgentScope, "kill", lambda self, timeout=10: True), \
                patch.object(worker.AgentScope, "pids", lambda self: next(samples)), patch.object(w, "report"):
            w.run_claude(self.wd, "r2", 1)
        self.assertEqual(w.agent_pids, {SEAT_PID, CODEX_PID})

    def test_incomplete_collection_marks_account_unverified(self):
        """采集返回部分结果与警告（读取失败、超过扫描上限）时，未读到的可能正是同期会话：保留已采集明细，不算净消耗"""
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        partial = {"claude": [], "codex": [], "agy": [], "opencode": [],
                   "supported_runners": ["claude", "codex", "agy"], "claude_duplicates": 0,
                   "errors": ["会话记录超过单次采集上限，部分文件未读取"]}
        pre = json.dumps({"result": USAGE.format(s=10, w=40, r5="Oct 20, 1pm")})
        post = json.dumps({"result": USAGE.format(s=15, w=40, r5="Oct 20, 1pm")})
        with patch.object(w, "collect_usage", return_value=(partial, None)), patch.object(w, "report"):
            w.record_stage_usage(self.wd, "rev2", "rev2-p-a1", SINCE, pre, post, {}, 0)
        seats = json.loads((self.wd / "sota/usage/rev2-p-a1/seats.json").read_text())
        self.assertEqual(seats["collect_warnings"], partial["errors"])
        self.assertEqual((seats["account"]["session"]["status"], seats["account"]["session"]["net"]), ("unverified", None))

    def test_collection_failure_does_not_block_and_marks_account_unverified(self):
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        with patch.object(worker, "run_agent", side_effect=OSError("launcher missing")), patch.object(w, "report") as report:
            w.record_stage_usage(self.wd, "rev2", "rev2-x-a1", SINCE, None, None, {}, 0)
        seats = json.loads((self.wd / "sota/usage/rev2-x-a1/seats.json").read_text())
        self.assertIn("launcher missing", seats["collect_error"])
        self.assertEqual(seats["account"]["session"]["status"], "missing")
        summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
        self.assertIn("席位用量未采集", summary)

    def test_disabled_snapshots_skip_collection(self):
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        with patch.object(worker, "USAGE_SNAPSHOTS", False), patch.object(worker, "run_agent") as run, patch.object(w, "report"):
            w.record_stage_usage(self.wd, "rev2", "rev2-y-a1", SINCE, None, None, {}, 0)
        run.assert_not_called()
        self.assertFalse((self.wd / "sota/usage/rev2-y-a1/seats.json").exists())


class HostModelResolution(unittest.TestCase):
    def test_normalize_and_verify_are_exact(self):
        self.assertIsNone(worker.normalize_init_model(None))
        self.assertIsNone(worker.normalize_init_model(""))
        self.assertIsNone(worker.normalize_init_model("   "))
        self.assertEqual(worker.normalize_init_model(" deepseek-v4.1-flash "), "deepseek-v4.1-flash")
        self.assertEqual(worker.verify_host_model((), None), "unpinned")
        for raw in (None, "", "   "):
            self.assertEqual(worker.verify_host_model(("deepseek-v4.1-flash",), raw), "unverified")
        self.assertEqual(worker.verify_host_model(("deepseek-v4.1-flash",), " deepseek-v4.1-flash "), "matched")
        self.assertEqual(worker.verify_host_model(("deepseek-v4.1-flash",), "deepseek-v4.1-flash[1m]"), "matched")
        for bad in ("deepseek-v4.1", "deepseek-v4.1-flash-lite", "claude-opus-5-5-20260101", "DeepSeek-v4.1-flash"):
            self.assertEqual(worker.verify_host_model(("deepseek-v4.1-flash",), bad), "mismatch", bad)

    def test_resolve_host_spec_priority_and_explicit_route_mapping(self):
        cfg = {
            "protocol": 2,
            "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-v4.1-flash", "effort": "high"}},
            "host": {"bindingRef": "b-host"},
        }
        opencode_route = {
            "id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
            "models": {
                "deepseek-v4.1-flash": {"upstreamModel": "deepseek-v4.1-flash", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "*": {"upstreamModel": "*", "originVendor": "opencode", "modelFamily": "opencode"},
            },
        }
        spec = worker.resolve_host_spec(cfg, "claude-opus-5-5", opencode_route)
        self.assertEqual(spec["requested_model"], "deepseek-v4.1-flash")
        self.assertEqual(spec["requested_model_source"], "topic_frozen")
        self.assertEqual(spec["requested_effort"], "high")
        self.assertEqual(spec["deployment_default_model"], "claude-opus-5-5")
        self.assertEqual(spec["expected_models"], ("deepseek-v4.1-flash",))
        self.assertEqual(spec["cli_model"], "deepseek-v4.1-flash")

        deepseek_route = {
            "id": "route-deepseek-compat", "version": "1", "originVendor": "deepseek", "modelFamily": "deepseek",
            "models": {
                "claude-opus-5-5": {"upstreamModel": "deepseek-v4-pro", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "deepseek-v4.1-flash": {"upstreamModel": "deepseek-v4.1-flash", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "*": {"upstreamModel": "*", "originVendor": "deepseek", "modelFamily": "deepseek"},
            },
        }
        mapped_cfg = {"protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "claude-opus-5-5", "effort": "high"}},
                      "host": {"bindingRef": "b-host"}}
        mapped = worker.resolve_host_spec(mapped_cfg, "claude-opus-5-5", deepseek_route)
        self.assertEqual(mapped["cli_model"], "claude-opus-5-5[1m]")
        self.assertEqual(mapped["expected_models"], ("claude-opus-5-5", "claude-opus-5-5[1m]", "deepseek-v4-pro"))
        for reported in ("claude-opus-5-5", "claude-opus-5-5[1m]", "deepseek-v4-pro", "deepseek-v4-pro[1m]"):
            self.assertEqual(worker.verify_host_model(mapped["expected_models"], reported), "matched", reported)
        self.assertEqual(worker.verify_host_model(mapped["expected_models"], "deepseek-flash"), "mismatch")

        # 配置自身带 [1m] 时同时接受基础名；CLI 主动加 [1m] 也接受。
        suffixed_cfg = {"protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-v4-pro[1m]"}},
                        "host": {"bindingRef": "b-host"}}
        suffixed = worker.resolve_host_spec(suffixed_cfg, "claude-opus-5-5", deepseek_route)
        self.assertEqual(suffixed["cli_model"], "deepseek-v4-pro[1m]")
        self.assertIn("deepseek-v4-pro", suffixed["expected_models"])
        self.assertEqual(worker.verify_host_model(suffixed["expected_models"], "deepseek-v4-pro"), "matched")

        # 通配路由不借用其他模型的 upstreamModel，也不把 "*" 当任意放行。
        wildcard_route = {"id": "route-wild", "version": "1", "originVendor": "opencode",
                          "models": {"other": {"upstreamModel": "other-up"}, "*": {"upstreamModel": "*"}}}
        wildcard = worker.resolve_host_spec(cfg, "claude-opus-5-5", wildcard_route)
        self.assertEqual(wildcard["expected_models"], ("deepseek-v4.1-flash",))
        self.assertEqual(worker.verify_host_model(wildcard["expected_models"], "other-up"), "mismatch")

        # v1 与未指定模型回退部署默认或 CLI 默认，不产生固定预期。
        v1 = worker.resolve_host_spec({"protocol": 1, "rows": []}, "claude-opus-5-5", None)
        self.assertEqual((v1["requested_model"], v1["requested_model_source"], v1["expected_models"]),
                         ("claude-opus-5-5", "deployment_default", ("claude-opus-5-5",)))
        cli = worker.resolve_host_spec(None, "", None)
        self.assertEqual((cli["requested_model"], cli["requested_model_source"], cli["expected_models"]),
                         (None, "cli_default", ()))
        self.assertEqual(worker.verify_host_model(cli["expected_models"], "anything"), "unpinned")

    def test_host_usage_record_is_additive_and_preserves_raw_values(self):
        spec = {
            "requested_model": "deepseek-v4.1-flash", "requested_model_source": "topic_frozen",
            "requested_effort": "high", "deployment_default_model": "claude-opus-5-5",
            "cli_model": "deepseek-v4.1-flash", "expected_models": ("deepseek-v4.1-flash",),
        }
        raw = " deepseek-v4.1-flash "
        res = {"modelUsage": {"deepseek-v4.1-flash": {"inputTokens": 1, "costUSD": 0.1},
                              "claude-haiku-5-5": {"outputTokens": 2}},
               "total_cost_usd": 0.1, "duration_ms": 1000, "num_turns": 2, "is_error": False}
        record = worker.host_usage_record(res, raw, ["plugin@source"], host_spec=spec)
        self.assertEqual(record["requested_model"], "deepseek-v4.1-flash")
        self.assertEqual(record["requested_model_source"], "topic_frozen")
        self.assertEqual(record["requested_effort"], "high")
        self.assertEqual(record["deployment_default_model"], "claude-opus-5-5")
        self.assertEqual(record["expected_models"], ["deepseek-v4.1-flash"])
        self.assertEqual(record["model_verification"], "matched")
        self.assertEqual(record["init_model"], raw)
        self.assertEqual(record["init_plugins"], ["plugin@source"])
        self.assertEqual(set(record["model_usage"]), {"deepseek-v4.1-flash", "claude-haiku-5-5"})
        self.assertEqual(record["model_usage"]["deepseek-v4.1-flash"]["inputTokens"], 1)
        for raw_value in ("", "   ", None):
            record = worker.host_usage_record({}, raw_value, host_spec=spec)
            self.assertEqual(record["init_model"], raw_value)
            self.assertEqual(record["model_verification"], "unverified")
        # 旧调用签名保持向后兼容；历史 JSON 无新增字段仍可直接读取。
        with patch.object(worker, "CLAUDE_MODEL", "claude-opus-5-5"):
            legacy = worker.host_usage_record({}, "claude-opus-5-5")
        self.assertEqual(legacy["requested_model"], "claude-opus-5-5")
        self.assertEqual(legacy["requested_model_source"], "deployment_default")
        self.assertEqual(legacy["model_verification"], "matched")
        old = {"requested_model": "claude-opus-5-5", "init_model": "claude-opus-5-5",
               "init_plugins": None, "model_usage": {}, "total_cost_usd": 0, "duration_ms": 1,
               "num_turns": 1, "is_error": False, "timed_out": False}
        self.assertEqual(json.loads(json.dumps(old))["init_model"], "claude-opus-5-5")


class StageUsageMonitoring(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="host-usage-")
        self.home = Path(self.tmp.name) / "dg"
        self.home.mkdir()
        self.patches = [patch.object(worker, "HOME", self.home), patch.object(worker, "AGENT_USER", ""),
                        patch.object(worker, "USAGE_SNAPSHOTS", False)]
        for p in self.patches:
            p.start()
        self.wd = worker.ensure_workdir({"id": 1, "publicId": "u", "title": "t", "body": "b"})

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def _worker(self, init_model, res=None, plugins=None):
        w = worker.Worker()
        w.topic = {"id": 1, "publicId": "u"}
        w.model_config = {
            "protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-v4.1-flash", "effort": "high"}},
            "host": {"bindingRef": "b-host"},
        }
        w.update_topic_host_scope()
        w.host_spec = w.resolve_stage_host()
        w.init_model = init_model
        w.init_plugins = plugins
        return w

    def test_frozen_host_matches_without_false_positive_and_deviation_warns(self):
        with patch.object(worker, "CLAUDE_MODEL", "claude-opus-5-5"):
            for index, (stage, init) in enumerate((("r1", "deepseek-v4.1-flash"), ("draft", " deepseek-v4.1-flash "),
                                                   ("r2", "claude-opus-5-5"), ("r3", "claude-sonnet-5-5"))):
                w = self._worker(init)
                tag = f"{stage}-tag-{index}"
                with patch.object(w, "report") as report:
                    w.record_stage_usage(self.wd, stage, tag, SINCE, None, None, {}, 0)
                host = json.loads((self.wd / "sota/usage" / tag / "host.json").read_text())
                summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
                self.assertEqual(host["requested_model"], "deepseek-v4.1-flash")
                self.assertEqual(host["requested_model_source"], "topic_frozen")
                self.assertEqual(host["requested_effort"], "high")
                self.assertEqual(host["deployment_default_model"], "claude-opus-5-5")
                self.assertEqual(host["expected_models"], ["deepseek-v4.1-flash"])
                self.assertIn("议题冻结", summary)
                if init.strip() == "deepseek-v4.1-flash":
                    self.assertEqual(host["model_verification"], "matched")
                    self.assertEqual(host["init_model"], init)
                    self.assertNotIn("与固定值不一致", summary)
                    self.assertNotIn("无法核实", summary)
                else:
                    self.assertEqual(host["model_verification"], "mismatch")
                    self.assertEqual(host["init_model"], init)
                    self.assertIn("与固定值不一致", summary)
                    self.assertIn("预期 deepseek-v4.1-flash", summary)
                    self.assertIn(f"报告 {init.strip()}", summary)

    def test_missing_or_blank_init_is_unverified_and_never_inferred_from_usage(self):
        res = {"modelUsage": {"deepseek-v4.1-flash": {"inputTokens": 10}, "claude-haiku-5-5": {"outputTokens": 2}}}
        with patch.object(worker, "CLAUDE_MODEL", "claude-sonnet-5-5"):
            for index, raw in enumerate((None, "", "   ")):
                w = self._worker(raw, res=res, plugins=["plugin@a"])
                tag = f"unverified-{index}"
                with patch.object(w, "report") as report:
                    w.record_stage_usage(self.wd, "rev2", tag, SINCE, None, None, res, 0)
                host = json.loads((self.wd / "sota/usage" / tag / "host.json").read_text())
                summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
                self.assertEqual(host["model_verification"], "unverified")
                self.assertEqual(host["init_model"], raw)
                self.assertEqual(host["init_plugins"], ["plugin@a"])
                self.assertEqual(set(host["model_usage"]), {"deepseek-v4.1-flash", "claude-haiku-5-5"})
                self.assertIn("会话未报告 init 模型，无法核实是否与预期一致", summary)
                self.assertIn("预期 deepseek-v4.1-flash", summary)
                self.assertNotIn("与固定值不一致", summary)
                self.assertNotIn("会话报告 deepseek-v4.1-flash", summary)
                self.assertNotIn("会话报告 claude-haiku-5-5", summary)

    def test_whitespace_trimmed_match_and_unpinned_summary(self):
        with patch.object(worker, "CLAUDE_MODEL", "claude-opus-5-5"):
            w = self._worker(" deepseek-v4.1-flash ")
            with patch.object(w, "report") as report:
                w.record_stage_usage(self.wd, "final", "trim-tag", SINCE, None, None, {}, 0)
            host = json.loads((self.wd / "sota/usage/trim-tag/host.json").read_text())
            summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
            self.assertEqual(host["init_model"], " deepseek-v4.1-flash ")
            self.assertEqual(host["model_verification"], "matched")
            self.assertIn("会话报告 deepseek-v4.1-flash", summary)
        with patch.object(worker, "CLAUDE_MODEL", ""):
            w = worker.Worker()
            w.topic = {"id": 1, "publicId": "u"}
            w.host_spec = w.resolve_stage_host()
            w.init_model = "claude-sonnet-5-5"
            with patch.object(w, "report") as report:
                w.record_stage_usage(self.wd, "draft", "unpinned-tag", SINCE, None, None, {}, 0)
            host = json.loads((self.wd / "sota/usage/unpinned-tag/host.json").read_text())
            summary = [c.args[1] for c in report.call_args_list if c.args[0] == "info"][0]
            self.assertEqual(host["requested_model"], None)
            self.assertEqual(host["requested_model_source"], "cli_default")
            self.assertEqual(host["model_verification"], "unpinned")
            self.assertIn("未固定，沿用 CLI 默认", summary)
            self.assertNotIn("与固定值不一致", summary)


if __name__ == "__main__":
    unittest.main()

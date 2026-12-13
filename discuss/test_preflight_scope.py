"""按阶段确定额度检查范围（方案 B）：python3 -m unittest discuss/test_preflight_scope.py（npm test 会一并运行）"""
import json
import os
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

LEVELS = {"quota_level": 0, "config_level": 0, "seat_level": 0, "overall": 0}
CLAUDE_OK = {"level": 0, "lines": ["5 小时窗口：已用 20% ✅"]}
CODEX_96 = {"level": 2, "lines": ["5 小时窗口：已用 96% ⛔，10-21 18:00 重置"]}


def verdict(providers, **details):
    return {**LEVELS, "providers": providers, "details": details}


class Scope(unittest.TestCase):
    def test_scope_per_stage_and_switch(self):
        with patch.object(worker, "PREFLIGHT_SCOPED", False):
            self.assertEqual({worker.preflight_scope(k) for k, _, _ in worker.STAGES}, {None}, "开关关闭时不传参数")
        with patch.object(worker, "PREFLIGHT_SCOPED", True):
            self.assertEqual(worker.preflight_scope("draft"), ("claude",))
            self.assertEqual(worker.preflight_scope("rev3"), ("claude",))
            self.assertEqual(worker.preflight_scope("final"), ("claude", "codex"))
            for council in ("r1", "r2", "r3", "r4"):
                self.assertIsNone(worker.preflight_scope(council), "研讨与复审调用三家，不缩小范围")

    def test_verdict_must_declare_the_requested_scope(self):
        p = worker.parse_preflight_verdict
        ok = p(json.dumps(verdict(["claude"], Claude=CLAUDE_OK, Codex=CODEX_96)), ("claude",))
        self.assertEqual(set(ok["details"]), {"Claude"}, "范围外的额度项不采用")
        self.assertEqual(ok["levels"]["overall"], 0)
        for bad, why in (({**LEVELS}, "缺少 providers"), (verdict([]), "缺少 providers"), (verdict(["claude", "claude"]), "重复"),
                         (verdict(["claude", "gemini"]), "未知"), (verdict(["claude", "codex"]), "不一致"), (verdict("claude"), "缺少 providers")):
            with self.subTest(bad=bad):
                self.assertIn(why, p(json.dumps(bad), ("claude",))["scope_error"])
        self.assertIsNone(p(json.dumps(verdict(["codex", "claude"])), ("claude", "codex")).get("scope_error"), "按集合比较")
        self.assertIsNone(p(json.dumps({**LEVELS}), None).get("scope_error"), "不传参数时不要求 providers（旧版本兼容）")


class RunPreflight(unittest.TestCase):
    def run_case(self, stage, outcomes, scoped=True):
        """outcomes：每次运行脚本的 (退出码, 判定文件内容或 None)"""
        with tempfile.TemporaryDirectory(prefix="scope-") as tmp, patch.object(worker, "HOME", Path(tmp)), \
                patch.object(worker, "PREFLIGHT_SCOPED", scoped):
            (Path(tmp) / "scripts").mkdir()
            (Path(tmp) / "scripts/quota-preflight.sh").write_text("exit 0\n")
            wd = worker.ensure_workdir({"id": 4, "publicId": "scope", "title": "t", "body": "b"})
            calls, reports = [], []
            def run_agent(cmd, timeout, cwd=None, cancelled=None, env=None, cleanup_timeout=None, deadline=None):
                code, content = outcomes[len(calls)]
                calls.append(cmd)
                if content is not None:
                    (wd / "sota" / "preflight.json").write_text(json.dumps(content))
                return subprocess.CompletedProcess(cmd, code, "结论：可以开始\n" if code == 0 else "用法错误\n", "")
            w = worker.Worker()
            with patch.object(worker, "run_agent", side_effect=run_agent), patch.object(w, "sleep_until") as sleep, \
                    patch.object(w, "report", side_effect=lambda kind, message=None, **kw: reports.append((kind, message, kw))):
                w.run_preflight(wd, stage)
            return calls, reports, sleep, w

    def test_write_stage_ignores_codex_quota(self):
        calls, reports, sleep, w = self.run_case("draft", [(0, verdict(["claude"], Claude=CLAUDE_OK))])
        self.assertEqual(calls[0][-2:], ["--providers", "claude"])
        self.assertEqual(sleep.call_count, 0, "只查 Claude 时，Codex 额度不影响写作阶段")
        self.assertEqual(set(w.preflight["providers"]), {"Claude"})

    def test_final_stage_checks_claude_and_codex(self):
        calls, *_ = self.run_case("final", [(0, verdict(["claude", "codex"], Claude=CLAUDE_OK, Codex=CLAUDE_OK))])
        self.assertEqual(calls[0][-2:], ["--providers", "claude,codex"])

    def test_council_stage_passes_no_scope(self):
        calls, *_ = self.run_case("r2", [(0, {**LEVELS})])
        self.assertNotIn("--providers", calls[0])

    def test_switch_off_keeps_old_invocation(self):
        calls, *_ = self.run_case("draft", [(0, {**LEVELS})], scoped=False)
        self.assertNotIn("--providers", calls[0])

    def test_old_script_rejecting_the_parameter_pauses_instead_of_waiting_for_quota(self):
        """旧版脚本把未知参数当作退出 2（与“不建议开始”同码）且不写判定文件：按环境问题暂停，不误判为额度不足"""
        calls, reports, sleep, _ = self.run_case("draft", [(2, None), (0, verdict(["claude"], Claude=CLAUDE_OK))])
        self.assertEqual(len(calls), 2)
        waits = [kw["progress"]["waiting"] for k, m, kw in reports if k == "wait"]
        self.assertEqual(waits[0]["kind"], "env")
        self.assertTrue(any("--providers" in (m or "") for k, m, kw in reports if k == "error"))

    def test_mismatched_scope_does_not_start(self):
        calls, reports, sleep, _ = self.run_case("draft", [(0, verdict(["claude", "codex"], Claude=CLAUDE_OK)),
                                                           (0, verdict(["claude"], Claude=CLAUDE_OK))])
        self.assertEqual(len(calls), 2, "范围不符时不放行，复查后才开始")
        self.assertTrue(any("不一致" in (m or "") for k, m, kw in reports if k == "error"))

    def test_scoped_quota_block_still_waits(self):
        """所查提供方超阈值仍按额度不足等待"""
        blocked = {**verdict(["claude"], Claude={"level": 2, "lines": ["5 小时窗口：已用 97% ⛔，10-21 18:00 重置"]}),
                   "quota_level": 2, "overall": 2}
        calls, reports, sleep, _ = self.run_case("draft", [(2, blocked), (0, verdict(["claude"], Claude=CLAUDE_OK))])
        waits = [kw["progress"]["waiting"] for k, m, kw in reports if k == "wait"]
        self.assertNotEqual(waits[0].get("kind"), "env")
        self.assertIn("Claude 额度不可用", waits[0]["reason"])


if __name__ == "__main__":
    unittest.main()

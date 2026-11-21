"""务虚表决的任务身份、条文冻结与实际送审材料。"""
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import worker


class StrategyVotingTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        self.wd = self.home / "debates" / "015-sota-test"
        self.archive = self.wd / "runs/r4-1"
        self.topic = {"id": 16, "publicId": "test", "reportType": "strategy", "queuedAt": "first",
                      "reportBodyMaxWords": 10000}
        for name, path in (("HOME", self.home), ("STATE_DIR", self.home / "state")):
            patcher = patch.object(worker, name, path)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.rows = [{"id": "E21-16", "source": "https://example.test/regulation", "locator": "第（十六）项",
                      "text": "适用的高风险人工智能应用须经本机构风险管理委员会批准。"}]

    def write(self, path, text):
        target = self.wd / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def register(self):
        worker.record_locked_clauses(self.topic, 0, "admin", self.rows)
        return worker.freeze_locked_clauses(self.topic)

    def controller(self, record):
        w = SimpleNamespace(topic=self.topic, generation=1, lease_token="lease", model_config={},
                            cancel=threading.Event(), locked_clauses=record)
        with patch.object(worker, "configured_seats", return_value={"seats": []}), \
             patch.object(worker, "compatible_council_seats", return_value=[]), \
             patch.object(worker, "safe_read", side_effect=FileNotFoundError()):
            return worker.CouncilDispatch(w, self.wd, "r4", 1)

    def stage_files(self):
        block = worker.render_locked_clause(self.rows[0])
        path = "report/work.md"
        self.write(path, "# 决策\n\n" + block + "\n")
        self.write("sota/stages/rev3.json", json.dumps({"status": "done", "report_file": path}))
        self.write("sota/r4-body.md", block + "\n")
        for name in ("brief", "evidence"):
            self.write(f"sota/r4-{name}.md", "范围与一手证据\n")
        args = ["务虚研判", "--context-file", str(self.wd / "sota/r4-body.md")]
        self.write("runs/r4-1/plan/args.json", json.dumps(args))
        return block, {"archive": str(self.archive), "args": args}

    def test_private_confirmed_revision_remains_frozen_until_next_queue(self):
        first = self.register()
        rows = [{**self.rows[0], "text": "经复核后的新版表述。"}]
        next_version = worker.record_locked_clauses(self.topic, 1, "reviewer", rows)
        self.assertEqual(worker.freeze_locked_clauses(self.topic), first)
        self.assertEqual(worker.freeze_locked_clauses({**self.topic, "queuedAt": "next"}), next_version)
        with self.assertRaisesRegex(ValueError, "版本已变化"):
            worker.record_locked_clauses(self.topic, 1, "reviewer", rows)
        worker.clear_report_snapshots(self.topic)
        self.assertEqual(worker.freeze_locked_clauses({**self.topic, "queuedAt": "next"}), next_version)
        self.assertIsNone(worker.freeze_locked_clauses({**self.topic, "reportType": None}))

    def test_lock_rejects_missing_duplicate_truncated_and_over_budget(self):
        record = self.register()
        block = worker.render_locked_clause(self.rows[0])
        for text in ("", block + "\n" + block, block.rsplit("\n", 1)[0], "```md\n" + block + "\n```"):
            with self.subTest(text=text), self.assertRaisesRegex(RuntimeError, "固定条文"):
                worker.check_locked_clauses(text, record, "送审副本")
        with self.assertRaisesRegex(ValueError, "4 KiB"):
            worker.record_locked_clauses(self.topic, 1, "reviewer", [{**self.rows[0], "text": "文" * 1500}])

    def test_native_context_requires_worker_mode_and_actual_council_context(self):
        record = self.register()
        control = self.controller(record)
        block, payload = self.stage_files()
        with self.assertRaisesRegex(RuntimeError, "未取得"):
            control.request("verify", {**payload, "voting_mode": "strategy"})
        self.write("sota/r4-body.md", block.replace("人工智能应用", "生成式应用"))
        with self.assertRaisesRegex(RuntimeError, "内容与确认版本不一致"):
            control.request("context", payload)
        self.assertIsNone(control.archive)
        self.write("sota/r4-body.md", block)
        self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})
        with self.assertRaisesRegex(RuntimeError, "模式与冻结任务不一致"):
            control.request("verify", payload)
        self.write("sota/r4-body.md", block + "\n材料派发后变化")
        with self.assertRaisesRegex(RuntimeError, "送审材料在派发后发生变化"):
            control.request("verify", {**payload, "voting_mode": "strategy"})

    def test_resume_and_final_check_exact_text_and_attach_required_source(self):
        record = self.register()
        block, _ = self.stage_files()
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.locked_clauses = self.topic, record
        w.trusted_verdicts = {}
        w.load_objections_ledger = lambda _: {"items": []}
        w.count_report_body = lambda _: 2019
        result = {"status": "done", "report_file": "report/work.md"}
        w.check_resume_revision(self.wd, result)
        materials = w.review_materials(self.wd, result)
        self.assertIn(block, materials["final"])
        self.assertIn(block, materials["sources"])
        self.assertIn("务虚表决", materials["request"])
        self.assertNotIn("或无法落地", materials["request"])
        host = worker.build_prompt(self.wd, "r4", self.topic)
        self.assertIn("问题进入表决", host)
        self.assertNotIn("或无法落地的问题才能投", host)
        self.assertEqual(worker.REVIEW_MATERIALS["sources"], ("sources.md", True))
        self.write("report/work.md", block.replace("高风险", "部分高风险"))
        with self.assertRaisesRegex(RuntimeError, "E21-16 内容与确认版本不一致"):
            w.review_materials(self.wd, result)

    def test_research_only_context_does_not_replace_locked_r1_evidence(self):
        record = self.register()
        control = self.controller(record)
        control.stage = "r1"
        block = worker.render_locked_clause(self.rows[0])
        archive = self.wd / "runs/r1-1"
        args = ["务虚研判", "--context-file", str(self.wd / "sota/r1-evidence.md")]
        self.write("runs/r1-1/plan/args.json", json.dumps(args))
        self.write("sota/r1-evidence.md", "只给了来源摘要")
        payload = {"archive": str(archive), "args": args}
        with self.assertRaisesRegex(RuntimeError, "缺少完整固定条文"):
            control.request("context", payload)
        self.write("sota/r1-evidence.md", block)
        self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})

    def test_strategy_requires_current_bound_verdict_with_native_plan(self):
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.model_config = self.topic, {}
        w.council_dispatch = SimpleNamespace(archive=self.archive, verdict={"voting_mode": None})
        _, _ = self.stage_files()
        with patch.object(worker, "compatible_council_seats", return_value=[]):
            with self.assertRaisesRegex(RuntimeError, "模式与任务不一致"):
                w.check_review(self.wd, "r4", {"archive_dir": "runs/r4-1"})


if __name__ == "__main__":
    unittest.main()

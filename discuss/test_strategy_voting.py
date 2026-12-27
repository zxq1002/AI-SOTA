"""务虚表决的任务身份、条文冻结与实际送审材料。"""
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
        args = ["务虚研判"]
        for part in ("body", "brief", "evidence"):
            args.extend(["--context-file", str(self.wd / f"sota/r4-{part}.md")])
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

    def test_r4_missing_inline_evidence_is_rejected_even_when_present_on_disk(self):
        control = self.controller(self.register())
        _, payload = self.stage_files()
        payload["args"] = payload["args"][:-2]
        self.write("runs/r4-1/plan/args.json", json.dumps(payload["args"]))
        with self.assertRaisesRegex(ValueError, "r4-evidence"):
            control.request("context", payload)
        self.assertIsNone(control.archive)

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

    def test_switch_from_r3_preserves_earlier_and_later_open_ids_before_dispatch(self):
        self.register()
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.invalid, w.quorum = self.topic, set(), {}
        w.trusted_verdicts, w.final_council = {}, None
        items = [{"id": str(i) * 64, "stage": stage, "status": "OPEN"}
                 for i, stage in enumerate(("r1", "r3", "r4"), 1)]
        w.save_objections_ledger(self.wd, {"items": items})
        guidance = {"id": 17, "stage": "r3", "strategySwitch": True}
        w.preserve_strategy_objections = w.prepare_strategy_switch(self.topic, guidance)
        self.assertEqual(worker.load_invalid_stages(self.topic), worker.stages_from("r3"))

        def stop_before_dispatch(*_):
            raise worker.Cancelled()

        w.run_preflight = stop_before_dispatch
        with self.assertRaises(worker.Cancelled):
            w.run_stage(self.wd, "r3")
        self.assertEqual(w.load_objections_ledger(self.wd)["items"], items)
        self.assertTrue(w.prepare_strategy_switch({**self.topic, "queuedAt": "later"}, {}))

    def test_reclaim_same_strategy_switch_reuses_r4_and_still_checks_clause_version(self):
        record = self.register()
        topic = {**self.topic, "title": "务虚研讨", "body": "",
                 "resumeGuidance": {"id": 17, "stage": "r4", "strategySwitch": True}}
        complete = '{"status":"done","need_next_round":true}'
        for stage, _, _ in worker.STAGES:
            if stage != "final":
                self.write(f"sota/stages/{stage}.json", complete)
        verdict = {"depth": "standard", "complete": True, "required_delivery_met": True,
                   "quorum_met": True, "passable": True, "strong_objections": [],
                   "strong_unparsed": [], "approving_origins": 2}
        current = {**verdict, "voting_mode": "strategy", "locked_clauses_sha256": record["sha256"]}

        def make_worker():
            w = worker.Worker.__new__(worker.Worker)
            w.topic, w.model_config = topic, {}
            w.proxy = SimpleNamespace(revoke_tokens_for_topic=lambda *_: None)
            w.report = lambda *_a, **_k: None
            w.progress = lambda *_a, **_k: {}
            w.bind_model_config = lambda *_: None
            w.discussion_version = lambda: {}
            return w

        first = make_worker()
        for stage in ("r1", "r2", "r3", "r4"):
            first.save_council_checkpoint(self.wd, stage, verdict)
        started = []

        def stop_at_final(_):
            started.append("final")
            raise worker.Cancelled()

        def complete_strategy_stage(wd, stage):
            started.append(stage)
            self.assertIn(stage, first.invalid)
            if stage == "r4":
                self.write("sota/stages/r4.json", '{"status":"done","strategy":true}')
                first.save_council_checkpoint(wd, stage, current)
                first.trusted_verdicts[stage] = current
                first.quorum[stage] = True
                worker.save_review_quorum(topic, first.quorum)
            first.invalid.discard(stage)
            worker.save_invalid_stages(topic, first.invalid | {"final"})

        first.run_stage = complete_strategy_stage
        first.run_final = stop_at_final
        with patch.object(worker, "ensure_workdir", return_value=self.wd):
            first.run_topic(topic, generation=1, lease_token="first")
            self.assertEqual(started, ["r4", "rev4", "final"])
            second = make_worker()
            second.run_final = stop_at_final

            def stop_at_council(_wd, stage):
                started.append(stage)
                raise worker.Cancelled()

            second.run_stage = stop_at_council
            started.clear()
            second.run_topic(topic, generation=1, lease_token="second")
            self.assertEqual(started, ["final"])
            self.assertEqual(worker.load_invalid_stages(topic), {"final"})

            # 相同重排记录不能替代条文版本核验，错误版本仍须重跑。
            third = make_worker()
            third.save_council_checkpoint(self.wd, "r4", {**current, "locked_clauses_sha256": "other"})
            third.run_stage = stop_at_council
            third.run_final = stop_at_final
            started.clear()
            third.run_topic(topic, generation=1, lease_token="third")
            self.assertEqual(started, ["r4"])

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

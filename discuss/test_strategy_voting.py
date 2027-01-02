"""务虚表决的任务身份、条文冻结与实际送审材料。"""
import hashlib
import json
import shlex
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import worker

FAKE_COUNCIL_RESULT_DIR = Path(__file__).resolve().parent / "fixtures" / "fake-council-result"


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

    def controller(self, record, stage="r4"):
        w = SimpleNamespace(topic=self.topic, generation=1, lease_token="lease", model_config={},
                            cancel=threading.Event(), locked_clauses=record)
        with patch.object(worker, "configured_seats", return_value={"seats": []}), \
             patch.object(worker, "compatible_council_seats", return_value=[]), \
             patch.object(worker, "safe_read", side_effect=FileNotFoundError()):
            return worker.CouncilDispatch(w, self.wd, stage, 1)

    def prepare_stage_context(self, stage, total, record):
        block = worker.render_locked_clause(self.rows[0])
        report_path = "report/work.md"
        self.write(report_path, "# 决策\n\n" + block + "\n")
        for name in ("draft", "rev2", "rev3"):
            self.write(f"sota/stages/{name}.json", json.dumps({"status": "done", "report_file": report_path}))
        clause = f"sota/{stage}-" + ("evidence.md" if stage == "r1" else "body.md")
        self.write(clause, block + "\n")
        paths = [clause]
        if stage == "r4":
            self.write("sota/r4-brief.md", "简报\n")
            self.write("sota/r4-evidence.md", "证据\n")
            paths = ["sota/r4-body.md", "sota/r4-brief.md", "sota/r4-evidence.md"]
        else:
            self.write("sota/r4-body.md", "正文占位\n")
            paths.append("sota/r4-body.md")
        args = ["务虚研判"]
        for rel in paths:
            args.extend(["--context-file", str(self.wd / rel)])
        base = len(shlex.join(args).encode("utf-8")) + sum((self.wd / rel).stat().st_size for rel in paths)
        remaining = total - base
        self.assertGreaterEqual(remaining, 0)
        with (self.wd / paths[-1]).open("ab") as f:
            f.write("证".encode("utf-8") * (remaining // 3))
            f.write(b"x" * (remaining % 3))
        actual = len(shlex.join(args).encode("utf-8")) + sum((self.wd / rel).stat().st_size for rel in paths)
        self.assertEqual(actual, total)
        self.write(f"runs/{stage}-1/plan/args.json", json.dumps(args, ensure_ascii=False))
        return {"archive": str(self.wd / "runs" / f"{stage}-1"), "args": args}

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

    def write_summary(self, stage="r4", subdir="actual"):
        path = self.wd / "runs" / f"{stage}-1" / "result" / subdir / "summary.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"status": "completed", "depth": "standard", "collect": False}), encoding="utf-8")
        return str(path)

    def verify_payload(self, stage, payload, **overrides):
        return {**payload, "voting_mode": "strategy", "summary": self.write_summary(stage),
                "depth": "standard", "exitCode": 0, "collect": False, **overrides}

    def verify_with_stub(self, control, payload):
        with patch.object(worker, "REVIEW_SCRIPTS_DIR", FAKE_COUNCIL_RESULT_DIR):
            return json.loads(control.request("verify", payload))

    def assert_verify_binding(self, result, record):
        self.assertEqual(result["voting_mode"], "strategy")
        self.assertEqual(result["_source"], "runs/r4-1/verdict.json")
        self.assertEqual(result["summary"], "runs/r4-1/result/actual/summary.json")
        self.assertEqual(result["locked_clauses_sha256"], record["sha256"])
        self.assertEqual(result["depth"], "standard")
        self.assertEqual(result["plugin_exit"], 0)
        self.assertIs(result["collected_only"], False)
        self.assertEqual(result["summary_status"], "completed")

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

    def test_trusted_context_stage_limits_and_boundaries(self):
        record = self.register()
        for stage in ("r1", "r2", "r3"):
            with self.subTest(stage=stage, total=32768):
                payload = self.prepare_stage_context(stage, 32768, record)
                control = self.controller(record, stage)
                self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})
            with self.subTest(stage=stage, total=32769):
                payload = self.prepare_stage_context(stage, 32769, record)
                control = self.controller(record, stage)
                with self.assertRaisesRegex(RuntimeError, "超过 32 KiB"):
                    control.request("context", payload)
                self.assertIsNone(control.archive)
                self.assertIsNone(control.voting_context)
        for total in (32769, 65535, 65536):
            with self.subTest(stage="r4", total=total):
                payload = self.prepare_stage_context("r4", total, record)
                control = self.controller(record, "r4")
                self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})
                verified = self.verify_with_stub(control, self.verify_payload("r4", payload))
                self.assert_verify_binding(verified, record)
                self.assertEqual(control.verdict, verified)
        payload = self.prepare_stage_context("r4", 65537, record)
        control = self.controller(record, "r4")
        with self.assertRaisesRegex(RuntimeError, "超过 64 KiB"):
            control.request("context", payload)
        self.assertIsNone(control.archive)
        self.assertIsNone(control.voting_context)
        # 单文件超过 64 KiB 按受限读取失败，不产生绑定
        payload = self.prepare_stage_context("r4", 2000, record)
        (self.wd / "sota/r4-body.md").write_text(
            worker.render_locked_clause(self.rows[0]) + "\n" + "汉" * 22000, encoding="utf-8")
        self.assertGreater((self.wd / "sota/r4-body.md").stat().st_size, 65536)
        control = self.controller(record, "r4")
        with self.assertRaisesRegex(OSError, "文件过大"):
            control.request("context", payload)
        self.assertIsNone(control.archive)
        self.assertIsNone(control.voting_context)

    def test_trusted_r4_large_args_archive_and_drift_rejection(self):
        record = self.register()
        payload = self.prepare_stage_context("r4", 33000, record)
        args_path = self.wd / "runs/r4-1/plan/args.json"
        args_path.write_text(json.dumps(payload["args"], ensure_ascii=False) + " " * 33000, encoding="utf-8")
        self.assertGreater(args_path.stat().st_size, 32768)
        self.assertLessEqual(args_path.stat().st_size, 65536)
        body_path = self.wd / "sota/r4-body.md"
        original_body = body_path.read_bytes()
        control = self.controller(record, "r4")
        self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})
        verified = self.verify_with_stub(control, self.verify_payload("r4", payload))
        self.assert_verify_binding(verified, record)
        # 材料漂移使用独立控制会话，避免已成功复核的会话直接因会话结束拒绝。
        control_body = self.controller(record, "r4")
        self.assertEqual(json.loads(control_body.request("context", payload)), {"voting_mode": "strategy"})
        body_path.write_bytes(original_body + b"x")
        with self.assertRaisesRegex(RuntimeError, "送审材料在派发后发生变化"):
            self.verify_with_stub(control_body, self.verify_payload("r4", payload))
        body_path.write_bytes(original_body)
        # 参数漂移同样使用独立控制会话。
        control_args = self.controller(record, "r4")
        self.assertEqual(json.loads(control_args.request("context", payload)), {"voting_mode": "strategy"})
        args_path.write_text(json.dumps(payload["args"], ensure_ascii=False) + " " * 33001, encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "送审材料在派发后发生变化"):
            self.verify_with_stub(control_args, self.verify_payload("r4", payload))

    def test_trusted_r4_long_work_binds_full_digests(self):
        record = self.register()
        block = worker.render_locked_clause(self.rows[0])
        report_path = "report/work.md"
        self.write(report_path, "# 决策\n\n" + block + "\n")
        for name in ("draft", "rev2", "rev3"):
            self.write(f"sota/stages/{name}.json", json.dumps({"status": "done", "report_file": report_path}))
        body_text = block + "\n" + ("正文段落。\n" * 2950) + "UNIQUE_CLAUSE_AFTER_32K\n尾行\n"
        evidence_text = "证" * 1650
        brief_text = "简" * 1150
        self.write("sota/r4-body.md", body_text)
        self.write("sota/r4-evidence.md", evidence_text)
        self.write("sota/r4-brief.md", brief_text)
        self.assertGreater(len(body_text.encode("utf-8")), 32768)
        args = ["务虚研判"]
        for rel in ("sota/r4-body.md", "sota/r4-evidence.md", "sota/r4-brief.md"):
            args.extend(["--context-file", str(self.wd / rel)])
        total = len(shlex.join(args).encode("utf-8")) + len(body_text.encode("utf-8")) + len(
            evidence_text.encode("utf-8")) + len(brief_text.encode("utf-8"))
        self.assertGreater(total, 32768)
        self.assertLessEqual(total, 65536)
        self.write("runs/r4-1/plan/args.json", json.dumps(args, ensure_ascii=False))
        payload = {"archive": str(self.archive), "args": args}
        control = self.controller(record, "r4")
        self.assertEqual(json.loads(control.request("context", payload)), {"voting_mode": "strategy"})
        context = control.voting_context["context"]
        self.assertEqual(context["sota/r4-body.md"], hashlib.sha256(body_text.encode("utf-8")).hexdigest())
        self.assertEqual(context["sota/r4-evidence.md"], hashlib.sha256(evidence_text.encode("utf-8")).hexdigest())
        self.assertEqual(context["sota/r4-brief.md"], hashlib.sha256(brief_text.encode("utf-8")).hexdigest())
        verified = self.verify_with_stub(control, self.verify_payload("r4", payload))
        self.assert_verify_binding(verified, record)
        self.assertEqual(control.verdict, verified)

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
                 "reportBodyMaxWords": None,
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

"""第三期执行器私有强席阻塞项追踪、可核实投入与脱敏同步测试：python3 -m unittest discuss/test_r4_tracking.py"""
import copy
import hashlib
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
os.environ.setdefault("WORKER_STATE_DIR", tempfile.mkdtemp(prefix="worker-state-r4-"))
import worker  # noqa: E402

FIXTURE = Path(__file__).parent.parent / "test" / "fixtures" / "r4-tracking-metrics.json"
AUTO_FIXTURE = Path(__file__).parent.parent / "test" / "fixtures" / "r4-auto-revision.json"
LOCK = Path(__file__).parent / "discussion-group.lock"


def load_fixture():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def canonical(value):
    return worker._canonical_json(value)


def sha_text(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


class TrackingBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="r4-track-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.state = self.root / "state"
        self.patches = [
            patch.object(worker, "HOME", self.home),
            patch.object(worker, "STATE_DIR", self.state),
            patch.object(worker, "MODEL_CONFIG_DIR", self.root / "models"),
            patch.object(worker, "AGENT_USER", ""),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)
        self.fx = load_fixture()
        self.topic = {"id": 7, "publicId": "track-topic", "title": "合成追踪", "body": "说明"}
        self.wd = worker.ensure_workdir(self.topic)
        (self.wd / "report").mkdir(exist_ok=True)
        self.report_rel = self.fx["report"]["file"]
        (self.wd / self.report_rel).write_text(self.fx["report"]["text"], encoding="utf-8")
        (self.wd / "sota" / "stages").mkdir(parents=True, exist_ok=True)
        for stage in ("r2", "r3", "r4", "rev2", "rev3", worker.RESUME_REVISION):
            (self.wd / "sota" / "stages").mkdir(parents=True, exist_ok=True)
        for prior_stage in ("draft", "rev2", "rev3"):
            self.mark_done(prior_stage, self.report_rel)

    def set_report(self, text):
        (self.wd / self.report_rel).write_text(text, encoding="utf-8")

    def mark_done(self, stage, report_file=None):
        data = {"status": "done"}
        if report_file:
            data["report_file"] = report_file
        (self.wd / "sota" / "stages" / f"{stage}.json").write_text(json.dumps(data), encoding="utf-8")

    def build_round(self, archive_name="r4-1", seat_text=None, verdict_extra=None, with_control=True,
                    run_id=None, stage="r4", context_files=None, subrun="actual",
                    absolute_context=False):
        result = {"status": "done", "archive_dir": f"runs/{archive_name}",
                  "report_file": self.report_rel}
        archive = self.wd / "runs" / archive_name
        run_root = archive / "result" / subrun
        run_root.mkdir(parents=True, exist_ok=True)
        seat_text = seat_text if seat_text is not None else self.fx["seatSource"]["skeptic"]
        verdict = copy.deepcopy(self.fx["verdict"])
        if verdict_extra:
            verdict.update(verdict_extra)
        verdict["summary"] = f"runs/{archive_name}/result/{subrun}/summary.json"
        verdict["_source"] = f"runs/{archive_name}/verdict.json"
        for phase in ("responses", "critiques", "revisions"):
            (run_root / phase).mkdir(exist_ok=True)
            for row in verdict.get("seat_verdicts", []):
                if not isinstance(row, dict):
                    continue
                persona = row.get("persona") or "seat"
                content = seat_text if row.get("index") == 1 else "## 复核\n\nVERDICT: APPROVE\n"
                (run_root / phase / f"{row.get('index', 0):02d}-{persona}.md").write_text(content, encoding="utf-8")
        (run_root / "synthesis.md").write_text("# 合成综合稿\n", encoding="utf-8")
        (run_root / "summary.json").write_text(json.dumps({"status": "completed"}), encoding="utf-8")
        responses_sha = sha_text(seat_text)
        critiques_sha = sha_text(seat_text)
        verdict["seat_origin_proofs"] = [
            {**proof, "artifactSha256": {"independent-advice": responses_sha, "cross-critique": critiques_sha}}
            for proof in verdict.get("seat_origin_proofs", [])
        ]
        (archive / "verdict.json").write_text(json.dumps(verdict, ensure_ascii=False), encoding="utf-8")
        if context_files is None:
            listed = [self.report_rel] if (self.wd / self.report_rel).is_file() else []
            for name in sorted((self.wd / "sota").glob(f"{stage}-*.md")):
                if name.is_file():
                    listed.append(f"sota/{name.name}")
            context_files = listed
        args = ["合成议题"]
        prompt_parts = ["合成议题"]
        for rel in context_files:
            context_path = self.wd / rel
            arg_path = str(context_path) if absolute_context else str(context_path.relative_to(self.home))
            args.extend(["--context-file", arg_path])
            try:
                prompt_parts.append(context_path.read_text(encoding="utf-8"))
            except Exception:
                pass
        (archive / "plan").mkdir(parents=True, exist_ok=True)
        (archive / "plan" / "args.json").write_text(json.dumps(args, ensure_ascii=False), encoding="utf-8")
        control = None
        effective_run_id = run_id or f"{stage}-{archive_name}"
        if with_control:
            control = SimpleNamespace(verdict=verdict, archive=archive, run_id=effective_run_id,
                                      calls=[], artifacts={}, stage=stage)
        for plan_row in worker._strong_seat_plan(None, verdict):
            seat_id = plan_row.get("id") or plan_row.get("seat") or "skeptic"
            worker.record_dispatch_material_snapshot(
                self.wd, self.topic, stage, effective_run_id, ("runs", archive_name),
                seat_id, "\n".join(prompt_parts))
        return result, verdict, control

    def run_tracker(self, result, verdict, control, blocking, *, supplemented=None, stage="r4",
                    revision_context=None, revision_occurred=None, model_config=None, topic=None):
        tracker = worker.StrongBlockerTracker(
            topic or self.topic, self.wd, stage, result, verdict, blocking, supplemented or [],
            model_config=model_config, control=control, revision_context=revision_context or {},
            revision_occurred=revision_occurred, report=lambda *a, **k: None, save=True,
        )
        return tracker.run()

    def load_ledger(self):
        return worker.read_strong_blocker_ledger(self.topic)


class StrongSeatPlanTests(unittest.TestCase):
    def test_protocol1_fallback_and_protocol2_policy(self):
        fx = load_fixture()
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text(encoding="utf-8"))
        seats = worker.configured_seats(fx["protocol1Config"], defaults)["seats"]
        self.assertEqual(len(seats), 5)
        plan = worker._strong_seat_plan(fx["protocol1Config"], None)
        self.assertEqual({row["seat"] for row in plan}, {"skeptic", "verifier"})
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        plan2 = worker._strong_seat_plan(p2, fx["verdict"])
        self.assertEqual([row["seat"] for row in plan2], ["skeptic"])
        self.assertFalse(any(row["seat"] == "verifier" for row in plan2),
                         "verifier 冻结为 ordinary_required 时不得混入强席账本")

    def test_markdown_section_path_and_anchor_keys(self):
        text = self.fx["report"]["text"] if hasattr(self, "fx") else load_fixture()["report"]["text"]
        self.assertEqual(worker.markdown_section_path(text, 9), "合成报告 > 证据章节")
        self.assertEqual(worker.markdown_section_path(text, 13), "合成报告 > 独立条款")
        keys = worker.blocker_anchor_keys(" 适用范围：合成产品生产部署 ", "条款 C-01", "fact_evidence")
        self.assertEqual(keys["claimDimension"], "fact_evidence")
        self.assertIsNone(worker.blocker_anchor_keys("范围", "对象", "bad_dimension"))


class TrackingRoundTests(TrackingBase):
    def test_new_verified_item_and_replay_idempotence(self):
        result, verdict, control = self.build_round()
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        self.assertEqual(len(ledger["items"]), 1)
        item = ledger["items"][0]
        self.assertRegex(item["blockerId"], r"^SB-r4-[0-9a-f]{8}$")
        self.assertEqual(item["currentStatus"], "OPEN")
        self.assertEqual(item["linkStatus"], "new")
        self.assertEqual(item["evidenceQuality"], "verified")
        self.assertFalse(item["needsVerification"])
        self.assertEqual(item["consecutiveFailures"], 0)
        self.assertEqual(item["anchor"]["sectionPath"], "合成报告 > 证据章节")
        self.assertIn("C-01", item["anchor"]["claimAnchorId"])
        self.assertEqual(len(item["history"]), 1)
        prev = item["history"][0]["entrySha256"]
        ledger2 = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        self.assertEqual(ledger2["items"][0]["history"], item["history"])
        self.assertEqual(ledger2["ledgerVersion"], ledger["ledgerVersion"])
        self.assertEqual(ledger2["processedAttempts"][0]["attemptId"], "r4-r4-1")

    def test_continuation_same_anchor_id_counts_auto_failure_once(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]])
        blocker_id = ledger["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        revised_blocking = dict(self.fx["blockingVerified"])
        revised_blocking["quote"] = "条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。"
        revised_blocking["continuation_id"] = blocker_id
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(
            result2, verdict2, control2, [revised_blocking],
            revision_context={"executionMode": "auto", "startEventId": 11, "originResumeEventId": 5, "dispatchResumeEventId": 5},
        )
        self.assertEqual(len(ledger2["items"]), 1)
        item = ledger2["items"][0]
        self.assertEqual(item["blockerId"], blocker_id)
        self.assertEqual(item["linkStatus"], "continued")
        self.assertEqual(item["consecutiveFailures"], 1)
        self.assertEqual(item["autoFailures"], 1)
        self.assertEqual(item["manualFailures"], 0)
        self.assertEqual(item["history"][0], ledger["items"][0]["history"][0])
        self.assertEqual(item["history"][-1]["linkStatus"], "continued")
        self.assertEqual(item["history"][-1]["failureIncremented"], True)
        self.assertEqual(item["history"][-1]["consecutiveFailuresAfter"], 1)
        self.assertEqual(item["history"][-1]["prevEntrySha256"], ledger["items"][0]["history"][0]["entrySha256"])
        # 未改稿重跑不计次
        ledger3 = self.run_tracker(result2, verdict2, control2, [revised_blocking])
        # same attempt/archive replay skipped; make a new archive but same manuscript
        result3, verdict3, control3 = self.build_round("r4-3")
        ledger3 = self.run_tracker(
            result3, verdict3, control3, [{**revised_blocking, "continuation_id": blocker_id}],
            revision_context={"executionMode": "auto", "startEventId": 11, "originResumeEventId": 5, "dispatchResumeEventId": 5},
        )
        self.assertEqual(ledger3["items"][0]["consecutiveFailures"], 1,
                         "未发生稿件摘要变化时不得计次")

    def test_r2_to_r3_standard_continuation_counts_standard_failure(self):
        result1, verdict1, control1 = self.build_round("r2-1", stage="r2")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]], stage="r2")
        item = ledger["items"][0]
        self.assertTrue(item["blockerId"].startswith("SB-r2-"))
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done("rev2", self.report_rel)
        revised = dict(self.fx["blockingVerified"], continuation_id=item["blockerId"],
                       quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。")
        result2, verdict2, control2 = self.build_round("r3-1", stage="r3")
        ledger2 = self.run_tracker(result2, verdict2, control2, [revised], stage="r3")
        updated = ledger2["items"][0]
        self.assertEqual(updated["blockerId"], item["blockerId"])
        self.assertEqual(updated["standardFailures"], 1)
        self.assertEqual(updated["autoFailures"], 0)
        self.assertEqual(updated["manualFailures"], 0)
        self.assertEqual(updated["consecutiveFailures"], 1)

    def test_different_problem_without_continuation_id_is_not_merged(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]])
        result2, verdict2, control2 = self.build_round("r4-2")
        different_with_suggestion = {**self.fx["blockingDifferent"], "merge_with": ledger["items"][0]["blockerId"], "dismiss": True}
        ledger2 = self.run_tracker(result2, verdict2, control2, [different_with_suggestion])
        self.assertEqual(len(ledger2["items"]), 2)
        self.assertNotEqual(ledger2["items"][0]["blockerId"], ledger2["items"][1]["blockerId"])
        self.assertEqual(ledger2["items"][1]["linkStatus"], "new")
        self.assertFalse(ledger2["items"][1]["needsVerification"])
        self.assertEqual(ledger2["items"][0]["consecutiveFailures"], 0)

    def test_conflict_disjoint_claim_with_valid_id_does_not_touch_parent(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        parent_block = dict(self.fx["blockingParentThreshold"])
        ledger = self.run_tracker(result1, verdict1, control1, [parent_block])
        parent = ledger["items"][0]
        before_history = copy.deepcopy(parent["history"])
        different = dict(self.fx["blockingSameParagraphOtherClaim"])
        different["continuation_id"] = parent["blockerId"]
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(result2, verdict2, control2, [different])
        self.assertEqual(len(ledger2["items"]), 2)
        conflict = ledger2["items"][1]
        self.assertEqual(conflict["linkStatus"], "conflict")
        self.assertTrue(conflict["needsVerification"])
        self.assertEqual(conflict["conflictReason"], "disjoint_claim_span_or_anchor")
        self.assertEqual(conflict["claimedContinuationId"], parent["blockerId"])
        self.assertEqual(conflict["consecutiveFailures"], 0)
        self.assertEqual(ledger2["items"][0]["history"], before_history)
        self.assertEqual(ledger2["items"][0]["consecutiveFailures"], 0)
        self.assertEqual(ledger2["items"][0]["reopenCount"], 0)

    def test_same_paragraph_multi_claim_and_duplicate_id_are_conservative(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        parent_block = dict(self.fx["blockingParentThreshold"])
        ledger = self.run_tracker(result1, verdict1, control1, [parent_block])
        parent_id = ledger["items"][0]["blockerId"]
        same_para = dict(self.fx["blockingSameParagraphOtherClaim"])
        same_para["continuation_id"] = parent_id
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(result2, verdict2, control2, [same_para])
        self.assertEqual(ledger2["items"][1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 同一轮重复声明同一 continuation_id => 均冲突
        result3, verdict3, control3 = self.build_round("r4-3")
        dup1 = dict(same_para, ordinal=0)
        dup2 = dict(self.fx["blockingVerified"], ordinal=1, continuation_id=parent_id)
        ledger3 = self.run_tracker(result3, verdict3, control3, [dup1, dup2])
        conflicts = [it for it in ledger3["items"] if it.get("claimedContinuationId") == parent_id
                     and it.get("conflictReason") == "duplicate_continuation_id"]
        self.assertEqual(len(conflicts), 2)

    def test_missing_anchor_and_ordinary_seat_and_worker_supplemented(self):
        result, verdict, control = self.build_round("r4-1")
        ordinary = self.fx["ordinaryBlocking"]
        brief = {"seat": "skeptic", "issue": "旧式简略阻塞项", "location": "runs/r4-1/result/actual/critiques/01-security-auditor.md:1"}
        supplemented = {"seat": "质疑席 security-auditor", "issue": "漏报补记", "location": "runs/r4-1/result/actual/critiques/01-security-auditor.md", "source": "worker"}
        ledger = self.run_tracker(result, verdict, control,
                                  [ordinary, brief, self.fx["blockingVerified"]],
                                  supplemented=[supplemented])
        self.assertEqual(len(ledger["items"]), 3)
        self.assertTrue(all(it["seat"] == "skeptic" for it in ledger["items"]),
                        "普通核验席不得进入强席阻塞项账本")
        brief_item = next(it for it in ledger["items"] if it["evidenceQuality"] == "brief_or_partial")
        self.assertEqual(brief_item["linkStatus"], "missing_anchor")
        self.assertTrue(brief_item["needsVerification"])
        self.assertEqual(brief_item["consecutiveFailures"], 0)
        supp = next(it for it in ledger["items"] if it["origin"] == "worker_supplemented")
        self.assertEqual(supp["evidenceQuality"], "worker_supplemented")
        self.assertTrue(supp["needsVerification"])
        # 同席位有同锚点未闭环项但省略 continuation_id -> 独立记录并标待核实
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(result2, verdict2, control2, [self.fx["blockingVerified"]])
        self.assertEqual(len(ledger2["items"]), 4)
        self.assertEqual(ledger2["items"][3]["linkStatus"], "missing_anchor")
        self.assertTrue(ledger2["items"][3]["needsVerification"])
        # 不同锚点新问题独立建项且不需待核实
        result3, verdict3, control3 = self.build_round("r4-3")
        ledger3 = self.run_tracker(result3, verdict3, control3, [self.fx["blockingDifferent"]])
        self.assertEqual(ledger3["items"][-1]["linkStatus"], "new")
        self.assertFalse(ledger3["items"][-1]["needsVerification"])

    def test_untrusted_workspace_approve_never_closes_or_merges(self):
        result1, verdict1, _ = self.build_round("r4-1", with_control=False)
        verdict1 = {**verdict1}
        ledger = self.run_tracker(result1, verdict1, None, [self.fx["blockingVerified"]])
        item = ledger["items"][0]
        self.assertEqual(item["verdictTrust"], "untrusted_workspace")
        self.assertEqual(item["linkStatus"], "unverified_workspace")
        self.assertTrue(item["needsVerification"])
        result2, verdict2, _ = self.build_round("r4-2", with_control=False, verdict_extra={
            "strong_objections": [], "passable": True,
            "seat_verdicts": [dict(s, final="APPROVE") if isinstance(s, dict) else s for s in verdict1["seat_verdicts"]],
        })
        # 工作区写入声称 APPROVE；即使冻结配置/计划可生成，也不得自动闭环
        ledger2 = self.run_tracker(result2, verdict2, None, [])
        kept = ledger2["items"][0]
        self.assertEqual(kept["currentStatus"], "OPEN")
        self.assertFalse(kept["everResolved"])
        self.assertTrue(kept["needsVerification"])
        self.assertEqual(kept["history"][-1]["reviewConclusion"], "unverified_workspace_approve")
        self.assertEqual(kept["consecutiveFailures"], 0)
        # 可信路径下换措辞且带有效延续 ID：纯原生无 control 时不得延续
        result3, verdict3, _ = self.build_round("r4-3", with_control=False)
        cont = dict(self.fx["blockingVerified"], continuation_id=item["blockerId"])
        ledger3 = self.run_tracker(result3, verdict3, None, [cont])
        self.assertEqual(len(ledger3["items"]), 2)
        self.assertEqual(ledger3["items"][1]["linkStatus"], "unverified_workspace")

    def test_explicit_closure_approve_machine_line_and_invalid_cross_binding(self):
        # 先建两项 B1/B2
        result1, verdict1, control1 = self.build_round("r4-1")
        b1 = dict(self.fx["blockingVerified"], ordinal=0)
        b2 = dict(self.fx["blockingDifferent"], ordinal=1)
        ledger = self.run_tracker(result1, verdict1, control1, [b1, b2])
        ids = [it["blockerId"] for it in ledger["items"]]
        seat_text = (f"## 复核意见\n\n- report/{Path(self.report_rel).name}:9 仍需修订\n\n"
                     f"BLOCKER_RESOLVED: {ids[0]}\n\nVERDICT: REVISE\n")
        self.set_report(self.fx["report"]["revisedText"])
        result2, verdict2, control2 = self.build_round("r4-2", seat_text=seat_text)
        # 模型额外 merge_with/dismiss 建议应被完全忽略；host 错把 B1 证据挂到 B2
        b2_cont = dict(self.fx["blockingDifferent"], continuation_id=ids[0])
        # 不是延续 B2，只是测试 ignored merge hints
        result2 = {**result2, "resolved_blockers": [
            {"blocker_id": ids[1], "quote": f"BLOCKER_RESOLVED: {ids[0]}", "line": 5}
        ]}
        ledger2 = self.run_tracker(result2, verdict2, control2, [])
        by_id = {it["blockerId"]: it for it in ledger2["items"]}
        self.assertEqual(by_id[ids[0]]["currentStatus"], "RESOLVED")
        self.assertTrue(by_id[ids[0]]["everResolved"])
        self.assertEqual(by_id[ids[1]]["currentStatus"], "OPEN")
        self.assertTrue(by_id[ids[1]]["needsVerification"])
        self.assertEqual(by_id[ids[1]]["closureStatus"], "invalid_closure_binding")
        # 纯 APPROVE 自动闭环
        result3, verdict3, control3 = self.build_round("r4-3", verdict_extra={
            "strong_objections": [], "passable": True,
            "seat_verdicts": [dict(s, final="APPROVE") if isinstance(s, dict) else s
                              for s in ledger2["items"][0]["history"][-1].get("_dummy", [])] if False else [
                *[s for s in load_fixture()["verdict"]["seat_verdicts"]],
            ],
        })
        # 构造正确 APPROVE 的 seat_verdicts
        approve_seats = [dict(s, final="APPROVE") for s in load_fixture()["verdict"]["seat_verdicts"]]
        result3, verdict3, control3 = self.build_round("r4-3", verdict_extra={
            "strong_objections": [], "passable": True, "seat_verdicts": approve_seats,
        })
        self.set_report(self.fx["report"]["text"] + "\n补充。\n")
        ledger3 = self.run_tracker(result3, verdict3, control3, [])
        by_id3 = {it["blockerId"]: it for it in ledger3["items"]}
        self.assertEqual(by_id3[ids[1]]["currentStatus"], "RESOLVED")

    def test_non_approve_without_line_keeps_open_as_omission(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]])
        blocker_id = ledger["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        result2, verdict2, control2 = self.build_round("r4-2", seat_text="## 复核意见\n\n仍有关注。\n\nVERDICT: REVISE\n")
        ledger2 = self.run_tracker(result2, verdict2, control2, [])
        item = ledger2["items"][0]
        self.assertEqual(item["currentStatus"], "OPEN")
        self.assertTrue(item["needsVerification"])
        self.assertEqual(item["closureStatus"], "unverified_omission")
        self.assertEqual(item["consecutiveFailures"], 0)

    def test_reopen_requires_new_evidence_reason_and_preserves_history(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]])
        blocker_id = ledger["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        result2, verdict2, control2 = self.build_round("r4-2", verdict_extra={
            "strong_objections": [], "passable": True,
            "seat_verdicts": [dict(s, final="APPROVE") for s in load_fixture()["verdict"]["seat_verdicts"]],
        })
        ledger2 = self.run_tracker(result2, verdict2, control2, [])
        item = ledger2["items"][0]
        self.assertEqual(item["currentStatus"], "RESOLVED")
        self.assertTrue(item["everResolved"])
        # 重开缺原因：冲突且不污染已闭环项
        self.set_report(self.fx["report"]["revisedText"] + "\n新证据增量。\n")
        reopen = dict(self.fx["blockingVerified"], continuation_id=blocker_id, reopen_reason="new_evidence",
                      quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。",
                      proposition="出现新的证据缺失")
        bad = dict(reopen, reopen_reason=None)
        result3, verdict3, control3 = self.build_round("r4-3", seat_text="## 复核意见\n\n- 依然存在\n\nVERDICT: REVISE\n")
        ledger_bad = self.run_tracker(result3, verdict3, control3, [bad])
        self.assertEqual(ledger_bad["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(ledger_bad["items"][0]["reopenCount"], 0)
        self.assertEqual(ledger_bad["items"][1]["linkStatus"], "conflict")
        self.assertEqual(ledger_bad["items"][1]["conflictReason"], "invalid_reopen_reason")
        # 正确重开：同 anchor id 且 manuscript 新
        result4, verdict4, control4 = self.build_round("r4-4", seat_text="## 复核意见\n\n- 依然存在\n\nVERDICT: REVISE\n")
        ledger4 = self.run_tracker(result4, verdict4, control4, [reopen])
        item4 = ledger4["items"][0]
        self.assertEqual(item4["currentStatus"], "REOPENED")
        self.assertEqual(item4["reopenCount"], 1)
        self.assertEqual(item4["lastReopenReason"], "new_evidence")
        self.assertEqual(item4["consecutiveFailures"], 0)
        self.assertEqual(len(item4["history"]), len(ledger2["items"][0]["history"]) + 1)
        self.assertEqual(item4["history"][:len(ledger2["items"][0]["history"])],
                         ledger2["items"][0]["history"])

    def test_corrupt_ledger_is_isolated_and_degrades_tracking(self):
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        path = worker.strong_blocker_ledger_path(self.topic)
        path.write_text("{corrupt", encoding="utf-8")
        ledger2, degraded = worker.load_strong_blocker_ledger(self.topic, report=lambda *a, **k: None)
        self.assertIsNotNone(degraded)
        self.assertTrue(ledger2["trackingDegraded"])
        self.assertFalse(path.read_text(encoding="utf-8").startswith("{corrupt"))
        corrupt_files = list(path.parent.glob("*.corrupt.*.json"))
        self.assertEqual(len(corrupt_files), 1)
        self.assertEqual(corrupt_files[0].read_text(encoding="utf-8"), "{corrupt")
        ledger3 = self.run_tracker(result, verdict, control, [self.fx["blockingDifferent"]])
        self.assertEqual(len(ledger3["items"]), 0, "降级后不得继续虚构版本链")

    def test_history_tamper_detected_as_corruption(self):
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        ledger["items"][0]["history"][0]["quote"] = "被篡改"
        path = worker.strong_blocker_ledger_path(self.topic)
        path.write_text(json.dumps(ledger, ensure_ascii=False), encoding="utf-8")
        with self.assertRaises(ValueError):
            worker.read_strong_blocker_ledger(self.topic)
        safe, degraded = worker.load_strong_blocker_ledger(self.topic)
        self.assertTrue(safe["trackingDegraded"])
        self.assertEqual(degraded["reason"], "ledger_corrupt")

    def test_reference_prompt_injection_and_privacy_bound(self):
        empty_prompt = worker.build_prompt(self.wd, "r4", self.topic)
        self.assertIn("claim_dimension", empty_prompt)
        self.assertIn("location", empty_prompt)
        self.assertIn("BLOCKER_RESOLVED:", empty_prompt)
        self.assertIn("reopen_reason", empty_prompt)
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        blocker_id = ledger["items"][0]["blockerId"]
        prompt = worker.build_prompt(self.wd, "r4", self.topic)
        self.assertIn(blocker_id, prompt)
        self.assertIn("BLOCKER_RESOLVED:", prompt)
        self.assertIn("continuation_id", prompt)
        self.assertLessEqual(len(worker.strong_blocker_reference_text(self.topic, max_bytes=600).encode()), 600)
        # 闭环后仍提供可重开 ID 与固定原因码说明
        self.set_report(self.fx["report"]["revisedText"])
        approve = [dict(s, final="APPROVE") for s in load_fixture()["verdict"]["seat_verdicts"]]
        result2, verdict2, control2 = self.build_round("r4-2", verdict_extra={
            "strong_objections": [], "passable": True, "seat_verdicts": approve})
        self.run_tracker(result2, verdict2, control2, [])
        closed_prompt = worker.build_prompt(self.wd, "r4", self.topic)
        self.assertIn(blocker_id, closed_prompt)
        self.assertIn("new_evidence|post_fix_regression", closed_prompt)

    def test_large_r4_body_inline_snapshot_requires_tail_and_binds_real_digest(self):
        original_text = "# 报告\n\n" + ("正文段落。\n" * 2950) + "UNIQUE_CLAUSE_AFTER_32K\n尾行\n"
        unique_original_line = original_text.splitlines().index("UNIQUE_CLAUSE_AFTER_32K") + 1
        body_text = f"【受审稿 report/work.md:1–{unique_original_line + 1}】\n" + original_text
        unique_body_line = body_text.splitlines().index("UNIQUE_CLAUSE_AFTER_32K") + 1
        self.assertEqual(body_text.splitlines()[unique_body_line - 1], "UNIQUE_CLAUSE_AFTER_32K")
        self.assertEqual(body_text.splitlines()[1], "# 报告")
        evidence_text = "证据：sota/sources/" + "a" * 64 + ".md:11\n"
        brief_text = (
            "送审覆盖声明：完整内联 report/work.md 第 1 行至尾部，仅省略不影响结论的纯附录。\n"
            "章节起始行索引：\n"
            "- report/work.md:1 → r4-body.md:2（正文起点）\n"
            f"- report/work.md:{unique_original_line} → r4-body.md:{unique_body_line}（UNIQUE_CLAUSE_AFTER_32K）\n"
            f"节选起始行：r4-body.md 第 1 行为受审稿范围标注，正文自第 2 行对应原稿第 1 行；"
            f"尾部唯一条款位于 r4-body.md:{unique_body_line}（原稿:{unique_original_line}）。\n"
        )
        self.assertGreater(len(body_text.encode("utf-8")), 32768)
        self.assertIn("UNIQUE_CLAUSE_AFTER_32K\n尾行", body_text)
        self.assertIn(f"r4-body.md:{unique_body_line}", brief_text)
        self.assertIn(f"原稿:{unique_original_line}", brief_text)
        self.assertIn("章节起始行索引", brief_text)
        self.assertIn("节选起始行", brief_text)
        for rel, text in (("sota/r4-body.md", body_text),
                          ("sota/r4-evidence.md", evidence_text),
                          ("sota/r4-brief.md", brief_text)):
            (self.wd / rel).write_text(text, encoding="utf-8")
        args = ["核对第四轮长稿"]
        for rel in ("sota/r4-body.md", "sota/r4-evidence.md", "sota/r4-brief.md"):
            args.extend(["--context-file", str(self.wd / rel)])
        archive = self.wd / "runs" / "r4-1"
        (archive / "plan").mkdir(parents=True, exist_ok=True)
        (archive / "plan" / "args.json").write_text(json.dumps(args, ensure_ascii=False), encoding="utf-8")
        full_prompt = "核对第四轮长稿\n" + body_text + "\n" + evidence_text + "\n" + brief_text
        self.assertIn(f"r4-body.md:{unique_body_line}", full_prompt)
        self.assertIn(f"原稿:{unique_original_line}", full_prompt)
        worker.record_dispatch_material_snapshot(
            self.wd, self.topic, "r4", "long-run", ("runs", "r4-1"), "skeptic", full_prompt)
        snapshot = worker.load_material_snapshot(
            self.topic, "r4", run_id="long-run", archive_root=("runs", "r4-1"), seat_id="skeptic")
        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot["materials"]["sota/r4-body.md"]["sha256"],
                         hashlib.sha256(body_text.encode("utf-8")).hexdigest())
        self.assertEqual(snapshot["materials"]["sota/r4-evidence.md"]["sha256"],
                         hashlib.sha256(evidence_text.encode("utf-8")).hexdigest())
        self.assertEqual(snapshot["materials"]["sota/r4-brief.md"]["sha256"],
                         hashlib.sha256(brief_text.encode("utf-8")).hexdigest())
        # 去掉 32 KiB 之后的唯一 clause 与尾行：该席位不得被绑定为已完整内联
        truncated_prompt = ("核对第四轮长稿\n" + body_text.split("UNIQUE_CLAUSE_AFTER_32K")[0]
                            + "\n" + evidence_text + "\n" + brief_text)
        worker.record_dispatch_material_snapshot(
            self.wd, self.topic, "r4", "long-run", ("runs", "r4-1"), "verifier", truncated_prompt)
        truncated = worker.load_material_snapshot(
            self.topic, "r4", run_id="long-run", archive_root=("runs", "r4-1"), seat_id="verifier")
        self.assertIsNotNone(truncated)
        self.assertNotIn("sota/r4-body.md", truncated["materials"])

    def test_ordinary_objections_ledger_not_touched(self):
        # 普通核验异议账本仍按原路径与职责维护
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        ledger_path = w._objections_priv_path(self.wd)
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        ledger_path.write_text(json.dumps({"version": 1, "items": []}), encoding="utf-8")
        before = ledger_path.read_bytes()
        result, verdict, control = self.build_round("r4-1")
        self.run_tracker(result, verdict, control, [self.fx["blockingVerified"], self.fx["ordinaryBlocking"]])
        self.assertEqual(ledger_path.read_bytes(), before)
        self.assertFalse((self.wd / "objections.json").exists())


class WorkerHookTests(TrackingBase):
    def make_worker(self, topic=None, model_config=None):
        w = worker.Worker.__new__(worker.Worker)
        w.topic = topic or self.topic
        w.model_config = model_config
        w.council_dispatch = None
        w.trusted_verdicts = {}
        w.quorum = {}
        w.invalid = set()
        w.report = lambda *a, **k: None
        w.generation = None
        w.lease_token = None
        w.stage = "r4"
        return w

    def test_check_review_native_records_blocking_before_supplement_and_is_fail_open(self):
        w = self.make_worker()
        verdict = copy.deepcopy(self.fx["verdict"])
        verdict.pop("_source", None)
        # 原生路径：只写工作区 verdict.json，无 control => untrusted_workspace
        (self.wd / "review-r4").mkdir(exist_ok=True)
        (self.wd / "review-r4" / "verdict.json").write_text(json.dumps(verdict), encoding="utf-8")
        result = {"status": "done", "blocking": []}
        out = w.check_review(self.wd, "r4", result)
        self.assertEqual(len(out["blocking"]), 1, "原复审门禁补记保持不变")
        ledger = self.load_ledger()
        self.assertEqual(len(ledger["items"]), 1)
        item = ledger["items"][0]
        self.assertEqual(item["origin"], "worker_supplemented")
        self.assertEqual(item["verdictTrust"], "untrusted_workspace")
        self.assertTrue(item["needsVerification"])
        # 注入追踪写盘故障：绝不改变复审门禁或结果
        with patch.object(worker, "save_strong_blocker_ledger", side_effect=OSError("disk full")):
            out2 = w.check_review(self.wd, "r4", {"status": "done", "blocking": []})
        self.assertEqual(len(out2["blocking"]), 1)

    def test_check_review_trusted_dispatch_tracks_and_presyncs_under_lease(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        w = self.make_worker(model_config=p2)
        result, verdict, control = self.build_round("r4-1")
        w.council_dispatch = control
        w.generation = 1
        w.lease_token = "lease-token"
        self.mark_done("rev3", self.report_rel)
        raw_block = dict(self.fx["blockingVerified"])
        body = {"status": "done", "archive_dir": "runs/r4-1", "blocking": [raw_block]}
        posts = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            posts.append((path, payload))
            batch = (payload or {}).get("strongBlockersSync")
            if batch:
                ack = {"accepted": True, "ledgerVersion": batch["ledgerVersion"],
                       "batchIndex": batch["batchIndex"], "batchCount": batch["batchCount"]}
                return {"active": True, "trackingVersion": 1,
                        "tracking": {"version": 1, "strongBlockersSync": ack}}
            return {"active": True, "trackingVersion": 1, "tracking": {"version": 1}}
        with patch.object(worker, "api", side_effect=fake_api):
            w.check_review(self.wd, "r4", body)
        ledger = self.load_ledger()
        self.assertEqual(len(ledger["items"]), 1)
        self.assertEqual(ledger["items"][0]["verdictTrust"], "trusted_dispatch")
        self.assertEqual(ledger["items"][0]["linkStatus"], "new")
        self.assertGreaterEqual(len(posts), 1)
        sync_post = [p for p in posts if "strongBlockersSync" in p[1]]
        self.assertTrue(sync_post)
        payload = sync_post[0][1]["strongBlockersSync"]
        self.assertEqual(payload["mode"], "delta")
        self.assertTrue(payload["items"])
        self.assertNotIn("quote", json.dumps(payload, ensure_ascii=False))
        self.assertNotIn(self.report_rel, json.dumps(payload, ensure_ascii=False))
        self.assertEqual(ledger["lastSyncedLedgerVersion"], ledger["ledgerVersion"])

    def test_terminal_sync_ack_delta_and_gap(self):
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        # 未同步：终态携带单批增量
        payload = worker.terminal_strong_blockers_sync(ledger, pre_sync_failed=False)
        self.assertEqual(payload["mode"], "delta")
        self.assertEqual(len(payload["items"]), 1)
        self.assertFalse(payload["syncIncomplete"])
        # 已同步：轻量确认
        ledger["lastSyncedLedgerVersion"] = ledger["ledgerVersion"]
        ack = worker.terminal_strong_blockers_sync(ledger, pre_sync_failed=False)
        self.assertEqual(ack["mode"], "ack")
        self.assertEqual(ack["items"], [])
        # 预同步失败：显式缺口，仍不阻塞核心回调
        gap = worker.terminal_strong_blockers_sync(ledger, pre_sync_failed=True)
        self.assertTrue(gap["syncIncomplete"])
        self.assertEqual(gap["syncIncompleteReason"], "pre_terminal_batch_failed")

    def test_worker_terminal_extra_survives_sync_errors(self):
        result, verdict, control = self.build_round("r4-1")
        self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        w = self.make_worker()
        w._r4_cycle_reported = None
        extra = w._terminal_callback_extra(include_cycle=False)
        self.assertIn("strongBlockersSync", extra)
        w2 = self.make_worker()
        with patch.object(worker, "strong_blocker_ledger_path", side_effect=OSError("boom")):
            self.assertIsNone(w2.terminal_strong_blockers_sync())


class TelemetryTests(TrackingBase):
    def test_claude_messages_and_token_kinds(self):
        rec = self.fx["telemetry"]["claudeStage"]
        stage = worker.evaluate_stage_telemetry(rec, duration_ms=1200, stage="r4", stage_attempt_tag="r4-a1")
        self.assertEqual(stage["tokens"]["value"], 550)
        self.assertEqual(stage["tokens"]["status"], "complete")
        self.assertEqual(stage["modelCalls"]["value"], 6)
        self.assertEqual(stage["modelCalls"]["status"], "complete")
        self.assertEqual(stage["execDurationMs"]["value"], 1200)

    def test_compat_exact_request_calls_and_unreported_tokens(self):
        rec = self.fx["telemetry"]["compatStage"]
        evidence = {("skeptic", "critiques"): self.fx["telemetry"]["compatEvidence"]}
        stage = worker.evaluate_stage_telemetry(rec, council_evidence=evidence, duration_ms=10)
        self.assertEqual(stage["tokens"]["value"], 600)
        self.assertEqual(stage["modelCalls"]["value"], 4, "host 1 + 兼容席位 3 次 HTTP 200")
        self.assertEqual(stage["modelCalls"]["upstreamRetries"], 1)
        # usage_reported=false：tokens 缺失（绝不作 0），modelCalls 仍按 evidence 核实
        rec2 = self.fx["telemetry"]["compatUnreported"]
        evidence2 = {("skeptic", "critiques"): self.fx["telemetry"]["compatEvidenceTwo"]}
        stage2 = worker.evaluate_stage_telemetry(rec2, council_evidence=evidence2, duration_ms=5)
        self.assertIsNone(stage2["tokens"]["value"])
        self.assertIn("compat_usage_unreported", stage2["tokens"]["reasons"])
        self.assertNotEqual(stage2["tokens"]["value"], 0)
        self.assertEqual(stage2["modelCalls"]["value"], 3)
        self.assertEqual(stage2["modelCalls"]["status"], "complete")
        # evidence 与汇总不一致 / cli_failure 缺 evidence => modelCalls=null
        bad = copy.deepcopy(rec2)
        bad["calls"][1]["upstream_successes"] = 1
        stage3 = worker.evaluate_stage_telemetry(bad, council_evidence=evidence2, duration_ms=5)
        self.assertIsNone(stage3["modelCalls"]["value"])
        self.assertIn("compat_evidence_invalid", stage3["modelCalls"]["reasons"])
        bad2 = copy.deepcopy(rec2)
        bad2["calls"][1]["cli_failure"] = True
        stage4 = worker.evaluate_stage_telemetry(bad2, council_evidence=None, duration_ms=5)
        self.assertIsNone(stage4["modelCalls"]["value"])
        self.assertIn("compat_evidence_incomplete", stage4["modelCalls"]["reasons"])

    def test_unverifiable_runners_partial_warnings_missing_and_disabled(self):
        codex = self.fx["telemetry"]["codexStage"]
        stage = worker.evaluate_stage_telemetry(codex, duration_ms=1)
        self.assertEqual(stage["tokens"]["value"], 300)
        self.assertIsNone(stage["modelCalls"]["value"])
        self.assertIn("unverifiable_runner_call_count", stage["modelCalls"]["reasons"])
        partial = self.fx["telemetry"]["partialStage"]
        stage2 = worker.evaluate_stage_telemetry(partial, duration_ms=1)
        self.assertIsNone(stage2["tokens"]["value"])
        self.assertIsNone(stage2["modelCalls"]["value"])
        warn = self.fx["telemetry"]["warningStage"]
        stage3 = worker.evaluate_stage_telemetry(warn, duration_ms=1)
        self.assertIsNone(stage3["tokens"]["value"])
        self.assertIn("collect_warnings", stage3["tokens"]["reasons"])
        missing = self.fx["telemetry"]["missingRunnerStage"]
        stage4 = worker.evaluate_stage_telemetry(missing, duration_ms=1)
        self.assertIsNone(stage4["tokens"]["value"])
        self.assertIn("missing_runners", stage4["modelCalls"]["reasons"])
        disabled = worker.evaluate_stage_telemetry(self.fx["telemetry"]["claudeStage"], duration_ms=1,
                                                   snapshots_enabled=False)
        self.assertIsNone(disabled["tokens"]["value"])
        self.assertEqual(disabled["tokens"]["status"], "missing")
        self.assertIsNone(disabled["modelCalls"]["value"])
        no_duration = worker.evaluate_stage_telemetry(self.fx["telemetry"]["claudeStage"], duration_ms=None)
        self.assertIsNone(no_duration["execDurationMs"]["value"])

    def test_accumulator_dedupes_stage_attempt_and_isolates_batches(self):
        identity = {"startEventId": 21, "originResumeEventId": 5, "dispatchResumeEventId": 5,
                    "autoNo": 1, "executionMode": "auto"}
        rec = worker.evaluate_stage_telemetry(self.fx["telemetry"]["claudeStage"], duration_ms=100,
                                              stage="r4", stage_attempt_tag="r4-a1")
        worker.record_r4_stage_telemetry(self.topic, identity, rec)
        rec_dup = {**rec, "tokens": {"value": 999999, "status": "complete", "reasons": []}}
        worker.record_r4_stage_telemetry(self.topic, identity, rec_dup)
        batch = worker.build_r4_cycle_telemetry(self.topic, identity)
        self.assertEqual(batch["tokens"], 550, "同一 stageAttemptTag 重放不得重复累计")
        self.assertEqual(batch["modelCalls"], 6)
        self.assertEqual(batch["execDurationMs"], 100)
        self.assertEqual(batch["stageCount"], 1)
        rec2 = worker.evaluate_stage_telemetry(self.fx["telemetry"]["compatStage"],
                                               council_evidence={("skeptic", "critiques"): self.fx["telemetry"]["compatEvidence"]},
                                               duration_ms=200, stage="r4", stage_attempt_tag="r4-a2")
        worker.record_r4_stage_telemetry(self.topic, identity, rec2)
        batch2 = worker.build_r4_cycle_telemetry(self.topic, identity)
        self.assertEqual(batch2["tokens"], 1150)
        self.assertEqual(batch2["modelCalls"], 10)
        self.assertEqual(batch2["execDurationMs"], 300)
        # 人工恢复批次独立隔离
        manual_identity = {**identity, "autoNo": 2, "executionMode": "manual_recovery",
                           "originResumeEventId": 6, "dispatchResumeEventId": 7, "startEventId": 22}
        rec_missing = worker.evaluate_stage_telemetry(None, duration_ms=None, stage="r4", stage_attempt_tag="r4-m1")
        worker.record_r4_stage_telemetry(self.topic, manual_identity, rec_missing)
        manual = worker.build_r4_cycle_telemetry(self.topic, manual_identity)
        self.assertIsNone(manual["tokens"])
        self.assertEqual(manual["tokensStatus"], "missing")
        auto_again = worker.build_r4_cycle_telemetry(self.topic, identity)
        self.assertEqual(auto_again["tokens"], 1150)

    def test_partial_batch_metrics_are_null_not_zero(self):
        identity = {"startEventId": 31, "originResumeEventId": 9, "dispatchResumeEventId": 9,
                    "autoNo": 2, "executionMode": "auto"}
        ok = worker.evaluate_stage_telemetry(self.fx["telemetry"]["claudeStage"], duration_ms=10,
                                             stage="r4", stage_attempt_tag="r4-ok")
        bad = worker.evaluate_stage_telemetry(self.fx["telemetry"]["warningStage"], duration_ms=10,
                                              stage="r4", stage_attempt_tag="r4-bad")
        worker.record_r4_stage_telemetry(self.topic, identity, ok)
        worker.record_r4_stage_telemetry(self.topic, identity, bad)
        agg = worker.build_r4_cycle_telemetry(self.topic, identity)
        self.assertIsNone(agg["tokens"])
        self.assertIsNone(agg["modelCalls"])
        self.assertEqual(agg["tokensStatus"], "partial")
        self.assertEqual(agg["execDurationMs"], 20)

    def test_record_stage_usage_integration_records_telemetry_and_disabled_is_null(self):
        self.topic["autoR4"] = {"version": 1, "startEventId": 41, "originResumeEventId": 10,
                                "dispatchResumeEventId": 10, "autoNo": 1, "executionMode": "auto"}
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        w.cancel = threading.Event()
        w.model_config = None
        w.council_dispatch = None
        w.preflight_out = None
        w.report = lambda *a, **k: None
        w.is_compatible_route = lambda: False
        w.seat_usage_record = lambda *a, **k: self.fx["telemetry"]["claudeStage"]
        with patch.object(worker, "USAGE_SNAPSHOTS", True):
            w.record_stage_usage(self.wd, "r4", "r4-int-a1", worker.now_iso(), None, None, {}, 0,
                                 ["r4-1"], duration_ms=456)
        telemetry = worker.load_r4_telemetry(self.topic)[0]
        batch_key = "41|10|1"
        self.assertIn(batch_key, telemetry["batches"])
        stage_rec = telemetry["batches"][batch_key]["stages"]["r4-int-a1"]
        self.assertEqual(stage_rec["tokens"]["value"], 550)
        self.assertEqual(stage_rec["execDurationMs"]["value"], 456)
        with patch.object(worker, "USAGE_SNAPSHOTS", False):
            w.record_stage_usage(self.wd, "r4", "r4-int-a2", worker.now_iso(), None, None, {}, 0,
                                 ["r4-2"], duration_ms=None)
        telemetry2 = worker.load_r4_telemetry(self.topic)[0]
        stage2 = telemetry2["batches"][batch_key]["stages"]["r4-int-a2"]
        self.assertIsNone(stage2["tokens"]["value"])
        self.assertEqual(stage2["tokens"]["status"], "missing")
        self.assertIsNone(stage2["execDurationMs"]["value"])


class SyncAndCycleTests(TrackingBase):
    def make_ledger(self, count):
        ledger = worker._new_strong_blocker_ledger(self.topic)
        ledger["ledgerVersion"] = 1
        for i in range(count):
            entry = worker._make_history_entry({
                "roundSeq": 1, "stage": "r4", "attemptId": f"run-{i}", "archiveRel": None,
                "archiveDigest": "a" * 64, "seat": "skeptic", "phase": "critiques",
                "sourceFile": None, "sourceSha256": None, "verdictTrust": "trusted_dispatch",
                "materialRole": "report", "sectionPath": "合成报告 > 证据章节",
                "startLine": 1, "endLine": 1, "quote": "q", "quoteDigest": "d" * 64,
                "targetDigest": "d" * 64, "targetObjectKey": f"k{i}",
                "claimDimension": "fact_evidence", "claimAnchorId": "",
                "spanSnapshot": {"sha256": "b" * 64, "startLine": 1, "endLine": 1,
                                 "sourceSha256": "c" * 64, "materialRole": "report",
                                 "text": "q"},
                "proposition": "p", "scope": "scope",
                "manuscript": {"digest": "f" * 64, "reportSha256": "f" * 64},
                "revisionBasis": {"mode": "auto"}, "reviewConclusion": "new",
                "closureEvidence": None, "statusAfter": "OPEN", "consecutiveFailuresAfter": 0,
                "reopenReason": None, "linkStatus": "new", "conflictReason": None,
                "evidenceQuality": "verified", "failureIncremented": False, "failureMode": None,
                "needsVerificationAfter": False, "recordedAt": "2026-12-29T00:00:00.000Z",
            }, None)
            item = {
                "blockerId": f"SB-r4-{i:08x}", "ledgerSeq": 1 + i,
                "firstRound": {"stage": "r4", "roundSeq": 1, "attemptId": f"run-{i}",
                               "archiveRel": None, "archiveDigest": "a" * 64,
                               "recordedAt": "2026-12-29T00:00:00.000Z"},
                "seat": "skeptic", "seatIndex": 1,
                "anchor": {"seat": "skeptic", "seatIndex": 1, "materialRole": "report",
                           "sectionPath": "合成报告 > 证据章节", "targetObjectKey": f"k{i}",
                           "claimDimension": "fact_evidence", "scopeKey": "scope",
                           "claimAnchorId": "", "spanSnapshot": {
                               "sha256": "b" * 64, "startLine": 1, "endLine": 1,
                               "sourceSha256": "c" * 64, "materialRole": "report", "text": "q"},
                           "firstSourceFile": None, "firstSourceSha256": "c" * 64,
                           "firstQuoteDigest": "d" * 64},
                "currentStatus": "OPEN", "linkStatus": "new", "evidenceQuality": "verified",
                "verdictTrust": "trusted_dispatch", "needsVerification": False,
                "consecutiveFailures": 0, "autoFailures": 0, "manualFailures": 0,
                "standardFailures": 0, "everResolved": False, "reopenCount": 0,
                "lastReopenReason": None, "origin": "host", "history": [entry],
            }
            ledger["items"].append(item)
        return ledger

    def test_large_ledger_batches_bounded_and_validated(self):
        ledger = self.make_ledger(60)
        plan = worker.plan_strong_blockers_sync(ledger, mode="full")
        self.assertFalse(plan["incomplete"])
        self.assertEqual(len(plan["batches"]), 3)
        self.assertTrue(all(len(batch["items"]) <= 24 for batch in plan["batches"]))
        for batch in plan["batches"]:
            worker.validate_strong_blockers_sync(batch)
        # >10 批上限在 250 项时严格留痕
        more = self.make_ledger(250)
        plan2 = worker.plan_strong_blockers_sync(more, mode="full")
        self.assertEqual(len(plan2["batches"]), 10)
        self.assertEqual(plan2["reason"], "exceeded_batch_cap")
        self.assertTrue(plan2["incomplete"])
        self.assertTrue(plan2["batches"][-1]["syncIncomplete"])

    def test_sync_whitelist_rejects_private_or_unknown_fields(self):
        good = {
            "blockerId": "SB-r4-12345678", "ledgerSeq": 1, "firstStage": "r4",
            "firstRoundSeq": 1, "firstAttemptId": "run-1",
            "firstRecordedAt": "2026-12-29T00:00:00.000Z", "seat": "skeptic",
            "status": "OPEN", "linkStatus": "new", "evidenceQuality": "verified",
            "needsVerification": False, "consecutiveFailures": 0, "autoFailures": 0,
            "manualFailures": 0, "standardFailures": 0, "everResolved": False,
            "reopenCount": 0, "lastReopenReason": None, "lastStage": "r4",
            "lastRoundSeq": 1, "lastAttemptId": "run-1", "lastArchiveDigest": "a" * 64,
            "anchorDigest": "b" * 64,
        }
        worker.validate_strong_blocker_sync_item(good)
        for extra in ({"quote": "原文"}, {"sourceFile": "sota/r4-body.md"}, {"proposition": "x"},
                      {"unexpected": 1}):
            with self.assertRaises(ValueError):
                worker.validate_strong_blocker_sync_item({**good, **extra})
        payload = {
            "version": 1, "ledgerVersion": 1, "totalItems": 1, "batchIndex": 0,
            "batchCount": 1, "mode": "delta", "syncIncomplete": False,
            "syncIncompleteReason": None, "items": [good],
        }
        worker.validate_strong_blockers_sync(payload)
        with self.assertRaises(ValueError):
            worker.validate_strong_blockers_sync({**payload, "extra": 1})

    def test_r4_cycle_result_contract(self):
        identity = {"startEventId": 1, "originResumeEventId": 2, "dispatchResumeEventId": 2,
                    "autoNo": 1, "executionMode": "auto"}
        telemetry = {
            "version": 1, "startEventId": 1, "originResumeEventId": 2,
            "dispatchResumeEventId": 2, "autoNo": 1, "executionMode": "auto",
            "tokens": 550, "tokensStatus": "complete", "tokensReasons": [],
            "modelCalls": 6, "modelCallsStatus": "complete", "modelCallsReasons": [],
            "upstreamRetries": 0, "execDurationMs": 1200,
            "execDurationMsStatus": "complete", "execDurationMsReasons": [],
            "stageCount": 1, "stageAttemptTags": ["r4-a1"], "telemetryDigest": "f" * 64,
        }
        passed = worker.build_r4_cycle_result(identity, "passed", "passed", "run-1", "a" * 64, telemetry)
        self.assertEqual(passed["r4Outcome"], "passed")
        self.assertEqual(passed["telemetry"]["tokens"], 550)
        blocked = worker.build_r4_cycle_result(identity, "blocked", "strong_reject_or_block", "run-2", "b" * 64, telemetry)
        self.assertEqual(blocked["r4SubReason"], "strong_reject_or_block")
        tech = worker.build_r4_cycle_result(identity, "technical_failed", "isolation_or_timeout", None, None, telemetry)
        self.assertIsNone(tech["attemptId"])
        self.assertIsNone(tech["archiveDigest"])
        for outcome, reason, attempt, digest in [
            ("passed", "strong_revise", "run-1", "a" * 64),
            ("blocked", "passed", "run-1", "a" * 64),
            ("passed", "passed", None, "a" * 64),
            ("passed", "passed", "run-1", None),
            ("technical_failed", "isolation_or_timeout", "run-1", None),
        ]:
            with self.assertRaises(ValueError):
                worker.build_r4_cycle_result(identity, outcome, reason, attempt, digest, telemetry)

    def test_worker_presync_middle_batch_failure_does_not_block_and_marks_gap(self):
        # 构造 30 项（两批）账本并模拟第二批 500 -> 重试 1 次后失败
        ledger = self.make_ledger(30)
        worker.save_strong_blocker_ledger(self.topic, ledger)
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        w.generation = 3
        w.lease_token = "lease"
        w.stage = "r4"
        w._blocker_presync_failed = False
        w._r4_cycle_reported = None
        w._r4_blocked_payload = None
        posts = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            posts.append(payload)
            batch = payload.get("strongBlockersSync") or {}
            if batch.get("batchIndex") == 1:
                raise worker.ApiError("HTTP 500", status=500)
            ack = {"accepted": True, "ledgerVersion": batch["ledgerVersion"],
                   "batchIndex": batch["batchIndex"], "batchCount": batch["batchCount"]}
            return {"active": True, "trackingVersion": 1,
                    "tracking": {"version": 1, "strongBlockersSync": ack}}
        with patch.object(worker, "api", side_effect=fake_api), patch.object(worker.time, "sleep", lambda x: None):
            w._presync_strong_blockers(ledger)
        self.assertTrue(w._blocker_presync_failed)
        saved = worker.read_strong_blocker_ledger(self.topic)
        self.assertTrue(saved["blockerSyncIncomplete"])
        self.assertEqual(saved["blockerSyncIncompleteReason"], "pre_terminal_batch_failed")
        # 第二批重试 1 次：总请求 = 1 (batch0) + 2 (batch1) = 3
        self.assertEqual(len(posts), 3)
        terminal = worker.terminal_strong_blockers_sync(saved, pre_sync_failed=w._blocker_presync_failed)
        self.assertTrue(terminal["syncIncomplete"])
        self.assertEqual(terminal["syncIncompleteReason"], "pre_terminal_batch_failed")
        self.assertLessEqual(len(terminal["items"]), 24)

    def test_worker_presync_4xx_stops_immediately(self):
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        ledger["ledgerVersion"] += 1  # force pending delta
        worker.save_strong_blocker_ledger(self.topic, ledger)
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.generation, w.lease_token, w.stage = self.topic, 1, "lease", "r4"
        w._blocker_presync_failed = False
        calls = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            calls.append(payload)
            raise worker.ApiError("HTTP 409", status=409)
        with patch.object(worker, "api", side_effect=fake_api):
            w._presync_strong_blockers(ledger)
        self.assertEqual(len(calls), 1)
        self.assertTrue(worker.read_strong_blocker_ledger(self.topic)["blockerSyncIncomplete"])

    def test_r4_cycle_identity_manual_recovery_and_callback_extra(self):
        topic = {"id": 7, "publicId": "p", "autoR4": {
            "startEventId": 100, "originResumeEventId": 50, "dispatchResumeEventId": 60,
            "autoNo": 1, "executionMode": "manual_recovery"}}
        ident = worker.r4_cycle_identity(topic)
        self.assertEqual(ident["executionMode"], "manual_recovery")
        self.assertEqual(ident["originResumeEventId"], 50)
        self.assertEqual(ident["dispatchResumeEventId"], 60)
        topic2 = {"id": 7, "publicId": "p", "autoR4": {"startEventId": 101},
                  "resumeGuidance": {"id": 70, "mode": "manual", "source": "auto-continuation",
                                     "autoResumeId": 55, "autoNo": 1}}
        ident2 = worker.r4_cycle_identity(topic2)
        self.assertEqual((ident2["originResumeEventId"], ident2["dispatchResumeEventId"],
                          ident2["executionMode"]), (55, 70, "manual_recovery"))


class AdvancedTrackingTests(TrackingBase):
    def approve_extra(self):
        return {
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") for s in load_fixture()["verdict"]["seat_verdicts"]],
        }

    def test_material_verification_rejects_unrelated_and_old_version_paths(self):
        result, verdict, control = self.build_round("r4-1")
        other_rel = "report/other.md"
        (self.wd / other_rel).write_text(self.fx["report"]["text"], encoding="utf-8")
        block = dict(self.fx["blockingVerified"], location=f"{other_rel}:9", source_file=other_rel)
        ledger = self.run_tracker(result, verdict, control, [block])
        item = ledger["items"][0]
        self.assertEqual(item["evidenceQuality"], "brief_or_partial")
        self.assertEqual(item["linkStatus"], "missing_anchor")
        self.assertTrue(item["needsVerification"])
        archive_rel = "runs/r4-1/result/actual/critiques/01-security-auditor.md"
        self.assertEqual(item["anchor"]["firstSourceFile"], archive_rel)
        self.assertEqual(item["history"][0]["sourceFile"], archive_rel)
        self.assertEqual(item["history"][0]["sourceSha256"],
                         sha_text((self.wd / archive_rel).read_text(encoding="utf-8")))
        self.assertEqual(item["history"][0]["spanSnapshot"], None)
        # 旧版本：调度器确认的 rev3 工作稿是 report/old.md，宿主引用新文件必须拒绝核验
        self.mark_done("rev3", "report/old.md")
        (self.wd / "report/old.md").write_text(self.fx["report"]["text"], encoding="utf-8")
        result2, verdict2, control2 = self.build_round("r4-2")
        old_block = dict(self.fx["blockingVerified"], location=f"{self.report_rel}:9")
        ledger2 = self.run_tracker(result2, verdict2, control2, [old_block])
        old_item = ledger2["items"][-1]
        self.assertEqual(old_item["evidenceQuality"], "brief_or_partial")
        self.assertEqual(old_item["history"][0]["sourceFile"], "runs/r4-2/result/actual/critiques/01-security-auditor.md")
        # 宿主伪造 result.report_file 指向其他文件时仍只采用调度器确认版本
        self.mark_done("rev3", self.report_rel)
        result3, verdict3, control3 = self.build_round("r4-3")
        result3["report_file"] = other_rel
        ledger3 = self.run_tracker(result3, verdict3, control3, [self.fx["blockingVerified"]])
        verified = ledger3["items"][-1]
        self.assertEqual(verified["evidenceQuality"], "verified")
        self.assertEqual(verified["history"][0]["sourceFile"], self.report_rel)

    def test_claim_anchor_requires_stable_unique_identifier(self):
        quote = "条款 C-01 要求提供可复现来源。"
        span = {"text": quote}
        parent = {"claimAnchorId": "C-01", "quote": quote, "spanSnapshot": span,
                  "materialSnapshot": {"text": quote + "\n重复 C-01。"}}
        obs = {"claimAnchorId": "C-01", "quote": quote, "spanSnapshot": span,
               "materialSnapshot": {"text": quote + "\n重复 C-01。"}}
        self.assertFalse(worker.claim_anchor_matches(parent, obs))
        parent_ok = {**parent, "materialSnapshot": {"text": quote}}
        obs_ok = {**obs, "materialSnapshot": {"text": quote}}
        self.assertTrue(worker.claim_anchor_matches(parent_ok, obs_ok))
        broad = {"claimAnchorId": "合成产品", "quote": "合成产品默认阈值 80%。",
                 "spanSnapshot": {"text": "合成产品默认阈值 80%。"},
                 "materialSnapshot": {"text": "合成产品默认阈值 80%。"}}
        obs_broad = {"claimAnchorId": "合成产品", "quote": "合成产品默认阈值 80%。",
                     "spanSnapshot": {"text": "合成产品默认阈值 80%。"},
                     "materialSnapshot": {"text": "合成产品默认阈值 80%。"}}
        self.assertFalse(worker.claim_anchor_matches(broad, obs_broad))
        # 同一编号句内并列阈值：不同从句引文不得仅凭编号或整句重叠合并
        parallel = "条款 C-03 默认阈值为 80%，最大允许阈值为 95%。"
        base = {"claimAnchorId": "C-03", "spanSnapshot": {"text": parallel},
                "materialSnapshot": {"text": parallel}}
        parent_parallel = {**base, "quote": "条款 C-03 默认阈值为 80%"}
        obs_parallel = {**base, "quote": "最大允许阈值为 95%"}
        self.assertFalse(worker.claim_anchor_matches(parent_parallel, obs_parallel))

    def test_distinct_paragraph_claim_with_valid_id_is_not_merged_or_reopened(self):
        text = ("# 合成报告\n## 阈值规范\n产品默认阈值设为 80%。\n## 隔离段\n中间说明。\n"
                "## 第二段\n产品默认阈值设为 95%。\n")
        self.set_report(text)
        block = lambda line, quote, **extra: {
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": line, "endLine": line, "quote": quote,
            "proposition": "默认阈值设置不合理", "scope": "适用范围：合成产品生产部署",
            "target_object": "默认阈值", "claim_dimension": "threshold_spec", **extra,
        }
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [block(3, "产品默认阈值设为 80%。")])
        parent = ledger["items"][0]
        before = copy.deepcopy(parent["history"])
        different = block(7, "产品默认阈值设为 95%。", continuation_id=parent["blockerId"])
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(result2, verdict2, control2, [different])
        self.assertEqual(len(ledger2["items"]), 2)
        self.assertEqual(ledger2["items"][1]["linkStatus"], "conflict")
        self.assertEqual(ledger2["items"][1]["conflictReason"], "disjoint_claim_span_or_anchor")
        self.assertEqual(ledger2["items"][0]["history"], before)
        # 重开分支同样拒绝不同段落论断
        approve = self.approve_extra()
        result3, verdict3, control3 = self.build_round("r4-3", verdict_extra=approve,
                                                       seat_text="## 复核\n\nVERDICT: APPROVE\n")
        ledger3 = self.run_tracker(result3, verdict3, control3, [])
        self.assertEqual(ledger3["items"][0]["currentStatus"], "RESOLVED")
        self.set_report(text + "## 新证据\n新增证据。\n")
        reopen = block(7, "产品默认阈值设为 95%。", continuation_id=parent["blockerId"],
                       reopen_reason="new_evidence")
        result4, verdict4, control4 = self.build_round("r4-4")
        ledger4 = self.run_tracker(result4, verdict4, control4, [reopen])
        self.assertEqual(ledger4["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(ledger4["items"][0]["reopenCount"], 0)
        self.assertEqual(ledger4["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(ledger4["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")

    def test_moved_and_comma_revision_span_lineage_positive(self):
        parent_text = "# 合成报告\n## 阈值规范\n产品默认阈值设为 80%。\n## 其他\n填充。\n"
        moved_text = ("# 合成报告\n## 前言\n新增说明。\n## 阈值规范\n"
                      "产品默认阈值设为 80%。\n## 其他\n填充。\n")
        self.set_report(parent_text)
        block = lambda line, quote, **extra: {
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": line, "endLine": line, "quote": quote,
            "proposition": "默认阈值设置不合理", "scope": "适用范围：合成产品生产部署",
            "target_object": "默认阈值", "claim_dimension": "threshold_spec", **extra,
        }
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [block(3, "产品默认阈值设为 80%。")])
        parent_id = ledger["items"][0]["blockerId"]
        self.set_report(moved_text)
        result2, verdict2, control2 = self.build_round("r4-2")
        ledger2 = self.run_tracker(result2, verdict2, control2,
                                   [block(5, "产品默认阈值设为 80%。", continuation_id=parent_id)])
        self.assertEqual(ledger2["items"][0]["linkStatus"], "continued")
        self.assertEqual(ledger2["items"][0]["history"][-1]["startLine"], 5)
        # 单句含逗号局部修订：真实行级 diff 映射允许延续，不再被逗号分句误拒
        comma_parent = "# 合成报告\n## 阈值规范\n产品默认阈值设为 80%。\n"
        comma_revised = "# 合成报告\n## 阈值规范\n产品默认阈值设为 80%，适用于生产部署。\n"
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        self.set_report(comma_parent)
        r1, v1, c1 = self.build_round("r4-c1")
        l1 = self.run_tracker(r1, v1, c1, [block(3, "产品默认阈值设为 80%。")])
        cid = l1["items"][0]["blockerId"]
        self.set_report(comma_revised)
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        r2, v2, c2 = self.build_round("r4-c2")
        l2 = self.run_tracker(
            r2, v2, c2,
            [block(3, "产品默认阈值设为 80%，适用于生产部署。", continuation_id=cid)],
            revision_context={"executionMode": "auto", "startEventId": 11,
                              "originResumeEventId": 5, "dispatchResumeEventId": 5})
        self.assertEqual(l2["items"][0]["linkStatus"], "continued")
        self.assertEqual(l2["items"][0]["autoFailures"], 1)
        self.assertEqual(l2["items"][0]["consecutiveFailures"], 1)

    def test_same_paragraph_multi_claim_reopen_is_conflict(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingParentThreshold"]])
        parent_id = ledger["items"][0]["blockerId"]
        result2, verdict2, control2 = self.build_round("r4-2", verdict_extra=self.approve_extra(),
                                                       seat_text="## 复核\n\nVERDICT: APPROVE\n")
        ledger2 = self.run_tracker(result2, verdict2, control2, [])
        self.assertEqual(ledger2["items"][0]["currentStatus"], "RESOLVED")
        self.set_report(self.fx["report"]["revisedText"])
        other = dict(self.fx["blockingSameParagraphOtherClaim"], continuation_id=parent_id,
                     reopen_reason="new_evidence", quote="最大允许阈值仍是 95%。")
        result3, verdict3, control3 = self.build_round("r4-3")
        ledger3 = self.run_tracker(result3, verdict3, control3, [other])
        self.assertEqual(ledger3["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(ledger3["items"][0]["reopenCount"], 0)
        self.assertEqual(ledger3["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(ledger3["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")

    def test_approve_continuation_contradiction_and_invalid_review_reopen(self):
        result1, verdict1, control1 = self.build_round("r4-1")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]])
        parent_id = ledger["items"][0]["blockerId"]
        cont = dict(self.fx["blockingVerified"], continuation_id=parent_id)
        result2, verdict2, control2 = self.build_round("r4-2", verdict_extra=self.approve_extra(),
                                                       seat_text="## 复核\n\nVERDICT: APPROVE\n")
        ledger2 = self.run_tracker(result2, verdict2, control2, [cont])
        parent = next(it for it in ledger2["items"] if it["blockerId"] == parent_id)
        self.assertEqual(parent["currentStatus"], "RESOLVED")
        self.assertEqual(parent["consecutiveFailures"], 0)
        conflict = next(it for it in ledger2["items"] if it["blockerId"] != parent_id)
        self.assertEqual(conflict["linkStatus"], "conflict")
        self.assertEqual(conflict["conflictReason"], "contradicts_trusted_approve")
        self.assertTrue(conflict["needsVerification"])
        # 无效正式复审（collected_only）不得重开 RESOLVED 项
        self.set_report(self.fx["report"]["revisedText"])
        reopen = dict(self.fx["blockingVerified"], continuation_id=parent_id, reopen_reason="new_evidence",
                      quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。")
        invalid_verdict = {**self.approve_extra(), "collected_only": True, "strong_objections": [], "passable": False}
        result3, verdict3, control3 = self.build_round("r4-3", verdict_extra=invalid_verdict)
        ledger3 = self.run_tracker(result3, verdict3, control3, [reopen])
        parent3 = next(it for it in ledger3["items"] if it["blockerId"] == parent_id)
        self.assertEqual(parent3["currentStatus"], "RESOLVED")
        self.assertEqual(parent3["reopenCount"], 0)
        self.assertEqual(ledger3["items"][-1]["conflictReason"], "invalid_formal_review")

    def test_revision_detection_uses_content_and_execution_binding(self):
        old_rel, new_rel = "report/v1.md", "report/v2.md"
        (self.wd / old_rel).write_text(self.fx["report"]["text"], encoding="utf-8")
        (self.wd / new_rel).write_text(self.fx["report"]["text"], encoding="utf-8")
        self.report_rel = old_rel
        result1, verdict1, control1 = self.build_round("r2-1", stage="r2")
        ledger = self.run_tracker(result1, verdict1, control1, [self.fx["blockingVerified"]], stage="r2")
        parent_id = ledger["items"][0]["blockerId"]
        # 同内容换路径不得计为修订
        self.report_rel = new_rel
        self.mark_done("rev2", new_rel)
        result2, verdict2, control2 = self.build_round("r3-1", stage="r3")
        cont = dict(self.fx["blockingVerified"], continuation_id=parent_id)
        ledger2 = self.run_tracker(result2, verdict2, control2, [cont], stage="r3")
        self.assertEqual(ledger2["items"][0]["linkStatus"], "continued")
        self.assertEqual(ledger2["items"][0]["consecutiveFailures"], 0)
        # 旧 resume-r4 标记重跑但本次执行未记录该阶段时不得计次
        self.set_report(self.fx["report"]["text"])
        self.mark_done("rev3", new_rel)
        r4a, v4a, c4a = self.build_round("r4-a")
        l4a = self.run_tracker(r4a, v4a, c4a, [self.fx["blockingVerified"]])
        rid = next(it["blockerId"] for it in l4a["items"] if it.get("blockerId", "").startswith("SB-r4-"))
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done(worker.RESUME_REVISION, new_rel)
        r4b, v4b, c4b = self.build_round("r4-b")
        revised = dict(self.fx["blockingVerified"], continuation_id=rid,
                       quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。")
        l4b = self.run_tracker(
            r4b, v4b, c4b, [revised],
            revision_context={"executionMode": "auto", "startEventId": 11, "originResumeEventId": 5,
                              "dispatchResumeEventId": 5, "stageExecutions": {}, "completedStages": []})
        self.assertEqual(l4b["items"][-1]["linkStatus"], "continued")
        self.assertEqual(l4b["items"][-1]["consecutiveFailures"], 0, "未绑定本轮实际修订阶段时不得计次")
        # r3 -> r4 仅新增材料字段但报告内容不变时不计次
        self.set_report(self.fx["report"]["text"])
        self.report_rel = new_rel
        r3, v3, c3 = self.build_round("r3-m", stage="r3")
        l3 = self.run_tracker(r3, v3, c3, [self.fx["blockingDifferent"]], stage="r3")
        did = l3["items"][-1]["blockerId"]
        for name in worker.R4_MATERIALS:
            (self.wd / "sota" / name).write_text("materials", encoding="utf-8")
        self.mark_done("rev3", new_rel)
        r4, v4, c4 = self.build_round("r4-m")
        cont_diff = dict(self.fx["blockingDifferent"], continuation_id=did)
        l4 = self.run_tracker(r4, v4, c4, [cont_diff])
        target = next(it for it in l4["items"] if it["blockerId"] == did)
        self.assertEqual(target["linkStatus"], "continued")
        self.assertEqual(target["consecutiveFailures"], 0)

    def test_reopen_observation_counts_and_cumulative_failures(self):
        r1, v1, c1 = self.build_round("r4-1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        # 首次自动修订失败
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        revised_quote = "条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。"
        r2, v2, c2 = self.build_round("r4-2")
        l2 = self.run_tracker(r2, v2, c2,
                              [dict(self.fx["blockingVerified"], continuation_id=bid, quote=revised_quote)],
                              revision_context={"executionMode": "auto", "startEventId": 11,
                                                "originResumeEventId": 5, "dispatchResumeEventId": 5})
        self.assertEqual(l2["items"][0]["autoFailures"], 1)
        # 闭环
        r3, v3, c3 = self.build_round("r4-3", verdict_extra=self.approve_extra(),
                                      seat_text="## 复核\n\nVERDICT: APPROVE\n")
        l3 = self.run_tracker(r3, v3, c3, [])
        self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED")
        # 带新证据重开
        self.set_report(self.fx["report"]["revisedText"] + "\n新证据。\n")
        r4, v4, c4 = self.build_round("r4-4")
        l4 = self.run_tracker(r4, v4, c4, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                quote=revised_quote, reopen_reason="new_evidence")])
        self.assertEqual(l4["items"][0]["currentStatus"], "REOPENED")
        self.assertEqual(l4["items"][0]["reopenCount"], 1)
        self.assertEqual(l4["items"][0]["consecutiveFailures"], 0)
        self.assertEqual(l4["items"][0]["autoFailures"], 1, "重开不得清掉历史累计")
        # 重开后的遗漏观测不得重复增加 reopenCount 或重置累计
        r5, v5, c5 = self.build_round("r4-5")
        l5 = self.run_tracker(r5, v5, c5, [])
        self.assertEqual(l5["items"][0]["reopenCount"], 1)
        self.assertEqual(l5["items"][0]["consecutiveFailures"], 0)
        self.assertEqual(l5["items"][0]["autoFailures"], 1)
        self.assertEqual(l5["items"][0]["history"][-1]["reviewConclusion"], "unverified_omission")
        self.assertFalse(l5["items"][0]["history"][-1]["reopenEvent"])
        # 重开后再一次真实自动修订未解决：累计与连续计数均正确
        self.set_report(self.fx["report"]["revisedText"] + "\n新证据。\n再修订。\n")
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        r6, v6, c6 = self.build_round("r4-6")
        l6 = self.run_tracker(r6, v6, c6,
                              [dict(self.fx["blockingVerified"], continuation_id=bid, quote=revised_quote)],
                              revision_context={"executionMode": "auto", "startEventId": 21,
                                                "originResumeEventId": 15, "dispatchResumeEventId": 15})
        self.assertEqual(l6["items"][0]["autoFailures"], 2)
        self.assertEqual(l6["items"][0]["consecutiveFailures"], 1)
        self.assertEqual(l6["items"][0]["reopenCount"], 1)
        # 再次 APPROVE 闭环仍不增加 reopenCount
        r7, v7, c7 = self.build_round("r4-7", verdict_extra=self.approve_extra(),
                                      seat_text="## 复核\n\nVERDICT: APPROVE\n")
        l7 = self.run_tracker(r7, v7, c7, [])
        self.assertEqual(l7["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(l7["items"][0]["reopenCount"], 1)
        self.assertEqual(l7["items"][0]["autoFailures"], 2)

    def test_physical_line_numbers_and_host_closure_binding(self):
        r1, v1, c1 = self.build_round("r4-1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        real_line = f"BLOCKER_RESOLVED: {bid}"
        seat_text = ("## 复核\n\n```\n" + real_line + "\n```\n\n> " + real_line + "\n\n    "
                     + real_line + "\n\n正文\n\n" + real_line + "\n\nVERDICT: REVISE\n")
        physical = [i + 1 for i, line in enumerate(seat_text.splitlines()) if line == real_line][-1]
        found, duplicates, _invalid = worker.parse_blocker_resolution_lines(seat_text)
        self.assertFalse(duplicates)
        self.assertEqual(found[bid]["lineNo"], physical)
        self.assertEqual(len(found), 1)
        _f2, _d2, invalid2 = worker.parse_blocker_resolution_lines("BLOCKER_RESOLVED: bad\n")
        self.assertTrue(invalid2)
        self.assertEqual(worker.parse_blocker_resolution_lines("```\n" + real_line + "\nVERDICT: REVISE\n"), ({}, set(), {}))
        # 宿主仅给出 blocker_id 缺引文/行号 -> 拒绝闭环
        self.set_report(self.fx["report"]["revisedText"])
        r2, v2, c2 = self.build_round("r4-2", seat_text=seat_text)
        r2["resolved_blockers"] = [{"blocker_id": bid}]
        l2 = self.run_tracker(r2, v2, c2, [])
        self.assertEqual(l2["items"][0]["currentStatus"], "OPEN")
        self.assertEqual(l2["items"][0]["closureStatus"], "invalid_closure_binding")
        # 真实物理行号 + 逐字引文可闭环
        self.set_report(self.fx["report"]["revisedText"] + "\n补充。\n")
        r3, v3, c3 = self.build_round("r4-3", seat_text=seat_text)
        r3["resolved_blockers"] = [{"blocker_id": bid, "quote": real_line, "line": physical}]
        l3 = self.run_tracker(r3, v3, c3, [])
        self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED")

    def test_minimal_verdict_without_policy_tracks_supplemented_without_error(self):
        result, _, _ = self.build_round("r4-1")
        verdict = {
            "complete": True, "passable": False, "not_passable_reasons": ["强席位最终表决为异议"],
            "seat_verdicts": [{"index": 3, "seat": "verifier", "persona": "code-reviewer"}],
            "strong_objections": [{"index": 3, "seat": "verifier", "phase": "critiques", "verdict": "REVISE"}],
            "strong_unparsed": [], "collected_only": False, "required_delivery_met": True,
            "depth": "standard", "status": "completed", "plugin_exit": 0,
        }
        supplemented = [{"seat": "核验席 code-reviewer", "issue": "漏报", "source": "worker",
                         "location": "runs/r4-1/result/actual/critiques/03-code-reviewer.md"}]
        ledger = self.run_tracker(result, verdict, None, [], supplemented=supplemented)
        self.assertEqual(len(ledger["items"]), 1)
        self.assertEqual(ledger["items"][0]["seat"], "verifier")

    def test_malformed_input_and_tracking_error_do_not_isolate_healthy_ledger(self):
        r1, v1, c1 = self.build_round("r4-1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        path = worker.strong_blocker_ledger_path(self.topic)
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        w.model_config = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        r2, v2, c2 = self.build_round("r4-2")
        w.council_dispatch = c2
        w.trusted_verdicts = {}
        w.quorum = {}
        w.invalid = set()
        w.report = lambda *a, **k: None
        w.generation, w.lease_token = None, None
        w.stage = "r4"
        body = {"status": "done", "archive_dir": "runs/r4-2",
                "blocking": [{"seatIndex": 1, "seat": "skeptic", "phase": ["bad"],
                              "issue": "malformed", "location": "x.md:1"}]}
        with patch.object(worker, "api", return_value={"active": True}):
            w.check_review(self.wd, "r4", body)
        saved = worker.read_strong_blocker_ledger(self.topic)
        self.assertIn(bid, [it["blockerId"] for it in saved["items"]])
        self.assertFalse(saved.get("trackingDegraded"))
        self.assertFalse(list(path.parent.glob("*.corrupt.*.json")))
        # 追踪器单轮异常只记缺口，不隔离原账本
        with patch.object(worker.StrongBlockerTracker, "run", side_effect=RuntimeError("bad round")):
            w._track_strong_blockers_safe(self.wd, "r4", body, v2, [], [], c2)
        saved2 = worker.read_strong_blocker_ledger(self.topic)
        self.assertIn(bid, [it["blockerId"] for it in saved2["items"]])
        self.assertFalse(saved2.get("trackingDegraded"))
        self.assertEqual(saved2["trackingGaps"][-1]["reason"], "tracking_round_failed")
        self.assertFalse(list(path.parent.glob("*.corrupt.*.json")))


class AdvancedTelemetryAndSyncTests(TrackingBase):
    def test_token_missing_host_and_cli_failure(self):
        stage = worker.evaluate_stage_telemetry({"calls": [], "collect_error": None, "collect_warnings": [],
                                                 "incomplete_attribution": False, "missing_runners": []},
                                                host_record=None, duration_ms=10)
        self.assertIsNone(stage["tokens"]["value"])
        self.assertIn("no_attributed_calls", stage["tokens"]["reasons"])
        self.assertIsNone(stage["modelCalls"]["value"])
        host_empty = {"model_usage": {"m": {"inputTokens": 10, "outputTokens": None,
                                             "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0}}}
        stage2 = worker.evaluate_stage_telemetry(
            {"calls": [{"provider": "claude", "kind": "seat", "total_tokens": 10, "messages": 1}],
             "collect_error": None, "collect_warnings": [], "incomplete_attribution": False,
             "missing_runners": []}, host_record=host_empty, duration_ms=10)
        self.assertIsNone(stage2["tokens"]["value"])
        self.assertIn("host_usage_invalid", stage2["tokens"]["reasons"])
        stage3 = worker.evaluate_stage_telemetry(
            {"calls": [{"provider": "claude", "kind": "seat", "total_tokens": 10, "messages": 1}],
             "collect_error": None, "collect_warnings": [], "incomplete_attribution": False,
             "missing_runners": []}, host_record={"model_usage": None}, duration_ms=10)
        self.assertIsNone(stage3["tokens"]["value"])
        self.assertIn("host_usage_missing", stage3["tokens"]["reasons"])
        # 真实 cli_failure 出口必须登记失败调用并使 Token/调用次数缺失
        proxy = SimpleNamespace(lock=threading.RLock(), tokens={})
        w = SimpleNamespace(proxy=proxy, report=lambda *a, **k: None)
        cd = worker.CouncilDispatch.__new__(worker.CouncilDispatch)
        cd.calls, cd.plan, cd.run_id = [], [{"id": "skeptic", "model": "deepseek-r1", "routeId": "r"}], "run-x"
        cd.topic, cd.stage, cd.attempt, cd.worker = "p", "r4", 1, w
        proc = subprocess.CompletedProcess([], None, "", "timeout")
        with self.assertRaises(worker.CouncilSeatCLIError):
            cd.cli_failure("call-1", "skeptic", "critiques", proc, None, "timeout")
        self.assertTrue(cd.calls[-1]["cli_failure"])
        self.assertFalse(cd.calls[-1]["usage_reported"])
        tf = worker.evaluate_stage_telemetry(
            {"calls": cd.calls, "collect_error": None, "collect_warnings": [],
             "incomplete_attribution": False, "missing_runners": []}, duration_ms=5)
        self.assertIsNone(tf["tokens"]["value"])
        self.assertIsNone(tf["modelCalls"]["value"])
        self.assertIn("compat_cli_failure", tf["modelCalls"]["reasons"])

    def test_stage_attempt_placeholder_and_write_failure_make_batch_null(self):
        identity = {"startEventId": 31, "originResumeEventId": 9, "dispatchResumeEventId": 9,
                    "autoNo": 2, "executionMode": "auto"}
        ok = worker.evaluate_stage_telemetry(self.fx["telemetry"]["claudeStage"], duration_ms=10,
                                             stage=worker.RESUME_REVISION, stage_attempt_tag="resume-a1")
        worker.begin_r4_stage_telemetry(self.topic, identity, worker.RESUME_REVISION, "resume-a1")
        worker.record_r4_stage_telemetry(self.topic, identity, ok)
        worker.begin_r4_stage_telemetry(self.topic, identity, "r4", "r4-a2")
        worker.mark_r4_stage_telemetry_failed(self.topic, identity, "r4", "r4-a2", "isolation_or_timeout")
        batch = worker.build_r4_cycle_telemetry(self.topic, identity)
        self.assertIsNone(batch["tokens"])
        self.assertIsNone(batch["modelCalls"])
        self.assertIsNone(batch["execDurationMs"])
        self.assertEqual(batch["stageCount"], 2)
        self.assertIn("isolation_or_timeout", batch["tokensReasons"] + batch["modelCallsReasons"])
        # 落盘失败时通过内存缺口让批次投入保持缺失
        self.topic["autoR4"] = {"version": 1, "startEventId": 41, "originResumeEventId": 10,
                                "dispatchResumeEventId": 10, "autoNo": 1, "executionMode": "auto"}
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        w.cancel = threading.Event()
        w.model_config = None
        w.council_dispatch = None
        w.preflight_out = None
        w.report = lambda *a, **k: None
        w.is_compatible_route = lambda: False
        w.seat_usage_record = lambda *a, **k: self.fx["telemetry"]["claudeStage"]
        w._r4_telemetry_gap = None
        with patch.object(worker, "USAGE_SNAPSHOTS", True), \
                patch.object(worker, "record_r4_stage_telemetry", side_effect=OSError("disk full")):
            w.record_stage_usage(self.wd, "r4", "r4-w1", worker.now_iso(), None, None, {}, 0,
                                 ["r4-1"], duration_ms=100)
        self.assertEqual(w._r4_telemetry_gap, "telemetry_write_failed")
        ident = worker.r4_cycle_identity(self.topic)
        agg = w._build_cycle_telemetry(ident)
        self.assertIsNone(agg["tokens"])
        self.assertIsNone(agg["modelCalls"])
        self.assertEqual(agg["tokensReasons"], ["telemetry_write_failed"])

    def test_sync_old_site_upgrade_cancel_and_size_cap(self):
        ledger = SyncAndCycleTests.make_ledger(self, 30)
        worker.save_strong_blocker_ledger(self.topic, ledger)
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.generation, w.lease_token, w.stage = self.topic, 1, "lease", "r4"
        w.cancel = threading.Event()
        w._blocker_presync_failed = False
        old_calls = []
        def old_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            old_calls.append(payload)
            return {"active": True}
        saved = worker.read_strong_blocker_ledger(self.topic)
        with patch.object(worker, "api", side_effect=old_api), patch.object(worker.time, "sleep", lambda x: None):
            w._presync_strong_blockers(saved)
        after_old = worker.read_strong_blocker_ledger(self.topic)
        self.assertEqual(after_old["lastSyncedLedgerVersion"], 0, "旧站点未确认写入不得推进水位")
        self.assertTrue(after_old["blockerSyncIncomplete"])
        self.assertGreaterEqual(len(old_calls), 1)
        # 升级到支持 tracking 回执的站点后重传并推进水位
        new_calls = []
        def new_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            new_calls.append(payload)
            batch = payload["strongBlockersSync"]
            ack = {"accepted": True, "ledgerVersion": batch["ledgerVersion"],
                   "batchIndex": batch["batchIndex"], "batchCount": batch["batchCount"]}
            return {"active": True, "trackingVersion": 1, "tracking": {"version": 1, "strongBlockersSync": ack}}
        with patch.object(worker, "api", side_effect=new_api), patch.object(worker.time, "sleep", lambda x: None):
            w._presync_strong_blockers(worker.read_strong_blocker_ledger(self.topic))
        after_new = worker.read_strong_blocker_ledger(self.topic)
        self.assertEqual(after_new["lastSyncedLedgerVersion"], after_new["ledgerVersion"])
        self.assertFalse(after_new["blockerSyncIncomplete"])
        # 批间取消：首批成功后不再发送剩余批次
        ledger2 = SyncAndCycleTests.make_ledger(self, 30)
        worker.save_strong_blocker_ledger(self.topic, ledger2)
        w.cancel = threading.Event()
        calls = []
        def cancel_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            calls.append(payload)
            batch = payload["strongBlockersSync"]
            w.cancel.set()
            return {"active": True, "trackingVersion": 1,
                    "tracking": {"version": 1, "strongBlockersSync": {
                        "accepted": True, "ledgerVersion": batch["ledgerVersion"],
                        "batchIndex": batch["batchIndex"], "batchCount": batch["batchCount"]}}}
        with patch.object(worker, "api", side_effect=cancel_api):
            w._presync_strong_blockers(worker.read_strong_blocker_ledger(self.topic))
        self.assertEqual(len(calls), 1)
        # 重试前取消：5xx 后不再发起第二次尝试
        w.cancel = threading.Event()
        retry_calls = []
        def retry_cancel_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            retry_calls.append(payload)
            w.cancel.set()
            raise worker.ApiError("HTTP 503", status=503)
        with patch.object(worker, "api", side_effect=retry_cancel_api), patch.object(worker.time, "sleep", lambda x: None):
            ok, stop = w._post_report_extra({"strongBlockersSync": {"x": 1}}, stage="r4")
        self.assertFalse(ok)
        self.assertTrue(stop)
        self.assertEqual(len(retry_calls), 1)
        # 24 条 200 字符 ID 触发 24 KiB 字节切分；终态超出单批预算显式缺口
        big = SyncAndCycleTests.make_ledger(self, 24)
        for i, it in enumerate(big["items"]):
            aid = ("a" * 190) + f"{i:010d}"
            it["firstRound"]["attemptId"] = aid
            it["history"][-1]["attemptId"] = aid
            it["linkStatus"] = "unverified_workspace"
            it["evidenceQuality"] = "worker_supplemented"
            it["currentStatus"] = "REOPENED"
            it["everResolved"] = True
            it["reopenCount"] = 1
            it["lastReopenReason"] = "post_fix_regression"
            it["consecutiveFailures"] = 1
            it["autoFailures"] = 1
            it["manualFailures"] = 1
            it["standardFailures"] = 1
            it["firstRound"]["roundSeq"] = 100
            it["history"][-1]["roundSeq"] = 100
            it["ledgerSeq"] = 100
        plan = worker.plan_strong_blockers_sync(big, mode="full")
        self.assertGreaterEqual(len(plan["batches"]), 2)
        for batch in plan["batches"]:
            worker.validate_strong_blockers_sync(batch)
        terminal = worker.terminal_strong_blockers_sync(big, pre_sync_failed=False)
        self.assertTrue(terminal["syncIncomplete"])
        self.assertEqual(terminal["syncIncompleteReason"], "remaining_exceeds_terminal_budget")

    def test_slow_response_body_is_bounded_by_deadline(self):
        class Slow(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "100")
                self.end_headers()
                self.wfile.write(b"{")
                self.wfile.flush()
                time.sleep(1.0)
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Slow)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        w = worker.Worker.__new__(worker.Worker)
        w.topic = {"id": 7, "publicId": "slow"}
        w.generation, w.lease_token = 1, "lease"
        w.cancel = threading.Event()
        with patch.object(worker, "API", f"http://127.0.0.1:{server.server_address[1]}"), \
                patch.object(worker, "TOKEN", "t"):
            started = time.monotonic()
            ok, stop = w._post_report_extra({"x": 1}, stage="r4", timeout=0.25, retry_once=False)
            elapsed = time.monotonic() - started
        self.assertFalse(ok)
        self.assertLess(elapsed, 0.9)
        self.assertFalse(stop)

    def test_cycle_result_identity_archive_findings_and_pending_retention(self):
        r1, v1, c1 = self.build_round("r4-1")
        w = worker.Worker.__new__(worker.Worker)
        w.topic = {"id": 7, "publicId": "p", "autoR4": {
            "version": 1, "startEventId": 100, "originResumeEventId": 50,
            "dispatchResumeEventId": 60, "autoNo": 1, "executionMode": "auto"}}
        w.r4_cycle = worker.r4_cycle_identity(w.topic)
        w._r4_blocked_payload = None
        w._r4_cycle_reported = None
        w._r4_failure_sub_reason = None
        w._r4_pending_cycle = None
        w._r4_telemetry_gap = None
        w.report = lambda *a, **k: None
        # 归档缺失：不得伪造 archiveDigest 记 blocked
        shutil.rmtree(self.wd / "runs" / "r4-1")
        self.assertIsNone(w._prepare_blocked_cycle_result(self.wd, "r4", v1))
        self.assertEqual(w._r4_blocked_payload, None)
        self.assertEqual(w._r4_failure_sub_reason, "archive_missing")
        tech = w._terminal_callback_extra(include_cycle=True)
        self.assertEqual(tech["r4CycleResult"]["r4Outcome"], "technical_failed")
        self.assertEqual(tech["r4CycleResult"]["r4SubReason"], "archive_missing")
        self.assertIsNone(tech["r4CycleResult"]["attemptId"])
        self.assertIsNone(tech["r4CycleResult"]["archiveDigest"])
        # strong_unparsed / 研讨不完整均为技术中断
        r2, v2, c2 = self.build_round("r4-2")
        unparsed = {**v2, "strong_unparsed": [{"index": 1}]}
        w._r4_blocked_payload = None
        w._r4_cycle_reported = None
        w._r4_failure_sub_reason = None
        self.assertIsNone(w._prepare_blocked_cycle_result(self.wd, "r4", unparsed))
        self.assertEqual(w._r4_failure_sub_reason, "strong_unparsed")
        incomplete = {**v2, "complete": False, "collected_only": False}
        w._r4_blocked_payload = None
        w._r4_cycle_reported = None
        w._r4_failure_sub_reason = None
        self.assertIsNone(w._prepare_blocked_cycle_result(self.wd, "r4", incomplete))
        self.assertEqual(w._r4_failure_sub_reason, "r4_runtime_error")
        # 有效 blocked 结果使用真实归档与 attempt
        attempt, digest = w._r4_formal_identity(self.wd, "r4", v2)
        self.assertTrue(attempt and worker.re.fullmatch(r"[0-9a-f]{64}", digest))
        w._r4_raw_blocking = {}
        # passed 上报失败后保留待终态补报，complete 附确认；后续 fail 也携带
        w.generation, w.lease_token = 1, "lease"
        w.cancel = threading.Event()
        w._r4_cycle_reported = None
        w._r4_pending_cycle = None
        with patch.object(worker, "api", side_effect=worker.ApiError("HTTP 503", status=503)), \
                patch.object(worker.time, "sleep", lambda x: None):
            payload = w.report_r4_cycle_result("passed", "passed", "run-1", "a" * 64)
        self.assertIsNotNone(payload)
        self.assertIsNone(w._r4_cycle_reported)
        self.assertIsNotNone(w._r4_pending_cycle)
        complete_extra = w._terminal_callback_extra(include_cycle=False, complete=True)
        self.assertEqual(complete_extra["r4CycleResult"]["r4Outcome"], "passed")
        self.assertTrue(complete_extra["r4FinalConfirmation"]["confirmed"])
        w._r4_cycle_reported = None
        w._r4_pending_cycle = {"r4Outcome": "passed", "r4SubReason": "passed"}
        fail_extra = w._terminal_callback_extra(include_cycle=True)
        self.assertEqual(fail_extra["r4CycleResult"]["r4Outcome"], "passed")
        # 成功回执才清待确认并标记
        w._r4_cycle_reported = None
        w._r4_pending_cycle = None
        with patch.object(worker, "api", return_value={"active": True, "trackingVersion": 1,
                                                       "tracking": {"version": 1, "r4CycleResult": {
                                                           "accepted": True, "startEventId": 100,
                                                           "originResumeEventId": 50, "dispatchResumeEventId": 60,
                                                           "autoNo": 1, "executionMode": "auto"}}}):
            w.report_r4_cycle_result("passed", "passed", "run-1", "a" * 64)
        self.assertEqual(w._r4_cycle_reported["outcome"], "passed")
        self.assertIsNone(w._r4_pending_cycle)

    def test_r4_attempt_candidate_from_verified_archive_and_claim_payload(self):
        fx = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))
        self.topic["autoR4"] = {"version": 1, "startEventId": 41, "resumeEventId": None,
                                "configDigest": "b" * 64, "source": "first", "canSubmit": True}
        report_rel = "report/fixture.md"
        (self.wd / report_rel).write_text("abc 默认阈值 80%\n", encoding="utf-8")
        self.mark_done("rev3", report_rel)
        result = {"status": "done", "archive_dir": "runs/r4-1", "report_file": report_rel}
        archive = self.wd / "runs" / "r4-1"
        run_root = archive / "result" / "actual"
        run_root.mkdir(parents=True, exist_ok=True)
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text(encoding="utf-8"))
        full_plan = worker.configured_seats(fx["frozenConfig"], defaults)["seats"]
        for i, row in enumerate(full_plan):
            persona = row.get("persona") or "security-auditor"
            for phase_dir in ("responses", "critiques"):
                (run_root / phase_dir).mkdir(parents=True, exist_ok=True)
                (run_root / phase_dir / f"{i:02d}-{persona}.md").write_text(
                    "seat\n", encoding="utf-8")
        (run_root / "synthesis.md").write_text("# synth\n", encoding="utf-8")
        (run_root / "summary.json").write_text(json.dumps({"status": "completed"}), encoding="utf-8")
        verdict = copy.deepcopy(fx["evidence"]["verdict"])
        verdict["summary"] = "runs/r4-1/result/actual/summary.json"
        verdict["_source"] = "runs/r4-1/verdict.json"
        verdict["synthesis"] = "# 私有综合稿不应外传\n"
        (archive / "verdict.json").write_text(json.dumps(verdict, ensure_ascii=False), encoding="utf-8")
        (archive / "plan").mkdir(parents=True, exist_ok=True)
        report_home = str((self.wd / report_rel).relative_to(self.home))
        report_text = (self.wd / report_rel).read_text(encoding="utf-8")
        evidence_rel = "sota/r4-evidence.md"
        evidence_text = "evd 证据内容 90%\n"
        (self.wd / evidence_rel).write_text(evidence_text, encoding="utf-8")
        evidence_home = str((self.wd / evidence_rel).relative_to(self.home))
        args = ["合成议题", "--context-file", report_home, "--context-file", evidence_home]
        (archive / "plan" / "args.json").write_text(json.dumps(args, ensure_ascii=False), encoding="utf-8")
        prompt_text = "合成议题\n" + report_text + evidence_text
        worker.record_dispatch_material_snapshot(self.wd, self.topic, "r4", fx["attemptId"], ("runs", "r4-1"),
                                                 "skeptic", prompt_text)
        control = SimpleNamespace(verdict=verdict, run_id=fx["attemptId"], archive=archive,
                                  verify_depth="standard", verify_exit_code=0)
        base_raw = {
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 1, "endLine": 1, "quote": "abc",
            "quoteDigest": sha_text("abc"),
            "proposition": "修订 abc 对应命题", "scope": "适用范围：合成产品生产部署",
            "target_object": "abc", "claim_dimension": "fact_evidence",
            "requirementSummary": "按合成正例修订报告中的可核实内容缺口", "origin": "stage",
            "verification": {"quoteMatched": True, "rangeValid": True, "targetLocated": True, "digestValid": True},
        }
        candidate = worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [dict(base_raw)], fx["frozenConfig"], control)
        self.assertIsNotNone(candidate)
        self.assertEqual(candidate["attemptId"], fx["attemptId"])
        self.assertEqual(candidate["startEventId"], 41)
        self.assertEqual(candidate["evidence"]["blocking"][0]["quoteDigest"], sha_text("abc"))
        self.assertNotIn("synthesis", candidate["evidence"]["verdict"])
        self.assertNotIn("summary", candidate["evidence"]["verdict"])
        self.assertNotIn("私有综合稿", json.dumps(candidate, ensure_ascii=False))
        # HOME 相对内联材料正例：r4-evidence 已列入参数且内容实际进入派发提示
        evidence_raw = dict(base_raw, materialRole="r4-evidence", startLine=1, endLine=1,
                            quote="evd", quoteDigest=sha_text("evd"),
                            target_object="evd", proposition="修订 evd 对应命题")
        candidate_evidence = worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [evidence_raw], fx["frozenConfig"], control)
        self.assertIsNotNone(candidate_evidence)
        self.assertEqual(candidate_evidence["evidence"]["blocking"][0]["materialRole"], "r4-evidence")
        # 参数列出但实际 prompt 未包含材料内容：快照不得认定内联，自动申请被拒绝
        worker.record_dispatch_material_snapshot(self.wd, self.topic, "r4", fx["attemptId"], ("runs", "r4-1"),
                                                 "skeptic", "合成议题\n" + report_text)
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [evidence_raw], fx["frozenConfig"], control))
        worker.record_dispatch_material_snapshot(self.wd, self.topic, "r4", fx["attemptId"], ("runs", "r4-1"),
                                                 "skeptic", prompt_text)
        # 派发后同路径改稿并引用新增内容：不得凭旧快照通过核验或申请自动续修
        (self.wd / report_rel).write_text("abcd 派发后新增\n", encoding="utf-8")
        post_dispatch = dict(base_raw, quote="abcd", quoteDigest=sha_text("abcd"))
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [post_dispatch], fx["frozenConfig"], control))
        (self.wd / report_rel).write_text("abc 默认阈值 80%\n", encoding="utf-8")
        # 混合有效与异常条目：不得过滤异常项后继续申请
        anomalous = dict(base_raw, ordinal=1, startLine=99, endLine=99)
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [dict(base_raw), anomalous], fx["frozenConfig"], control))
        # 伪造目标摘要、模型自填校验布尔值、席位索引/名称冲突与名称子串命中均整组拒绝
        forged = dict(base_raw, targetDigest="c" * 64)
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [forged], fx["frozenConfig"], control))
        lied = dict(base_raw, quote="不存在的引文")
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [lied], fx["frozenConfig"], control))
        seat_conflict = dict(base_raw, seat="verifier")
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [seat_conflict], fx["frozenConfig"], control))
        seat_substring = dict(base_raw, seat="skeptic-fake")
        self.assertIsNone(worker.build_r4_attempt_candidate(
            self.topic, self.wd, "r4", result, verdict, [seat_substring], fx["frozenConfig"], control))
        # 关键 claim 能力声明必须包含两期协议协商字段
        payload = worker.claim_request_payload({"council": {"ok": True}})
        self.assertEqual(payload["autoR4Protocol"], 1)
        self.assertEqual(payload["r4TrackingProtocol"], 1)
        self.assertEqual(payload["modelConfigProtocol"], 2)


class ReviewBlockingRegressionTests(TrackingBase):
    def bare_worker(self, *, model_config=None, topic=None):
        w = worker.Worker.__new__(worker.Worker)
        w.topic = topic if topic is not None else self.topic
        w.model_config = model_config
        w.council_dispatch = None
        w.trusted_verdicts = {}
        w.quorum = {}
        w.invalid = set()
        w.report = lambda *a, **k: None
        w.generation, w.lease_token = None, None
        w.stage = "r4"
        w._r4_raw_blocking = {}
        w._r4_trusted_verdict = None
        w._r4_dispatch_control = None
        w._r4_checkpoint_evidence_current = None
        w._r4_checkpoint_evidence_cached = None
        w._r4_checkpoint_fresh = False
        w._r4_attempt_payload = None
        w._r4_blocked_payload = None
        w._r4_failure_sub_reason = None
        w._r4_cycle_reported = None
        w._r4_pending_cycle = None
        w._r4_telemetry_gap = None
        w._stage_executions = {}
        w._completed_stages_this_run = set()
        w.lock = threading.Lock()
        w.proxy = SimpleNamespace(revoke_tokens_for_topic=lambda pid: None)
        w.cancel = threading.Event()
        w.state, w.message = "idle", ""
        w.active_balance_file = None
        w.active_opencode_balance_file = None
        w.r4_cycle = worker.r4_cycle_identity(w.topic)
        return w

    def make_full_round(self, archive="r4-1", *, verdict_extra=None, stage="r4", **kwargs):
        extra = {"approving_origins": 3, "local_quorum_met": True,
                 "problems": [], "degraded_seats": []}
        if verdict_extra:
            extra.update(verdict_extra)
        return self.build_round(archive, verdict_extra=extra, stage=stage, **kwargs)

    def test_checkpoint_persists_and_restores_r4_evidence_identity_and_manifest(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        topic = {**self.topic, "modelConfig": p2, "autoR4": {
            "version": 1, "startEventId": 41, "resumeEventId": None, "configDigest": "b" * 64,
            "source": "first", "canSubmit": True}}
        result, verdict, control = self.make_full_round()
        result_body = {"status": "done", "archive_dir": "runs/r4-1", "report_file": self.report_rel,
                       "blocking": [dict(self.fx["blockingVerified"])]}
        w = self.bare_worker(model_config=p2, topic=topic)
        w.council_dispatch = control
        w.check_review(self.wd, "r4", result_body)
        result_file = self.wd / "sota" / "stages" / "r4.json"
        result_file.write_text(json.dumps(result_body, ensure_ascii=False), encoding="utf-8")
        w.save_council_checkpoint(self.wd, "r4", w.trusted_verdicts["r4"])
        saved = w.read_council_checkpoints()["r4"]
        self.assertIn("evidence", saved)
        self.assertEqual(saved["evidence"]["rawBlocking"], [self.fx["blockingVerified"]])
        self.assertEqual(saved["evidence"]["archiveParts"], ["runs", "r4-1"])
        manifest_paths = {item[0] for item in saved["evidence"]["archiveManifest"]}
        self.assertIn("runs/r4-1/verdict.json", manifest_paths)
        self.assertIn("runs/r4-1/result/actual/summary.json", manifest_paths)
        self.assertEqual(saved["evidence"]["control"]["runId"], "r4-r4-1")
        # 重启后从私有断点恢复原始判定、补记前阻塞项、控制器身份与归档清单，可生成 #325 候选
        w2 = self.bare_worker(model_config=p2, topic=topic)
        with patch.object(w2, "read_council_checkpoints", return_value=w.read_council_checkpoints()):
            w2.restore_council_progress(self.wd)
        self.assertIn("r4", w2.trusted_verdicts)
        self.assertEqual(w2._r4_raw_blocking.get("r4"), [self.fx["blockingVerified"]])
        restored_control = w2._r4_dispatch_control
        self.assertIsNotNone(restored_control)
        self.assertIs(restored_control.verdict, w2.trusted_verdicts["r4"])
        self.assertEqual(restored_control.run_id, "r4-r4-1")
        candidate = worker.build_r4_attempt_candidate(
            topic, self.wd, "r4", result_body, w2.trusted_verdicts["r4"],
            w2._r4_raw_blocking["r4"], p2, restored_control)
        self.assertIsNotNone(candidate)
        self.assertEqual(candidate["attemptId"], "r4-r4-1")
        self.assertNotIn("synthesis", candidate["evidence"]["verdict"])
        # 归档发生漂移时恢复必须判定断点不可信并回退重做而非沿用
        (self.wd / "runs" / "r4-1" / "result" / "actual" / "synthesis.md").write_text("# 被改写\n", encoding="utf-8")
        w3 = self.bare_worker(model_config=p2, topic=topic)
        w3.read_council_checkpoints = w.read_council_checkpoints
        w3.restore_council_progress(self.wd)
        self.assertNotIn("r4", w3.trusted_verdicts)
        self.assertIn("r4", w3.invalid)

    def test_formal_archive_identity_rejects_partial_truncated_and_missing_archive_fail_open(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        result, verdict, control = self.make_full_round()
        w = self.bare_worker(model_config=p2, topic={**self.topic, "autoR4": {
            "version": 1, "startEventId": 41, "originResumeEventId": 30,
            "dispatchResumeEventId": 35, "autoNo": 1, "executionMode": "auto"}})
        w.r4_cycle = worker.r4_cycle_identity(w.topic)
        attempt, digest = w._r4_formal_identity(self.wd, "r4", verdict)
        self.assertTrue(attempt and worker.re.fullmatch(r"[0-9a-f]{64}", digest))
        # 只删除必需综合稿即视为部分归档，不得生成身份；调用方按追踪缺失降级
        (self.wd / "runs" / "r4-1" / "result" / "actual" / "synthesis.md").unlink()
        self.assertEqual(w._r4_formal_identity(self.wd, "r4", verdict), (None, None))
        self.assertIsNone(w._prepare_blocked_cycle_result(self.wd, "r4", verdict))
        self.assertEqual(w._r4_failure_sub_reason, "archive_missing")
        tech = w._terminal_callback_extra(include_cycle=True)
        self.assertEqual(tech["r4CycleResult"]["r4Outcome"], "technical_failed")
        self.assertEqual(tech["r4CycleResult"]["r4SubReason"], "archive_missing")
        # 完整性校验：仅 synthesis.md 的部分归档不能生成正式身份
        partial = self.wd / "runs" / "r4-partial"
        partial_run = partial / "result" / "sub"
        partial_run.mkdir(parents=True)
        (partial_run / "synthesis.md").write_text("# 只有综合稿\n", encoding="utf-8")
        self.assertIsNone(worker._r4_formal_manifest(self.wd, ("runs", "r4-partial"), verdict, p2))
        partial_verdict = {**verdict, "summary": "runs/r4-partial/result/sub/summary.json",
                           "_source": "runs/r4-partial/verdict.json"}
        self.assertEqual(w._r4_formal_identity(self.wd, "r4", partial_verdict), (None, None))
        # 读取截断/超限：超过 200 个文件或存在符号链接时拒绝并返回 None，不返回部分清单
        big = self.wd / "runs" / "r4-big"
        big.mkdir(parents=True)
        for i in range(201):
            (big / f"{i:03d}.txt").write_text("x", encoding="utf-8")
        self.assertIsNone(worker.compute_archive_digest(self.wd, ("runs", "r4-big")))
        (self.wd / "runs" / "r4-1" / "result" / "actual" / "synthesis.md").write_text("# 恢复\n", encoding="utf-8")
        (self.wd / "runs" / "r4-1" / "link.md").symlink_to(
            self.wd / "runs" / "r4-1" / "result" / "actual" / "synthesis.md")
        self.assertIsNone(worker.compute_archive_digest(self.wd, ("runs", "r4-1")))

    def test_formal_manifest_separates_archive_root_and_real_dispatch_run_root(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        result, verdict, control = self.make_full_round()
        archive = self.wd / "runs" / "r4-1"
        run_root = archive / "result" / "actual"
        self.assertEqual(worker._archive_root_parts(self.wd, "r4", result, verdict), ("runs", "r4-1"))
        self.assertEqual(worker._run_root_parts(self.wd, ("runs", "r4-1"), verdict),
                         ("runs", "r4-1", "result", "actual"))
        manifest = worker._r4_formal_manifest(self.wd, ("runs", "r4-1"), verdict, p2)
        self.assertIsNotNone(manifest)
        paths = {item[0] for item in manifest["files"]}
        self.assertIn("runs/r4-1/verdict.json", paths)
        self.assertIn("runs/r4-1/result/actual/summary.json", paths)
        self.assertIn("runs/r4-1/result/actual/synthesis.md", paths)
        original_manifest = manifest
        # verdict.json 必须在归档根；只有运行目录产物不能构成正式身份
        verdict_bytes = (archive / "verdict.json").read_bytes()
        (archive / "verdict.json").unlink()
        self.assertIsNone(worker._r4_formal_manifest(self.wd, ("runs", "r4-1"), verdict, p2))
        (archive / "verdict.json").write_bytes(verdict_bytes)
        # summary 必须位于 verdict.summary 指向的运行目录，不能移到归档根
        summary_bytes = (run_root / "summary.json").read_bytes()
        (run_root / "summary.json").unlink()
        (archive / "summary.json").write_bytes(summary_bytes)
        self.assertIsNone(worker._r4_formal_manifest(self.wd, ("runs", "r4-1"), verdict, p2))
        (archive / "summary.json").unlink()
        (run_root / "summary.json").write_bytes(summary_bytes)
        # 归档根 verdict.json 与已采纳判定不一致时拒绝
        disk = json.loads(verdict_bytes)
        disk["passable"] = True
        (archive / "verdict.json").write_text(json.dumps(disk, ensure_ascii=False), encoding="utf-8")
        self.assertIsNone(worker._r4_formal_manifest(self.wd, ("runs", "r4-1"), verdict, p2))
        (archive / "verdict.json").write_bytes(verdict_bytes)
        restored = worker._r4_formal_manifest(self.wd, ("runs", "r4-1"), verdict, p2)
        self.assertEqual(restored["digest"], original_manifest["digest"])
        # 旧二层 result 布局仍兼容：summary 在 result/、席位产物在归档根
        legacy = self.wd / "runs" / "r4-legacy"
        (legacy / "result").mkdir(parents=True, exist_ok=True)
        legacy_verdict = copy.deepcopy(verdict)
        legacy_verdict["summary"] = "runs/r4-legacy/result/summary.json"
        legacy_verdict["_source"] = "runs/r4-legacy/verdict.json"
        for phase in ("responses", "critiques"):
            src = run_root / phase
            dst = legacy / phase
            shutil.copytree(src, dst)
        shutil.copy2(run_root / "synthesis.md", legacy / "synthesis.md")
        shutil.copy2(run_root / "summary.json", legacy / "result" / "summary.json")
        (legacy / "verdict.json").write_text(json.dumps(legacy_verdict, ensure_ascii=False), encoding="utf-8")
        self.assertIsNotNone(worker._r4_formal_manifest(
            self.wd, ("runs", "r4-legacy"), legacy_verdict, p2))
        # 使用真实 CouncilDispatch.verify 输出结构（_source 指向归档根 verdict.json）跨轮追踪可用
        tracker = worker.StrongBlockerTracker(
            self.topic, self.wd, "r4", result, verdict, [dict(self.fx["blockingVerified"])], [],
            model_config=p2, control=control, revision_context={}, report=lambda *a, **k: None, save=True)
        ledger = tracker.run()
        self.assertEqual(ledger["items"][0]["verdictTrust"], "trusted_dispatch")
        self.assertEqual(ledger["items"][0]["evidenceQuality"], "verified")

    def test_run_topic_restart_submits_candidate_from_restored_checkpoint(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        topic = {**self.topic, "kind": "discussion", "resubmits": 0, "modelConfig": p2,
                 "maintenanceGeneration": 1, "autoR4": {
                     "version": 1, "startEventId": 41, "originResumeEventId": 30,
                     "dispatchResumeEventId": 35, "autoNo": 1, "executionMode": "auto",
                     "resumeEventId": None, "configDigest": "b" * 64, "source": "first", "canSubmit": True}}
        result, verdict, control = self.make_full_round()
        blocking = dict(self.fx["blockingVerified"])
        result_body = {"status": "done", "archive_dir": "runs/r4-1", "report_file": self.report_rel,
                       "blocking": [blocking]}
        w = self.bare_worker(model_config=p2, topic=topic)
        w.council_dispatch = control
        w.check_review(self.wd, "r4", result_body)
        (self.wd / "sota" / "stages" / "r4.json").write_text(json.dumps(result_body, ensure_ascii=False), encoding="utf-8")
        w.save_council_checkpoint(self.wd, "r4", w.trusted_verdicts["r4"])
        for stage, data in (
            ("r1", {"status": "done"}), ("draft", {"status": "done", "report_file": self.report_rel}),
            ("r2", {"status": "done"}), ("rev2", {"status": "done", "report_file": self.report_rel}),
            ("r3", {"status": "done"}),
            ("rev3", {"status": "done", "report_file": self.report_rel, "need_next_round": True}),
        ):
            (self.wd / "sota" / "stages" / f"{stage}.json").write_text(json.dumps(data), encoding="utf-8")
        w_pre = self.bare_worker(model_config=p2, topic=topic)
        prior_verdict = {"complete": True, "collected_only": False, "required_delivery_met": True,
                         "depth": "standard", "quorum_met": True, "strong_objections": [],
                         "strong_unparsed": [], "seat_verdicts": [], "seat_origin_proofs": []}
        for prior_stage in ("r1", "r2", "r3"):
            w_pre.save_council_checkpoint(self.wd, prior_stage, prior_verdict)
        worker.save_review_quorum(topic, {"r2": True, "r3": True, "r4": True})
        w2 = self.bare_worker(model_config=p2, topic=topic)
        w2.report = lambda *a, **k: None
        w2.generation, w2.lease_token = 1, "lease-token"
        fail_bodies = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                fail_bodies.append(payload)
                return {"ok": True, "status": "queued", "attemptId": "old", "autoNo": 2, "resumeId": 50}
            return {"active": True}
        with patch.object(worker, "api", side_effect=fake_api), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: fake_api(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w2.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertEqual(len(fail_bodies), 1, "重启后必须提交一次自动续修申请")
        body = fail_bodies[0]
        self.assertIsNotNone(body.get("r4Attempt"))
        self.assertEqual(body["r4Attempt"]["attemptId"], "r4-r4-1")
        self.assertEqual(body["r4Attempt"]["evidence"]["blocking"][0]["quote"], blocking["quote"])
        self.assertNotIn("synthesis", body["r4Attempt"]["evidence"]["verdict"])
        self.assertEqual(body["r4CycleResult"]["r4Outcome"], "blocked")
        self.assertEqual(body["r4CycleResult"]["r4SubReason"], "strong_revise")

    def test_run_topic_passed_r4_with_missing_archive_does_not_raise_tracking_error(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        topic = {**self.topic, "kind": "discussion", "resubmits": 0, "modelConfig": p2,
                 "maintenanceGeneration": 1, "autoR4": {
                     "version": 1, "startEventId": 41, "originResumeEventId": 30,
                     "dispatchResumeEventId": 35, "autoNo": 1, "executionMode": "auto",
                     "resumeEventId": None, "configDigest": "b" * 64, "source": "first", "canSubmit": True}}
        passed_verdict = {
            **copy.deepcopy(self.fx["verdict"]),
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") if isinstance(s, dict) else s
                              for s in self.fx["verdict"]["seat_verdicts"]],
            "approving_origins": 3, "local_quorum_met": True,
        }
        for stage, data in (
            ("r1", {"status": "done"}), ("draft", {"status": "done", "report_file": self.report_rel}),
            ("r2", {"status": "done"}), ("rev2", {"status": "done", "report_file": self.report_rel}),
            ("r3", {"status": "done"}),
            ("rev3", {"status": "done", "report_file": self.report_rel, "need_next_round": True}),
            ("r4", {"status": "done", "report_file": self.report_rel}),
        ):
            (self.wd / "sota" / "stages" / f"{stage}.json").write_text(json.dumps(data), encoding="utf-8")
        worker.save_review_quorum(topic, {"r2": True, "r3": True, "r4": True})
        w = self.bare_worker(model_config=p2, topic=topic)
        w.generation, w.lease_token = 1, "lease-token"
        w.report = lambda *a, **k: None
        attempted = {}
        def fake_restore(wd):
            w.trusted_verdicts = {"r4": passed_verdict}
            w._r4_dispatch_control = SimpleNamespace(verdict=passed_verdict, run_id="run-passed")
            w._r4_raw_blocking = {"r4": []}
            shutil.rmtree(self.wd / "runs", ignore_errors=True)
        def stop_stage(wd, stage):
            attempted["stage"] = stage
            raise RuntimeError("stop-after-passed-gate")
        fail_bodies = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                fail_bodies.append(payload)
                return {"ok": True}
            return {"active": True}
        with patch.object(w, "restore_council_progress", side_effect=fake_restore), \
                patch.object(w, "run_stage", side_effect=stop_stage), \
                patch.object(worker, "api", side_effect=fake_api), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: fake_api(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertEqual(attempted.get("stage"), "rev4", "r4 已通过门禁时追踪归档缺失不得中断讨论")
        self.assertTrue(fail_bodies)
        self.assertIn("stop-after-passed-gate", fail_bodies[0].get("message", ""))
        self.assertEqual(fail_bodies[0]["r4CycleResult"]["r4Outcome"], "technical_failed")
        self.assertEqual(fail_bodies[0]["r4CycleResult"]["r4SubReason"], "archive_missing")

    def test_span_lineage_rejects_adjacent_line_substitution_and_same_id_multi_claim(self):
        parent_text = "# 合成报告\n## 阈值规范\n产品默认阈值设为 80%。\n最大允许阈值设为 95%。\n"
        revised_text = "# 合成报告\n## 阈值规范\n产品默认阈值调整为 85%。\n最大允许阈值调整为 97%。\n"
        self.set_report(parent_text)
        def block(line, quote, **extra):
            return {
                "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                "materialRole": "report", "startLine": line, "endLine": line, "quote": quote,
                "proposition": "默认阈值需复核", "scope": "适用范围：合成产品生产部署",
                "target_object": "阈值", "claim_dimension": "threshold_spec", **extra,
            }
        r1, v1, c1 = self.make_full_round("r4-1")
        l1 = self.run_tracker(r1, v1, c1, [block(3, "产品默认阈值设为 80%。")])
        bid = l1["items"][0]["blockerId"]
        self.set_report(revised_text)
        r2, v2, c2 = self.make_full_round("r4-2")
        l2 = self.run_tracker(r2, v2, c2, [block(4, "最大允许阈值调整为 97%。", continuation_id=bid)])
        self.assertEqual(l2["items"][0]["history"], l1["items"][0]["history"])
        conflict = next(it for it in l2["items"] if it["blockerId"] != bid)
        self.assertEqual(conflict["linkStatus"], "conflict")
        self.assertEqual(conflict["conflictReason"], "disjoint_claim_span_or_anchor")
        # 相邻两行同时改写时，只引用其中一行不得仅凭等长替换块行序串链
        l3 = self.run_tracker(r2, v2, c2, [block(3, "产品默认阈值调整为 85%。", continuation_id=bid)])
        self.assertEqual(l3["items"][0]["history"], l1["items"][0]["history"])
        self.assertEqual(l3["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l3["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 仅单行局部改写（保留原论断主体、仅更新阈值）时正确论断仍可唯一映射延续
        single_revised = "# 合成报告\n## 阈值规范\n产品默认阈值设为 85%。\n最大允许阈值设为 95%。\n"
        self.set_report(single_revised)
        r3, v3, c3 = self.make_full_round("r4-3")
        l4 = self.run_tracker(r3, v3, c3, [block(3, "产品默认阈值设为 85%。", continuation_id=bid)])
        self.assertEqual(l4["items"][0]["linkStatus"], "continued")
        self.assertEqual(l4["items"][0]["history"][-1]["startLine"], 3)
        # 同一编号条款包含两个独立论断：不同引文不得按同编号合并或重开
        clause_text = ("# 合成报告\n## 条款\n"
                       "条款 C-03 要求默认阈值不超过 80%。同时要求最大阈值不超过 95%。\n")
        self.set_report(clause_text)
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        r4, v4, c4 = self.make_full_round("r4-4")
        l4 = self.run_tracker(r4, v4, c4, [{
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "条款 C-03 要求默认阈值不超过 80%。",
            "proposition": "默认阈值需复核", "scope": "适用范围：合成产品生产部署",
            "target_object": "条款 C-03", "claim_dimension": "threshold_spec",
            "claim_anchor_id": "C-03",
        }])
        cid = l4["items"][0]["blockerId"]
        self.assertEqual(l4["items"][0]["evidenceQuality"], "verified")
        r5, v5, c5 = self.make_full_round("r4-5")
        l5 = self.run_tracker(r5, v5, c5, [{
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "同时要求最大阈值不超过 95%。",
            "proposition": "最大阈值需复核", "scope": "适用范围：合成产品生产部署",
            "target_object": "条款 C-03", "claim_dimension": "threshold_spec",
            "claim_anchor_id": "C-03", "continuation_id": cid,
        }])
        self.assertEqual(l5["items"][0]["history"], l4["items"][0]["history"])
        self.assertEqual(l5["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l5["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 重开分支同样拒绝同编号下的另一论断
        approve = {
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") for s in self.fx["verdict"]["seat_verdicts"]],
        }
        r6, v6, c6 = self.make_full_round("r4-6", verdict_extra=approve)
        l6 = self.run_tracker(r6, v6, c6, [])
        self.assertEqual(l6["items"][0]["currentStatus"], "RESOLVED")
        self.set_report(clause_text + "\n新增证据。\n")
        r7, v7, c7 = self.make_full_round("r4-7")
        l7 = self.run_tracker(r7, v7, c7, [{
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "同时要求最大阈值不超过 95%。",
            "proposition": "最大阈值需复核", "scope": "适用范围：合成产品生产部署",
            "target_object": "条款 C-03", "claim_dimension": "threshold_spec",
            "claim_anchor_id": "C-03", "continuation_id": cid, "reopen_reason": "new_evidence",
        }])
        self.assertEqual(l7["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(l7["items"][0]["reopenCount"], 0)
        self.assertEqual(l7["items"][-1]["linkStatus"], "conflict")

    def test_material_whitelist_rejects_cross_round_role_research_and_missing_prior_report(self):
        residual = self.wd / "sota" / "r4-body.md"
        residual.write_text("# 旧稿\n条款 C-09 要求提供可复现证据。\n", encoding="utf-8")
        body_block = {
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "body", "startLine": 2, "endLine": 2,
            "quote": "条款 C-09 要求提供可复现证据。", "proposition": "缺少可复现证据",
            "scope": "适用范围：合成产品生产部署", "target_object": "条款 C-09",
            "claim_dimension": "fact_evidence",
        }
        r1, v1, c1 = self.make_full_round("r2-1", stage="r2")
        l1 = self.run_tracker(r1, v1, c1, [dict(body_block)], stage="r2")
        self.assertEqual(l1["items"][0]["evidenceQuality"], "brief_or_partial")
        self.assertEqual(l1["items"][0]["linkStatus"], "missing_anchor")
        self.assertEqual(l1["items"][0]["history"][0]["sourceFile"],
                         "runs/r2-1/result/actual/critiques/01-security-auditor.md")
        # 当前阶段的合法角色文件可核验
        stage_body = self.wd / "sota" / "r2-body.md"
        stage_body.write_text("# 当前送审\n条款 C-09 要求提供可复现证据。\n", encoding="utf-8")
        r2, v2, c2 = self.make_full_round("r2-2", stage="r2")
        l2 = self.run_tracker(r2, v2, c2, [dict(body_block)], stage="r2")
        self.assertEqual(l2["items"][-1]["evidenceQuality"], "verified")
        # evidence 角色不得读取完整 research.md，report 角色不得回退到本轮宿主自填路径
        research = self.wd / "sota" / "research.md"
        research.write_text("# 研究\n条款 C-09 要求提供可复现证据。\n", encoding="utf-8")
        evidence_block = dict(body_block, materialRole="evidence", location="sota/research.md:2")
        r3, v3, c3 = self.make_full_round("r4-3")
        l3 = self.run_tracker(r3, v3, c3, [evidence_block])
        self.assertEqual(l3["items"][-1]["evidenceQuality"], "brief_or_partial")
        sources_block = dict(body_block, materialRole="sources", location="sota/research.md:2")
        r3b, v3b, c3b = self.make_full_round("r4-3b")
        l3b = self.run_tracker(r3b, v3b, c3b, [sources_block])
        self.assertEqual(l3b["items"][-1]["evidenceQuality"], "brief_or_partial")
        (self.wd / "sota" / "stages" / "draft.json").unlink()
        report_block = {k: v for k, v in self.fx["blockingVerified"].items() if k not in ("location",)}
        r4, v4, c4 = self.make_full_round("r2-4", stage="r2")
        l4 = self.run_tracker(r4, v4, c4, [report_block], stage="r2")
        self.assertEqual(l4["items"][-1]["evidenceQuality"], "brief_or_partial")
        self.assertEqual(l4["items"][-1]["history"][0]["sourceFile"],
                         "runs/r2-4/result/actual/critiques/01-security-auditor.md")
        self.mark_done("draft", self.report_rel)
        r5, v5, c5 = self.make_full_round("r2-5", stage="r2")
        l5 = self.run_tracker(r5, v5, c5, [report_block], stage="r2")
        self.assertEqual(l5["items"][-1]["evidenceQuality"], "verified")

    def test_same_sentence_parallel_thresholds_and_reordered_claims_never_merge_or_reopen(self):
        approve_extra = {
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") for s in self.fx["verdict"]["seat_verdicts"]],
        }
        def block(line, quote, **extra):
            return {
                "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                "materialRole": "report", "startLine": line, "endLine": line, "quote": quote,
                "proposition": "阈值设置需复核", "scope": "适用范围：合成产品生产部署",
                "target_object": "条款 C-03", "claim_dimension": "threshold_spec",
                "claim_anchor_id": "C-03", **extra,
            }
        sentence = "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80%，最大允许阈值为 95%。\n"
        self.set_report(sentence)
        r1, v1, c1 = self.make_full_round("r4-1")
        l1 = self.run_tracker(r1, v1, c1, [block(3, "条款 C-03 默认阈值为 80%")])
        parent_id = l1["items"][0]["blockerId"]
        self.assertEqual(l1["items"][0]["evidenceQuality"], "verified")
        before = copy.deepcopy(l1["items"][0]["history"])
        # 同一句内并列阈值：不同从句引文即使共享编号/目标/范围也不得延续
        r2, v2, c2 = self.make_full_round("r4-2")
        l2 = self.run_tracker(r2, v2, c2, [block(3, "最大允许阈值为 95%", continuation_id=parent_id)])
        self.assertEqual(l2["items"][0]["history"], before)
        self.assertEqual(l2["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l2["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 已闭环后重开同样拒绝同一句内的另一从句
        r3, v3, c3 = self.make_full_round("r4-3", verdict_extra=approve_extra,
                                          seat_text="## 复核\n\nVERDICT: APPROVE\n")
        l3 = self.run_tracker(r3, v3, c3, [])
        self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED")
        self.set_report(sentence + "\n新增证据。\n")
        r4, v4, c4 = self.make_full_round("r4-4")
        l4 = self.run_tracker(r4, v4, c4, [block(3, "最大允许阈值为 95%", continuation_id=parent_id,
                                                 reopen_reason="new_evidence")])
        self.assertEqual(l4["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(l4["items"][0]["reopenCount"], 0)
        self.assertEqual(l4["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l4["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 相邻两条独立论断换序：误用原 ID 指向换位后的另一条不得延续或重开
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        original = ("# 合成报告\n## 阈值规范\n默认阈值设为 80%。\n最大允许阈值设为 95%。\n")
        reordered = ("# 合成报告\n## 阈值规范\n最大允许阈值设为 95%。\n默认阈值设为 80%。\n")
        self.set_report(original)
        def plain_block(line, quote, **extra):
            return {
                "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                "materialRole": "report", "startLine": line, "endLine": line, "quote": quote,
                "proposition": "阈值设置需复核", "scope": "适用范围：合成产品生产部署",
                "target_object": "阈值", "claim_dimension": "threshold_spec", **extra,
            }
        r5, v5, c5 = self.make_full_round("r4-5")
        l5 = self.run_tracker(r5, v5, c5, [plain_block(3, "默认阈值设为 80%。")])
        minus_id = l5["items"][0]["blockerId"]
        self.set_report(reordered)
        r6, v6, c6 = self.make_full_round("r4-6")
        l6 = self.run_tracker(r6, v6, c6, [plain_block(3, "最大允许阈值设为 95%。", continuation_id=minus_id)])
        self.assertEqual(l6["items"][0]["history"], l5["items"][0]["history"])
        self.assertEqual(l6["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l6["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
        # 真正搬移到第 4 行的同一论断仍可按唯一直线映射延续
        r7, v7, c7 = self.make_full_round("r4-7")
        l7 = self.run_tracker(r7, v7, c7, [plain_block(4, "默认阈值设为 80%。", continuation_id=minus_id)])
        self.assertEqual(l7["items"][0]["linkStatus"], "continued")
        self.assertEqual(l7["items"][0]["history"][-1]["startLine"], 4)
        # 换序后 APPROVE 闭环，再误用重开必须保持 RESOLVED
        winner_id = l5["items"][0]["blockerId"]
        r8, v8, c8 = self.make_full_round("r4-8", verdict_extra=approve_extra,
                                          seat_text="## 复核\n\nVERDICT: APPROVE\n")
        l8 = self.run_tracker(r8, v8, c8, [])
        self.assertEqual(l8["items"][0]["currentStatus"], "RESOLVED")
        self.set_report(reordered + "新增证据。\n")
        r9, v9, c9 = self.make_full_round("r4-9")
        l9 = self.run_tracker(r9, v9, c9, [plain_block(3, "最大允许阈值设为 95%。", continuation_id=winner_id,
                                                       reopen_reason="new_evidence")])
        self.assertEqual(l9["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(l9["items"][0]["reopenCount"], 0)
        self.assertEqual(l9["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l9["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")

    def test_material_binding_rejects_post_dispatch_change_and_uninlined_material(self):
        text = "# 合成报告\n## 证据章节\n条款 C-09 要求提供可复现证据。\n"
        self.set_report(text)
        r1, v1, c1 = self.make_full_round("r4-1")
        # 派发后同路径改稿：宿主引用新增内容不得通过核验
        self.set_report("# 合成报告\n## 证据章节\n条款 C-09 已补充新增的实施细节。\n")
        changed_block = {
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "条款 C-09 已补充新增的实施细节。",
            "proposition": "补充说明不足", "scope": "适用范围：合成产品生产部署",
            "target_object": "条款 C-09", "claim_dimension": "fact_evidence",
        }
        l1 = self.run_tracker(r1, v1, c1, [changed_block])
        item1 = l1["items"][0]
        self.assertEqual(item1["evidenceQuality"], "brief_or_partial")
        self.assertEqual(item1["linkStatus"], "missing_anchor")
        self.assertTrue(item1["needsVerification"])
        self.assertEqual(item1["history"][-1]["materialProblem"], "material_version_mismatch")
        # 未实际内联的 sota/r4-evidence.md 即使存在于磁盘且路径合法也不得核验
        evidence_text = "条款 C-09 证据摘要。\n"
        (self.wd / "sota" / "r4-evidence.md").write_text(evidence_text, encoding="utf-8")
        self.set_report(text)
        r2, v2, c2 = self.make_full_round("r4-2", context_files=[self.report_rel])
        evidence_block = dict(changed_block, materialRole="evidence", location="sota/r4-evidence.md:1",
                              startLine=1, endLine=1, quote=evidence_text.strip(),
                              proposition="缺少可复现证据")
        l2 = self.run_tracker(r2, v2, c2, [evidence_block])
        item2 = l2["items"][-1]
        self.assertEqual(item2["evidenceQuality"], "brief_or_partial")
        self.assertTrue(item2["needsVerification"])
        self.assertEqual(item2["history"][-1]["materialProblem"], "material_not_inlined")
        # 派发后同路径替换内联材料同样降级为待核实
        self.set_report(text)
        r3, v3, c3 = self.make_full_round("r4-3", context_files=[self.report_rel, "sota/r4-evidence.md"])
        (self.wd / "sota" / "r4-evidence.md").write_text("条款 C-09 派发后被改写。\n", encoding="utf-8")
        replaced = dict(evidence_block, quote="条款 C-09 派发后被改写。")
        l3 = self.run_tracker(r3, v3, c3, [replaced])
        item3 = l3["items"][-1]
        self.assertEqual(item3["evidenceQuality"], "brief_or_partial")
        self.assertEqual(item3["history"][-1]["materialProblem"], "material_version_mismatch")
        # HOME 相对路径且实际进入派发提示：内联证据可通过 StrongBlockerTracker 核验
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        self.set_report(text)
        (self.wd / "sota" / "r4-evidence.md").write_text(evidence_text, encoding="utf-8")
        r4, v4, c4 = self.make_full_round("r4-4", context_files=[self.report_rel, "sota/r4-evidence.md"])
        args4 = json.loads((self.wd / "runs" / "r4-4" / "plan" / "args.json").read_text(encoding="utf-8"))
        first_arg = args4.index("--context-file")
        evidence_arg = args4[args4.index("--context-file", first_arg + 1) + 1]
        self.assertEqual(evidence_arg, f"{self.wd.relative_to(self.home)}/sota/r4-evidence.md")
        l4 = self.run_tracker(r4, v4, c4, [evidence_block])
        self.assertEqual(l4["items"][-1]["evidenceQuality"], "verified")
        self.assertIsNone(l4["items"][-1]["history"][-1]["materialProblem"])
        # 绝对路径内联材料同样通过核验
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        r5, v5, c5 = self.make_full_round("r4-5", context_files=[self.report_rel, "sota/r4-evidence.md"],
                                          absolute_context=True)
        args5 = json.loads((self.wd / "runs" / "r4-5" / "plan" / "args.json").read_text(encoding="utf-8"))
        first_arg5 = args5.index("--context-file")
        self.assertTrue(args5[args5.index("--context-file", first_arg5 + 1) + 1].startswith(str(self.wd)))
        l5 = self.run_tracker(r5, v5, c5, [evidence_block])
        self.assertEqual(l5["items"][-1]["evidenceQuality"], "verified")
        # wd 相对路径（非 HOME 基准）不得视为已内联
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        (self.wd / "runs" / "r4-6" / "plan").mkdir(parents=True, exist_ok=True)
        (self.wd / "runs" / "r4-6" / "plan" / "args.json").write_text(
            json.dumps(["合成议题", "--context-file", "sota/r4-evidence.md"], ensure_ascii=False),
            encoding="utf-8")
        r6, v6, c6 = self.make_full_round("r4-6", context_files=[self.report_rel, "sota/r4-evidence.md"])
        (self.wd / "runs" / "r4-6" / "plan" / "args.json").write_text(
            json.dumps(["合成议题", "--context-file", "sota/r4-evidence.md"], ensure_ascii=False),
            encoding="utf-8")
        worker.record_dispatch_material_snapshot(self.wd, self.topic, "r4", c6.run_id, ("runs", "r4-6"),
                                                 "skeptic", "合成议题\n" + evidence_text)
        l6 = self.run_tracker(r6, v6, c6, [evidence_block])
        self.assertEqual(l6["items"][-1]["evidenceQuality"], "brief_or_partial")
        self.assertEqual(l6["items"][-1]["history"][-1]["materialProblem"], "material_not_inlined")
        # 缺失 plan/args.json 时无法证明实际内联，拒绝为 material_not_inlined
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        r7, v7, c7 = self.make_full_round("r4-7", context_files=[self.report_rel, "sota/r4-evidence.md"])
        (self.wd / "runs" / "r4-7" / "plan" / "args.json").unlink()
        worker.record_dispatch_material_snapshot(self.wd, self.topic, "r4", c7.run_id, ("runs", "r4-7"),
                                                 "skeptic", "合成议题\n" + evidence_text)
        l7 = self.run_tracker(r7, v7, c7, [evidence_block])
        self.assertEqual(l7["items"][-1]["evidenceQuality"], "brief_or_partial")
        self.assertEqual(l7["items"][-1]["history"][-1]["materialProblem"], "material_not_inlined")

    def test_dispatch_request_only_binds_material_actually_in_prompt(self):
        evidence_text = "条款 C-09 证据摘要。\n"
        (self.wd / "sota").mkdir(parents=True, exist_ok=True)
        (self.wd / "sota" / "r4-evidence.md").write_text(evidence_text, encoding="utf-8")
        archive = self.wd / "runs" / "r4-1"
        (archive / "plan").mkdir(parents=True, exist_ok=True)
        rel_home = f"{self.wd.relative_to(self.home)}/sota/r4-evidence.md"
        (archive / "plan" / "args.json").write_text(
            json.dumps(["合成议题", "--context-file", rel_home], ensure_ascii=False), encoding="utf-8")
        route = {"id": "route-test", "version": "1", "endpoint": "https://example.invalid",
                 "originVendor": "vendor", "modelFamily": "family",
                 "models": {"seat-model": {"upstreamModel": "actual-model"}}}
        def rows():
            return [
                {"id": "primary-chair", "model": "seat-model", "routeId": "route-test",
                 "routeRevision": "1", "responsibility": "主持", "effort": "high"},
                {"id": "skeptic", "model": "seat-model", "routeId": "route-test",
                 "routeRevision": "1", "responsibility": "质疑", "effort": "high"},
                {"id": "verifier", "model": "seat-model", "routeId": "route-test",
                 "routeRevision": "1", "responsibility": "核验", "effort": "high"},
            ]
        class FakeProxy:
            base_url = "http://127.0.0.1:1"
            def __init__(self):
                self.lock = threading.RLock()
                self.tokens = {}
            def issue_token(self, topic_pid, generation, lease_token, stage, attempt, round_num,
                            seat, model, route_arg, ttl=7200, call_id=None, request_timeout=120):
                token = "tok-" + call_id
                upstream = ((route_arg.get("models") or {}).get(model) or {}).get("upstreamModel") or model
                if upstream == "*":
                    upstream = model
                canonical = f"{route_arg.get('originVendor', 'vendor')}:{route_arg.get('modelFamily', 'family')}"
                item = {
                    "requestSequence": 1, "status": 200, "modelVerified": True,
                    "actualModel": upstream, "expectedModel": upstream,
                    "callId": call_id, "topicPublicId": topic_pid, "generation": generation,
                    "leaseToken": lease_token, "stage": stage, "attempt": attempt,
                    "round": str(round_num), "seat": seat, "canonicalOriginKey": canonical,
                    "routeId": route_arg["id"],
                    "routeRevision": str(route_arg.get("version") or "1"),
                    "endpoint": route_arg["endpoint"], "requestModel": model,
                }
                self.tokens[token] = {
                    "token": token, "topicPublicId": topic_pid, "generation": generation,
                    "leaseToken": lease_token, "stage": stage, "attempt": attempt,
                    "round": str(round_num), "seat": seat, "model": model, "route": route_arg,
                    "canonicalOriginKey": canonical, "callId": call_id,
                    "requestTimeout": request_timeout, "evidence": [item],
                    "messageRequests": 1, "pendingMessages": 0,
                    "issuedAt": time.time(), "expiresAt": time.time() + 3600, "revoked": False,
                }
                return token
        def make_control(stage="r4", attempt=1):
            runner = SimpleNamespace(topic=self.topic, generation=1, lease_token="lease",
                                     cancel=threading.Event(), model_config={}, proxy=FakeProxy(),
                                     get_route_by_id=lambda _rid: route, report=lambda *a, **k: None)
            with patch.object(worker, "configured_seats", return_value={"seats": rows()}), \
                    patch.object(worker, "compatible_council_seats",
                                 return_value=["primary-chair", "skeptic", "verifier"]):
                cd = worker.CouncilDispatch(runner, self.wd, stage, attempt)
            cd.project_env = {}
            return cd
        def fake_agent(*_args, **_kwargs):
            return subprocess.CompletedProcess([], 0, json.dumps({
                "type": "result", "is_error": False, "result": "VERDICT: APPROVE",
                "usage": {"input_tokens": 1, "output_tokens": 1}}), "")
        def dispatch(cd, sid, phase, prompt):
            with patch.object(worker, "seat_isolation_available", return_value=True), \
                    patch.object(worker, "load_route_secret", return_value="secret"), \
                    patch.object(worker, "claude_route_runtime", return_value=("seat-model", {})), \
                    patch.object(worker, "run_agent", side_effect=fake_agent):
                cd.request("dispatch", {"archive": str(archive), "seat": sid,
                                        "phase": phase, "prompt": prompt})
        cd = make_control()
        run_id = cd.run_id
        # 首条被拒派发（乱序 cross-critique）不得写入空快照并锁死后续合法派发
        with self.assertRaises(ValueError):
            dispatch(cd, "skeptic", "cross-critique", "合成议题\n" + evidence_text)
        self.assertIsNone(worker.load_material_snapshot(
            self.topic, "r4", run_id=run_id, archive_root=("runs", "r4-1"), seat_id="skeptic"))
        # primary-chair 提示含材料，skeptic 提示遗漏：按席位绑定，不得把 skeptic 未收到的材料判为内联
        dispatch(cd, "primary-chair", "independent-advice", "合成议题\n" + evidence_text)
        dispatch(cd, "skeptic", "independent-advice", "合成议题\n未附材料")
        chair_binding = worker.load_material_snapshot(
            self.topic, "r4", run_id=run_id, archive_root=("runs", "r4-1"), seat_id="primary-chair")
        skeptic_binding = worker.load_material_snapshot(
            self.topic, "r4", run_id=run_id, archive_root=("runs", "r4-1"), seat_id="skeptic")
        self.assertIn("sota/r4-evidence.md", chair_binding["materials"])
        self.assertNotIn("sota/r4-evidence.md", skeptic_binding["materials"])
        block = {"materialRole": "evidence", "location": "sota/r4-evidence.md:1"}
        self.assertEqual(worker._read_blocking_material(
            self.wd, "r4", {}, block, "evidence", binding=skeptic_binding)[3], "material_not_inlined")
        # 反向顺序：primary-chair 遗漏但 skeptic 实际收到，按席位绑定 skeptic 材料仍可核验
        archive2 = self.wd / "runs" / "r4-2"
        (archive2 / "plan").mkdir(parents=True, exist_ok=True)
        (archive2 / "plan" / "args.json").write_text(json.dumps(
            ["合成议题", "--context-file", rel_home], ensure_ascii=False), encoding="utf-8")
        cd2 = make_control(attempt=2)
        run_id2 = cd2.run_id
        with patch.object(worker, "seat_isolation_available", return_value=True), \
                patch.object(worker, "load_route_secret", return_value="secret"), \
                patch.object(worker, "claude_route_runtime", return_value=("seat-model", {})), \
                patch.object(worker, "run_agent", side_effect=fake_agent):
            cd2.request("dispatch", {"archive": str(archive2), "seat": "primary-chair",
                                     "phase": "independent-advice", "prompt": "合成议题\n未附材料"})
            cd2.request("dispatch", {"archive": str(archive2), "seat": "skeptic",
                                     "phase": "independent-advice", "prompt": "合成议题\n" + evidence_text})
        skeptic_binding2 = worker.load_material_snapshot(
            self.topic, "r4", run_id=run_id2, archive_root=("runs", "r4-2"), seat_id="skeptic")
        self.assertIn("sota/r4-evidence.md", skeptic_binding2["materials"])
        rel, text, _sha, problem = worker._read_blocking_material(
            self.wd, "r4", {}, block, "evidence", binding=skeptic_binding2)
        self.assertEqual((rel, problem), ("sota/r4-evidence.md", None))
        self.assertIn("条款 C-09", text)
        # 席位间磁盘材料版本漂移：移除所有席位绑定
        archive3 = self.wd / "runs" / "r4-3"
        (archive3 / "plan").mkdir(parents=True, exist_ok=True)
        (archive3 / "plan" / "args.json").write_text(json.dumps(
            ["合成议题", "--context-file", rel_home], ensure_ascii=False), encoding="utf-8")
        cd3 = make_control(attempt=3)
        run_id3 = cd3.run_id
        with patch.object(worker, "seat_isolation_available", return_value=True), \
                patch.object(worker, "load_route_secret", return_value="secret"), \
                patch.object(worker, "claude_route_runtime", return_value=("seat-model", {})), \
                patch.object(worker, "run_agent", side_effect=fake_agent):
            cd3.request("dispatch", {"archive": str(archive3), "seat": "primary-chair",
                                     "phase": "independent-advice", "prompt": "合成议题\n" + evidence_text})
            (self.wd / "sota" / "r4-evidence.md").write_text("漂移后的新证据。\n", encoding="utf-8")
            cd3.request("dispatch", {"archive": str(archive3), "seat": "skeptic",
                                     "phase": "independent-advice", "prompt": "合成议题\n漂移后的新证据。\n"})
            # 漂移后即使文件再次变化/恢复，后续席位也不得重新绑定该路径
            (self.wd / "sota" / "r4-evidence.md").write_text("再次写入的新版本。\n", encoding="utf-8")
            cd3.request("dispatch", {"archive": str(archive3), "seat": "verifier",
                                     "phase": "independent-advice", "prompt": "合成议题\n再次写入的新版本。\n"})
        for seat in ("primary-chair", "skeptic", "verifier"):
            binding = worker.load_material_snapshot(
                self.topic, "r4", run_id=run_id3, archive_root=("runs", "r4-3"), seat_id=seat)
            self.assertNotIn("sota/r4-evidence.md", binding["materials"])
        # wd 相对参数路径与绝对路径规则保持
        archive_wd = self.wd / "runs" / "r4-4"
        (archive_wd / "plan").mkdir(parents=True, exist_ok=True)
        (archive_wd / "plan" / "args.json").write_text(
            json.dumps(["合成议题", "--context-file", "sota/r4-evidence.md"], ensure_ascii=False),
            encoding="utf-8")
        (self.wd / "sota" / "r4-evidence.md").write_text(evidence_text, encoding="utf-8")
        cd4 = make_control(attempt=4)
        with patch.object(worker, "seat_isolation_available", return_value=True), \
                patch.object(worker, "load_route_secret", return_value="secret"), \
                patch.object(worker, "claude_route_runtime", return_value=("seat-model", {})), \
                patch.object(worker, "run_agent", side_effect=fake_agent):
            cd4.request("dispatch", {"archive": str(archive_wd), "seat": "skeptic",
                                     "phase": "independent-advice", "prompt": "合成议题\n" + evidence_text})
        binding_wd = worker.load_material_snapshot(
            self.topic, "r4", run_id=cd4.run_id, archive_root=("runs", "r4-4"), seat_id="skeptic")
        self.assertNotIn("sota/r4-evidence.md", binding_wd["materials"])

    def test_dispatch_snapshot_gates_revision_count_closure_and_reopen(self):
        materials = {"r4-brief.md": "旧简报\n", "r4-body.md": "旧正文\n", "r4-evidence.md": "旧证据\n"}
        for name, content in materials.items():
            (self.wd / "sota" / name).write_text(content, encoding="utf-8")
        self.set_report(self.fx["report"]["text"])
        r1, v1, c1 = self.make_full_round("r4-1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        # 仅派发后改写非引用材料：实际送审内容未变，不得计次
        r2, v2, c2 = self.make_full_round("r4-2")
        (self.wd / "sota" / "r4-brief.md").write_text("派发后改写简报\n", encoding="utf-8")
        l2 = self.run_tracker(r2, v2, c2, [dict(self.fx["blockingVerified"], continuation_id=bid)])
        self.assertEqual(l2["items"][0]["linkStatus"], "continued")
        self.assertEqual(l2["items"][0]["autoFailures"], 0)
        self.assertEqual(l2["items"][0]["consecutiveFailures"], 0)
        self.assertFalse(l2["items"][0]["history"][-1]["revisionBasis"]["reportChanged"])
        # 显式闭环：仅改写未送审变化的材料不构成有效修订，保持 OPEN
        for name, content in materials.items():
            (self.wd / "sota" / name).write_text(content, encoding="utf-8")
        machine_line = f"BLOCKER_RESOLVED: {bid}"
        seat_text = f"## 复核\n\n{machine_line}\n\nVERDICT: REVISE\n"
        r3, v3, c3 = self.make_full_round("r4-3", seat_text=seat_text)
        (self.wd / "sota" / "r4-brief.md").write_text("派发后改写简报\n", encoding="utf-8")
        l3 = self.run_tracker(r3, v3, c3, [])
        self.assertEqual(l3["items"][0]["currentStatus"], "OPEN")
        self.assertEqual(l3["items"][0]["closureStatus"], "invalid_closure_binding")
        # 先以可信 APPROVE 闭环，再仅改写非引用材料尝试重开：不构成新证据
        for name, content in materials.items():
            (self.wd / "sota" / name).write_text(content, encoding="utf-8")
        approve = {
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") for s in self.fx["verdict"]["seat_verdicts"]],
        }
        r4, v4, c4 = self.make_full_round("r4-4", verdict_extra=approve,
                                          seat_text="## 复核\n\nVERDICT: APPROVE\n")
        l4 = self.run_tracker(r4, v4, c4, [])
        self.assertEqual(l4["items"][0]["currentStatus"], "RESOLVED")
        r5, v5, c5 = self.make_full_round("r4-5")
        (self.wd / "sota" / "r4-brief.md").write_text("派发后改写简报\n", encoding="utf-8")
        l5 = self.run_tracker(r5, v5, c5, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                reopen_reason="new_evidence")])
        self.assertEqual(l5["items"][0]["currentStatus"], "RESOLVED")
        self.assertEqual(l5["items"][0]["reopenCount"], 0)
        self.assertEqual(l5["items"][-1]["linkStatus"], "conflict")
        self.assertEqual(l5["items"][-1]["conflictReason"], "missing_new_evidence")

    def test_full_line_claim_replacement_with_or_without_anchor_is_conflict(self):
        original = "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80%。\n"
        replaced = "# 合成报告\n## 条款\n条款 C-03 最大允许阈值为 95%。\n"
        for label, anchored in (("with_anchor", True), ("without_anchor", False)):
            with self.subTest(case=label):
                worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
                self.set_report(original)
                approve = {
                    "strong_objections": [], "passable": True, "not_passable_reasons": [],
                    "seat_verdicts": [dict(s, final="APPROVE") for s in self.fx["verdict"]["seat_verdicts"]],
                }
                def full_block(quote, **extra):
                    block = {
                        "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                        "materialRole": "report", "startLine": 3, "endLine": 3, "quote": quote,
                        "proposition": "阈值设置需复核", "scope": "适用范围：合成产品生产部署",
                        "target_object": "条款 C-03" if anchored else "阈值",
                        "claim_dimension": "threshold_spec", **extra,
                    }
                    if anchored:
                        block["claim_anchor_id"] = "C-03"
                    return block
                r1, v1, c1 = self.make_full_round(f"r4-a-{label}")
                l1 = self.run_tracker(r1, v1, c1, [full_block("条款 C-03 默认阈值为 80%。")])
                bid = l1["items"][0]["blockerId"]
                self.assertEqual(l1["items"][0]["evidenceQuality"], "verified")
                before = copy.deepcopy(l1["items"][0]["history"])
                self.set_report(replaced)
                r2, v2, c2 = self.make_full_round(f"r4-b-{label}")
                l2 = self.run_tracker(r2, v2, c2, [full_block("条款 C-03 最大允许阈值为 95%。",
                                                              continuation_id=bid)])
                self.assertEqual(l2["items"][0]["history"], before)
                self.assertEqual(l2["items"][-1]["linkStatus"], "conflict")
                self.assertEqual(l2["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")
                r3, v3, c3 = self.make_full_round(f"r4-c-{label}", verdict_extra=approve,
                                                  seat_text="## 复核\n\nVERDICT: APPROVE\n")
                l3 = self.run_tracker(r3, v3, c3, [])
                self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED")
                self.set_report(replaced + "\n新增证据。\n")
                r4, v4, c4 = self.make_full_round(f"r4-d-{label}")
                l4 = self.run_tracker(r4, v4, c4, [full_block("条款 C-03 最大允许阈值为 95%。",
                                                              continuation_id=bid,
                                                              reopen_reason="new_evidence")])
                self.assertEqual(l4["items"][0]["currentStatus"], "RESOLVED")
                self.assertEqual(l4["items"][0]["reopenCount"], 0)
                self.assertEqual(l4["items"][-1]["linkStatus"], "conflict")
                self.assertEqual(l4["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor")

    def test_long_public_prefix_and_same_anchor_do_not_prove_claim_lineage(self):
        long_parent = "# 合成报告\n## 条款\n条款 C-03 合成产品生产环境请求超时默认阈值为 80%。\n"
        long_new = "# 合成报告\n## 条款\n条款 C-03 合成产品生产环境请求超时最大允许阈值为 95%。\n"
        approve = {
            "strong_objections": [], "passable": True, "not_passable_reasons": [],
            "seat_verdicts": [dict(s, final="APPROVE") for s in self.fx["verdict"]["seat_verdicts"]],
        }
        def run_case(label, parent_text, new_text, parent_quote, new_quote, anchor_id,
                     target_object="阈值"):
            worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
            self.set_report(parent_text)
            def item(quote, **extra):
                data = {
                    "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                    "materialRole": "report", "startLine": 3, "endLine": 3, "quote": quote,
                    "proposition": "阈值设置需复核", "scope": "适用范围：合成产品生产部署",
                    "target_object": target_object, "claim_dimension": "threshold_spec", **extra,
                }
                if anchor_id:
                    data["claim_anchor_id"] = anchor_id
                return data
            r1, v1, c1 = self.make_full_round(f"r4-lp1-{label}")
            ledger = self.run_tracker(r1, v1, c1, [item(parent_quote)])
            bid = ledger["items"][0]["blockerId"]
            self.assertEqual(ledger["items"][0]["evidenceQuality"], "verified", label)
            before = copy.deepcopy(ledger["items"][0]["history"])
            self.set_report(new_text)
            r2, v2, c2 = self.make_full_round(f"r4-lp2-{label}")
            l2 = self.run_tracker(
                r2, v2, c2, [item(new_quote, continuation_id=bid)],
                revision_context={"executionMode": "auto", "revisionExecuted": True})
            self.assertEqual(l2["items"][0]["history"], before, label)
            self.assertEqual(l2["items"][0]["autoFailures"], 0, label)
            self.assertEqual(l2["items"][0]["consecutiveFailures"], 0, label)
            self.assertEqual(l2["items"][-1]["linkStatus"], "conflict", label)
            self.assertEqual(l2["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor", label)
            r3, v3, c3 = self.make_full_round(f"r4-lp3-{label}", verdict_extra=approve,
                                              seat_text="## 复核\n\nVERDICT: APPROVE\n")
            l3 = self.run_tracker(r3, v3, c3, [])
            self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED", label)
            self.set_report(new_text + "\n新增证据。\n")
            r4, v4, c4 = self.make_full_round(f"r4-lp4-{label}")
            l4 = self.run_tracker(r4, v4, c4, [item(new_quote, continuation_id=bid,
                                                    reopen_reason="new_evidence")])
            self.assertEqual(l4["items"][0]["currentStatus"], "RESOLVED", label)
            self.assertEqual(l4["items"][0]["reopenCount"], 0, label)
            self.assertEqual(l4["items"][0]["autoFailures"], 0, label)
            self.assertEqual(l4["items"][-1]["linkStatus"], "conflict", label)
            self.assertEqual(l4["items"][-1]["conflictReason"], "disjoint_claim_span_or_anchor", label)
        run_case("long-prefix-anchor", long_parent, long_new,
                 "条款 C-03 合成产品生产环境请求超时默认阈值为 80%。",
                 "条款 C-03 合成产品生产环境请求超时最大允许阈值为 95%。", "C-03")
        run_case("long-prefix-no-anchor", long_parent, long_new,
                 "条款 C-03 合成产品生产环境请求超时默认阈值为 80%。",
                 "条款 C-03 合成产品生产环境请求超时最大允许阈值为 95%。", None)
        same_clause_parent = "# 合成报告\n## 条款\n条款 C-03 阈值：默认 80%。\n"
        same_clause_new = "# 合成报告\n## 条款\n条款 C-03 阈值：上限 95%。\n"
        run_case("same-clause-anchor", same_clause_parent, same_clause_new,
                 "条款 C-03 阈值：默认 80%。", "条款 C-03 阈值：上限 95%。", "C-03")
        short_parent = "# 合成报告\n## 条款\n条款 C-03 0.8\n"
        short_new = "# 合成报告\n## 条款\n条款 C-03 95\n"
        run_case("short-value-anchor", short_parent, short_new,
                 "条款 C-03 0.8", "条款 C-03 95", "C-03", target_object="条款 C-03")
        p95_parent = "# 合成报告\n## 条款\n条款 C-03 请求延迟 P95 阈值为 80 ms。\n"
        p95_new = "# 合成报告\n## 条款\n条款 C-03 请求延迟 P99 阈值为 95 ms。\n"
        run_case("p95-p99-anchor", p95_parent, p95_new,
                 "条款 C-03 请求延迟 P95 阈值为 80 ms。",
                 "条款 C-03 请求延迟 P99 阈值为 95 ms。", "C-03", target_object="请求延迟")
        run_case("p95-p99-no-anchor", p95_parent, p95_new,
                 "条款 C-03 请求延迟 P95 阈值为 80 ms。",
                 "条款 C-03 请求延迟 P99 阈值为 95 ms。", None, target_object="请求延迟")
        run_case("short-quote-anchor", p95_parent, p95_new,
                 "请求延迟", "请求延迟", "C-03", target_object="请求延迟")
        run_case("short-quote-no-anchor", p95_parent, p95_new,
                 "请求延迟", "请求延迟", None, target_object="请求延迟")
        run_case("partial-quote-anchor", p95_parent, p95_new,
                 "请求延迟", "请求延迟 P99", "C-03", target_object="请求延迟")
        run_case("partial-quote-no-anchor", p95_parent, p95_new,
                 "请求延迟", "请求延迟 P99", None, target_object="请求延迟")
        run_case("partial-quote-reverse-anchor", p95_parent, p95_new,
                 "请求延迟 P95", "请求延迟", "C-03", target_object="请求延迟")
        run_case("partial-quote-reverse-no-anchor", p95_parent, p95_new,
                 "请求延迟 P95", "请求延迟", None, target_object="请求延迟")
        extended = ("# 合成报告\n## 条款\n"
                    "条款 C-03 请求延迟 P95 阈值为 80 ms 且请求延迟 P99 阈值为 95 ms。\n")
        run_case("added-claim-partial-anchor", p95_parent, extended,
                 "请求延迟", "请求延迟 P99", "C-03", target_object="请求延迟")
        run_case("added-claim-partial-no-anchor", p95_parent, extended,
                 "请求延迟", "请求延迟 P99", None, target_object="请求延迟")
        run_case("added-claim-short-same-anchor", p95_parent, extended,
                 "请求延迟", "请求延迟", "C-03", target_object="请求延迟")
        run_case("added-claim-short-same-no-anchor", p95_parent, extended,
                 "请求延迟", "请求延迟", None, target_object="请求延迟")
        run_case("added-claim-p95-to-p99-anchor", p95_parent, extended,
                 "请求延迟 P95", "请求延迟 P99", "C-03", target_object="请求延迟")
        # 完整引文扩展同样不得把新增独立论断并入父项
        run_case("full-quote-extension-anchor", p95_parent, extended,
                 "条款 C-03 请求延迟 P95 阈值为 80 ms。",
                 "条款 C-03 请求延迟 P95 阈值为 80 ms 且请求延迟 P99 阈值为 95 ms。",
                 "C-03", target_object="请求延迟")
        run_case("full-quote-extension-no-anchor", p95_parent, extended,
                 "条款 C-03 请求延迟 P95 阈值为 80 ms。",
                 "条款 C-03 请求延迟 P95 阈值为 80 ms 且请求延迟 P99 阈值为 95 ms。",
                 None, target_object="请求延迟")
        # 反向删减：父稿含 P95/P99、父引文为 P99，修订稿删除 P99 后新引文为宽泛短语
        run_case("reverse-deletion-anchor", extended, p95_parent,
                 "请求延迟 P99", "请求延迟", "C-03", target_object="请求延迟")
        # 方案示例：默认阈值全文扩展为“默认阈值 + 最大允许阈值”（逗号/并/和 连接）及反向删减
        default_parent = "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80%。\n"
        default_exts = {
            "comma": "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80%，最大允许阈值为 95%。\n",
            "bing": "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80% 并设定最大允许阈值为 95%。\n",
            "he": "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80% 和最大允许阈值为 95%。\n",
        }
        default_ext_quotes = {
            "comma": "条款 C-03 默认阈值为 80%，最大允许阈值为 95%。",
            "bing": "条款 C-03 默认阈值为 80% 并设定最大允许阈值为 95%。",
            "he": "条款 C-03 默认阈值为 80% 和最大允许阈值为 95%。",
        }
        for kind, ext_text in default_exts.items():
            for anchor in ("C-03", None):
                suffix = "anchor" if anchor else "no-anchor"
                run_case(f"default-ext-{kind}-{suffix}", default_parent, ext_text,
                         "条款 C-03 默认阈值为 80%。", default_ext_quotes[kind],
                         anchor, target_object="阈值")
                run_case(f"default-shrink-{kind}-{suffix}", ext_text, default_parent,
                         default_ext_quotes[kind], "条款 C-03 默认阈值为 80%。",
                         anchor, target_object="阈值")
        nonnumeric_exts = {
            "comma": "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80%，最大允许阈值由管理员配置。\n",
            "bing": "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80% 并设定最大允许阈值规则。\n",
        }
        nonnumeric_quotes = {
            "comma": "条款 C-03 默认阈值为 80%，最大允许阈值由管理员配置。",
            "bing": "条款 C-03 默认阈值为 80% 并设定最大允许阈值规则。",
        }
        for kind, ext_text in nonnumeric_exts.items():
            for anchor in ("C-03", None):
                suffix = "anchor" if anchor else "no-anchor"
                run_case(f"nonnumeric-ext-{kind}-{suffix}", default_parent, ext_text,
                         "条款 C-03 默认阈值为 80%。", nonnumeric_quotes[kind],
                         anchor, target_object="阈值")
                run_case(f"nonnumeric-shrink-{kind}-{suffix}", ext_text, default_parent,
                         nonnumeric_quotes[kind], "条款 C-03 默认阈值为 80%。",
                         anchor, target_object="阈值")
        prefix_ext = "# 合成报告\n## 条款\n条款 C-03 上限由管理员配置，默认阈值为 80%。\n"
        prefix_quote = "条款 C-03 上限由管理员配置，默认阈值为 80%。"
        for anchor in ("C-03", None):
            suffix = "anchor" if anchor else "no-anchor"
            run_case(f"prefix-claim-ext-{suffix}", default_parent, prefix_ext,
                     "条款 C-03 默认阈值为 80%。", prefix_quote,
                     anchor, target_object="阈值")
            run_case(f"prefix-claim-shrink-{suffix}", prefix_ext, default_parent,
                     prefix_quote, "条款 C-03 默认阈值为 80%。",
                     anchor, target_object="阈值")
        mixed_prefix = "# 合成报告\n## 条款\n条款 C-03 在生产环境下，上限由管理员配置，默认阈值为 80%。\n"
        mixed_quote = "条款 C-03 在生产环境下，上限由管理员配置，默认阈值为 80%。"
        for anchor in ("C-03", None):
            suffix = "anchor" if anchor else "no-anchor"
            run_case(f"mixed-prefix-ext-{suffix}", default_parent, mixed_prefix,
                     "条款 C-03 默认阈值为 80%。", mixed_quote,
                     anchor, target_object="阈值")
            run_case(f"mixed-prefix-shrink-{suffix}", mixed_prefix, default_parent,
                     mixed_quote, "条款 C-03 默认阈值为 80%。",
                     anchor, target_object="阈值")
        bing_prefix = "# 合成报告\n## 条款\n条款 C-03 上限由管理员配置并保持默认阈值为 80%。\n"
        bing_quote = "条款 C-03 上限由管理员配置并保持默认阈值为 80%。"
        for anchor in ("C-03", None):
            suffix = "anchor" if anchor else "no-anchor"
            run_case(f"bing-prefix-ext-{suffix}", default_parent, bing_prefix,
                     "条款 C-03 默认阈值为 80%。", bing_quote,
                     anchor, target_object="阈值")
            run_case(f"bing-prefix-shrink-{suffix}", bing_prefix, default_parent,
                     bing_quote, "条款 C-03 默认阈值为 80%。",
                     anchor, target_object="阈值")
        suffix_attack = "# 合成报告\n## 条款\n条款 C-03 默认阈值为 80% 和上限由管理员配置。\n"
        suffix_quote = "条款 C-03 默认阈值为 80% 和上限由管理员配置。"
        for anchor in ("C-03", None):
            suffix = "anchor" if anchor else "no-anchor"
            run_case(f"suffix-claim-ext-{suffix}", default_parent, suffix_attack,
                     "条款 C-03 默认阈值为 80%。", suffix_quote,
                     anchor, target_object="阈值")
            run_case(f"suffix-claim-shrink-{suffix}", suffix_attack, default_parent,
                     suffix_quote, "条款 C-03 默认阈值为 80%。",
                     anchor, target_object="阈值")
        # 对完整引文做双向验证，每次均检查延续和已闭环重开，不允许限定语掩盖另一断言。
        base_quote = "条款 C-03 默认阈值为 80%。"
        variants = (
            "在生产和测试环境下，默认阈值为 80%，超限即熔断",
            "默认阈值为 80%，适用于生产与测试，上限超时熔断",
            "默认阈值为 80%，上限与告警解耦",
            "在生产与测试环境下，默认阈值为 80%，上限超时熔断",
            "默认阈值为 80% 并标注来源并关闭熔断",
            "默认阈值为 80%，适用于生产并关闭熔断",
            "默认阈值为 80% 与超限即熔断",
            "默认阈值为 80%，适用于生产和超限熔断",
            "默认阈值为 80% 并标注来源与关闭熔断",
            "上限超时熔断并在生产环境下，默认阈值为 80%",
        )
        for index, variant in enumerate(variants):
            quote = f"条款 C-03 {variant}。"
            report = default_parent.replace(base_quote, quote)
            for anchor in ("C-03", None):
                label = f"mixed-{index}-{anchor}"
                run_case(label + "-add", default_parent, report, base_quote, quote, anchor)
                run_case(label + "-remove", report, default_parent, quote, base_quote, anchor)
        cn_parent = "# 合成报告\n## 条款\n条款 C-03 请求延迟第95百分位阈值为 80 ms。\n"
        cn_new = "# 合成报告\n## 条款\n条款 C-03 请求延迟第99百分位阈值为 95 ms。\n"
        run_case("cn-percentile-anchor", cn_parent, cn_new,
                 "条款 C-03 请求延迟第95百分位阈值为 80 ms。",
                 "条款 C-03 请求延迟第99百分位阈值为 95 ms。", "C-03", target_object="请求延迟")
        run_case("cn-percentile-no-anchor", cn_parent, cn_new,
                 "条款 C-03 请求延迟第95百分位阈值为 80 ms。",
                 "条款 C-03 请求延迟第99百分位阈值为 95 ms。", None, target_object="请求延迟")
        cn_fenwei_parent = "# 合成报告\n## 条款\n条款 C-03 请求延迟 95 分位阈值为 80 ms。\n"
        cn_fenwei_new = "# 合成报告\n## 条款\n条款 C-03 请求延迟 99 分位阈值为 95 ms。\n"
        run_case("cn-fenwei-anchor", cn_fenwei_parent, cn_fenwei_new,
                 "条款 C-03 请求延迟 95 分位阈值为 80 ms。",
                 "条款 C-03 请求延迟 99 分位阈值为 95 ms。", "C-03", target_object="请求延迟")

    def test_quote_extensions_require_complete_local_qualifiers(self):
        for base, extended in (
            ("默认阈值为 80%", "在生产和测试环境下，默认阈值为 85%"),
            ("默认阈值为 80%", "默认阈值为 80%，适用于生产与测试"),
            ("要求提供证据", "要求提供证据并标注来源并注明版本"),
            ("要求提供证据并标注采集日期", "要求提供证据并标注采集日期与版本"),
        ):
            for old, new in ((base, extended), (extended, base)):
                with self.subTest(old=old, new=new):
                    self.assertTrue(worker._quote_local_edit_compatible(old, new))

    def test_quote_front_qualifier_and_value_revision_continue(self):
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        parent_text = "# 合成报告\n## 证据章节\n条款 C-01 要求提供可复现的一手来源和版本日期。\n"
        new_text = "# 合成报告\n## 证据章节\n生产环境下，条款 C-01 要求提供可复现的一手来源和版本日期。\n"
        self.set_report(parent_text)
        def block(quote, **extra):
            return {
                "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                "materialRole": "report", "startLine": 3, "endLine": 3, "quote": quote,
                "proposition": "来源证据需复核", "scope": "适用范围：合成产品生产部署",
                "target_object": "条款 C-01", "claim_dimension": "fact_evidence",
                "claim_anchor_id": "C-01", **extra,
            }
        r1, v1, c1 = self.make_full_round("r4-fq1")
        l1 = self.run_tracker(r1, v1, c1, [block("条款 C-01 要求提供可复现的一手来源和版本日期。")])
        bid = l1["items"][0]["blockerId"]
        self.set_report(new_text)
        r2, v2, c2 = self.make_full_round("r4-fq2")
        l2 = self.run_tracker(r2, v2, c2, [block("生产环境下，条款 C-01 要求提供可复现的一手来源和版本日期。",
                                                 continuation_id=bid)])
        self.assertEqual(l2["items"][0]["linkStatus"], "continued")
        # 句首加限定并更新数值（主体完整保留）同样可延续
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        self.set_report("# 合成报告\n## 阈值\n默认阈值设为 80%。\n")
        r3, v3, c3 = self.make_full_round("r4-fq3")
        l3 = self.run_tracker(r3, v3, c3, [{
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "默认阈值设为 80%。", "proposition": "默认阈值需复核",
            "scope": "适用范围：合成产品生产部署", "target_object": "阈值",
            "claim_dimension": "threshold_spec",
        }])
        bid3 = l3["items"][0]["blockerId"]
        self.set_report("# 合成报告\n## 阈值\n线上默认阈值设为 85%。\n")
        r4, v4, c4 = self.make_full_round("r4-fq4")
        l4 = self.run_tracker(r4, v4, c4, [{
            "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
            "materialRole": "report", "startLine": 3, "endLine": 3,
            "quote": "线上默认阈值设为 85%。", "proposition": "默认阈值需复核",
            "scope": "适用范围：合成产品生产部署", "target_object": "阈值",
            "claim_dimension": "threshold_spec", "continuation_id": bid3,
        }])
        self.assertEqual(l4["items"][0]["linkStatus"], "continued")

    def test_per_seat_material_binding_drives_revision_count_closure_and_reopen(self):
        def prepare_round(archive, evidence_content, seat_text=None):
            (self.wd / "sota" / "r4-evidence.md").write_text(evidence_content, encoding="utf-8")
            self.set_report(self.fx["report"]["text"])
            r, v, c = self.make_full_round(archive, seat_text=seat_text)
            # 模拟反向派发：primary-chair 未收到证据文件，skeptic 收到该文件
            worker.record_dispatch_material_snapshot(
                self.wd, self.topic, "r4", c.run_id, ("runs", archive), "primary-chair",
                "合成议题\n" + self.fx["report"]["text"])
            return r, v, c
        def evidence_block(quote, **extra):
            return {
                "ordinal": 0, "seatIndex": 1, "seat": "skeptic", "phase": "critiques",
                "materialRole": "evidence", "location": "sota/r4-evidence.md:1",
                "startLine": 1, "endLine": 1, "quote": quote,
                "proposition": "证据需要补充", "scope": "适用范围：合成产品生产部署",
                "target_object": "条款 C-09", "claim_dimension": "fact_evidence", **extra,
            }
        old_ev = "条款 C-09 要求提供可复现证据。\n"
        r1, v1, c1 = prepare_round("r4-seat1", old_ev)
        l1 = self.run_tracker(r1, v1, c1, [evidence_block(old_ev.strip())])
        item = l1["items"][0]
        bid = item["blockerId"]
        self.assertEqual(item["evidenceQuality"], "verified")
        self.assertIn("r4-evidence.md", item["history"][-1]["manuscript"]["r4MaterialsSha256"] or {})
        # 次轮仅更新 skeptic 收到的证据文件，工作稿不变：按阻塞项所属席位计次
        ev2 = "条款 C-09 要求提供可复现证据并标注采集日期。\n"
        r2, v2, c2 = prepare_round("r4-seat2", ev2)
        l2 = self.run_tracker(
            r2, v2, c2, [evidence_block(ev2.strip(), continuation_id=bid)],
            revision_context={"executionMode": "auto", "revisionExecuted": True})
        self.assertEqual(l2["items"][0]["linkStatus"], "continued")
        self.assertEqual(l2["items"][0]["autoFailures"], 1)
        self.assertEqual(l2["items"][0]["consecutiveFailures"], 1)
        # 再次仅更新 skeptic 证据文件：显式机器行可闭环
        ev3 = "条款 C-09 要求提供可复现证据并标注采集日期与版本。\n"
        machine_line = f"BLOCKER_RESOLVED: {bid}"
        r3, v3, c3 = prepare_round("r4-seat3", ev3,
                                   seat_text=f"## 复核\n\n{machine_line}\n\nVERDICT: REVISE\n")
        l3 = self.run_tracker(r3, v3, c3, [])
        self.assertEqual(l3["items"][0]["currentStatus"], "RESOLVED")
        # 已闭环后仅更新 skeptic 证据文件：带新证据可重开
        ev4 = "条款 C-09 要求提供可复现证据并标注采集日期、版本与责任方。\n"
        r4, v4, c4 = prepare_round("r4-seat4", ev4)
        l4 = self.run_tracker(r4, v4, c4, [evidence_block(ev4.strip(), continuation_id=bid,
                                                          reopen_reason="new_evidence")])
        self.assertEqual(l4["items"][0]["currentStatus"], "REOPENED")
        self.assertEqual(l4["items"][0]["reopenCount"], 1)
        self.assertEqual(l4["items"][0]["lastReopenReason"], "new_evidence")

    def test_missing_trusted_material_binding_never_falls_back_to_live_workspace(self):
        self.set_report(self.fx["report"]["text"])
        r1, v1, c1 = self.make_full_round("r4-mb1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        # 模拟私有材料快照目录写盘失败/丢失，同时工作区稿件被改写
        worker._private_state_path("material-snapshots", self.topic).unlink(missing_ok=True)
        self.set_report(self.fx["report"]["revisedText"])
        machine_line = f"BLOCKER_RESOLVED: {bid}"
        seat_text = f"## 复核\n\n{machine_line}\n\nVERDICT: REVISE\n"
        r2, v2, c2 = self.make_full_round("r4-mb2", seat_text=seat_text)
        worker._private_state_path("material-snapshots", self.topic).unlink(missing_ok=True)
        l2 = self.run_tracker(r2, v2, c2, [])
        self.assertEqual(l2["items"][0]["currentStatus"], "OPEN")
        self.assertEqual(l2["items"][0]["closureStatus"], "invalid_closure_binding")

    def test_revision_execution_survives_restart_for_auto_and_manual_counting(self):
        for mode, field in (("auto", "autoFailures"), ("manual_recovery", "manualFailures")):
            worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
            self.set_report(self.fx["report"]["text"])
            guidance = ({"id": 7, "mode": "manual", "source": "auto-continuation", "autoResumeId": 5, "autoNo": 1}
                        if mode == "manual_recovery" else {"id": 6, "mode": "auto", "autoNo": 1})
            topic = {**self.topic, "autoR4": {
                "version": 1, "startEventId": 11, "originResumeEventId": 5,
                "dispatchResumeEventId": guidance["id"], "autoNo": 1, "executionMode": mode},
                "resumeGuidance": guidance, "queuedAt": "2026-12-29T00:00:00.000Z"}
            r1, v1, c1 = self.make_full_round("r4-p1")
            ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
            bid = ledger["items"][0]["blockerId"]
            self.set_report(self.fx["report"]["revisedText"])
            self.mark_done(worker.RESUME_REVISION, self.report_rel)
            marker = self.state / f"r4-resume-{hashlib.sha256(worker._topic_key(topic).encode()).hexdigest()}.json"
            marker.write_text(str(guidance["id"]), encoding="utf-8")
            w = self.bare_worker(topic=topic)
            w._record_stage_execution(self.wd, worker.RESUME_REVISION,
                                      {"status": "done", "report_file": self.report_rel})
            self.assertTrue(worker.stage_execution_state_path(topic).is_file())
            # 重启后的新进程实例仅从私有状态恢复执行记录（核对准备标记与修订摘要）
            w2 = self.bare_worker(topic=topic)
            w2.restore_stage_executions(topic, wd=self.wd)
            self.assertIn(worker.RESUME_REVISION, w2._stage_executions)
            context = {**(worker.r4_cycle_identity(topic) or {}),
                       "stageExecutions": dict(w2._stage_executions),
                       "completedStages": sorted(w2._completed_stages_this_run),
                       "guidanceId": guidance["id"], "queuedAt": topic["queuedAt"]}
            revised_quote = "条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。"
            r2, v2, c2 = self.make_full_round("r4-p2")
            l2 = self.run_tracker(r2, v2, c2, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                    quote=revised_quote)],
                                  revision_context=context)
            self.assertEqual(l2["items"][0]["linkStatus"], "continued")
            self.assertEqual(l2["items"][0][field], 1, mode)
            self.assertEqual(l2["items"][0]["consecutiveFailures"], 1, mode)
        # 仅有旧 done 文件、没有实际执行记录时不计次
        worker.strong_blocker_ledger_path(self.topic).unlink(missing_ok=True)
        self.set_report(self.fx["report"]["text"])
        r3, v3, c3 = self.make_full_round("r4-old-1")
        l3 = self.run_tracker(r3, v3, c3, [self.fx["blockingVerified"]])
        bid3 = l3["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        w3 = self.bare_worker(topic={"id": 9, "publicId": "other", "autoR4": {
            "version": 1, "startEventId": 11, "originResumeEventId": 5,
            "dispatchResumeEventId": 5, "autoNo": 1, "executionMode": "auto"}})
        w3.topic["autoR4"]["startEventId"] = 99
        context3 = {**worker.r4_cycle_identity(w3.topic), "stageExecutions": {}, "completedStages": []}
        r4, v4, c4 = self.make_full_round("r4-old-2")
        l4 = self.run_tracker(r4, v4, c4, [dict(self.fx["blockingVerified"], continuation_id=bid3,
                                                quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。")],
                              revision_context=context3)
        self.assertEqual(l4["items"][0]["autoFailures"], 0)

    def test_standard_revision_restart_counts_and_resume_sidecar_restores(self):
        r1, v1, c1 = self.make_full_round("r2-1", stage="r2")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]], stage="r2")
        bid = ledger["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done("rev2", self.report_rel)
        w = self.bare_worker(topic=self.topic)
        w._record_stage_execution(self.wd, "rev2", {"status": "done", "report_file": self.report_rel})
        w2 = self.bare_worker(topic=self.topic)
        w2.restore_stage_executions(self.topic)
        self.assertIn("rev2", w2._stage_executions)
        context = {"stageExecutions": dict(w2._stage_executions),
                   "completedStages": sorted(w2._completed_stages_this_run)}
        r2, v2, c2 = self.make_full_round("r3-1", stage="r3")
        l2 = self.run_tracker(r2, v2, c2, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                quote="条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。")],
                              stage="r3", revision_context=context)
        self.assertEqual(l2["items"][0]["standardFailures"], 1)
        self.assertEqual(l2["items"][0]["consecutiveFailures"], 1)
        # resume-r4 准备标记 + 私有执行摘要可在重启后重建唯一修订依据
        topic = {**self.topic, "autoR4": {
            "version": 1, "startEventId": 21, "originResumeEventId": 15,
            "dispatchResumeEventId": 15, "autoNo": 1, "executionMode": "auto"}}
        for name in ("r4-body.md", "r4-evidence.md", "r4-brief.md"):
            (self.wd / "sota" / name).write_text("材料\n", encoding="utf-8")
        self.mark_done("rev3", self.report_rel)
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        w3 = self.bare_worker(topic=topic)
        w3._record_stage_execution(self.wd, worker.RESUME_REVISION,
                                   {"status": "done", "report_file": self.report_rel})
        marker = self.state / f"r4-resume-{hashlib.sha256(worker._topic_key(topic).encode()).hexdigest()}.json"
        marker.write_text("7", encoding="utf-8")
        record = w3._stage_executions[worker.RESUME_REVISION]
        worker._write_private_json_atomic(w3._r4_resume_sidecar(marker), {
            "version": 1, "topicKey": worker._topic_key(topic), "guidanceId": 7, "execution": record})
        w4 = self.bare_worker(topic=topic)
        w4.prepare_r4_resume(self.wd, {"revise": True, "id": 7})
        self.assertIn(worker.RESUME_REVISION, w4._stage_executions)
        self.assertEqual(w4._stage_executions[worker.RESUME_REVISION]["reportSha256"],
                         record["reportSha256"])

    def test_cycle_result_requires_explicit_acceptance_and_unconfirmed_replays(self):
        topic = {"id": 21, "publicId": "cycle", "autoR4": {
            "version": 1, "startEventId": 100, "originResumeEventId": 50,
            "dispatchResumeEventId": 60, "autoNo": 1, "executionMode": "auto"}}
        w = self.bare_worker(topic=topic)
        w.r4_cycle = worker.r4_cycle_identity(topic)
        w.generation, w.lease_token = 1, "lease"
        for response in (
            {"active": True},
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1}},
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1, "r4CycleResult": {"accepted": False}}},
            {"active": True, "trackingVersion": 2, "tracking": {"version": 2, "r4CycleResult": {"accepted": True}}},
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1,
             "r4CycleResult": {"accepted": True, "startEventId": 999, "originResumeEventId": 50,
                               "dispatchResumeEventId": 60, "autoNo": 1, "executionMode": "auto"}}},
            # 仅有 accepted=true 而缺少完整批次身份不得清待补报
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1,
             "r4CycleResult": {"accepted": True}}},
            # 派发事件不匹配
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1,
             "r4CycleResult": {"accepted": True, "startEventId": 100, "originResumeEventId": 50,
                               "dispatchResumeEventId": 61, "autoNo": 1, "executionMode": "auto"}}},
            # 人工恢复模式与自动批次不匹配
            {"active": True, "trackingVersion": 1, "tracking": {"version": 1,
             "r4CycleResult": {"accepted": True, "startEventId": 100, "originResumeEventId": 50,
                               "dispatchResumeEventId": 60, "autoNo": 1,
                               "executionMode": "manual_recovery"}}},
        ):
            with patch.object(worker, "api", return_value=response):
                w.report_r4_cycle_result("passed", "passed", "run-1", "a" * 64)
            self.assertIsNotNone(w._r4_pending_cycle, response)
            self.assertIsNone(w._r4_cycle_reported, response)
        # 终审失败必须携带未确认的原始有效结果；完成时不得把未确认结果标为已确认
        fail_extra = w._terminal_callback_extra(include_cycle=True, consume=False)
        self.assertEqual(fail_extra["r4CycleResult"]["r4Outcome"], "passed")
        w._r4_pending_cycle = worker.build_r4_cycle_result(
            w.r4_cycle, "passed", "passed", "run-1", "a" * 64, None)
        w._r4_cycle_reported = None
        complete_extra = w._terminal_callback_extra(include_cycle=False, complete=True, consume=False)
        self.assertEqual(complete_extra["r4CycleResult"]["r4Outcome"], "passed")
        self.assertFalse(complete_extra["r4FinalConfirmation"]["confirmed"])
        self.assertEqual(complete_extra["r4FinalConfirmation"]["r4Outcome"], "unknown")
        with patch.object(worker, "api", return_value={
                "active": True, "trackingVersion": 1,
                "tracking": {"version": 1, "r4CycleResult": {
                    "accepted": True, "startEventId": 100, "originResumeEventId": 50,
                    "dispatchResumeEventId": 60, "autoNo": 1, "executionMode": "auto"}}}):
            w.report_r4_cycle_result("passed", "passed", "run-1", "a" * 64)
        self.assertEqual(w._r4_cycle_reported["outcome"], "passed")
        self.assertIsNone(w._r4_pending_cycle)
        accepted_extra = w._terminal_callback_extra(include_cycle=False, complete=True)
        self.assertTrue(accepted_extra["r4FinalConfirmation"]["confirmed"])
        self.assertEqual(accepted_extra["r4FinalConfirmation"]["r4Outcome"], "passed")
        # 未传 payload 时不得跳过完整批次身份核对
        full_ack = {"active": True, "trackingVersion": 1,
                    "tracking": {"version": 1, "r4CycleResult": {
                        "accepted": True, "startEventId": 100, "originResumeEventId": 50,
                        "dispatchResumeEventId": 60, "autoNo": 1, "executionMode": "auto"}}}
        self.assertTrue(worker.r4_cycle_result_ack_accepted(full_ack, w._r4_pending_cycle or {
            "startEventId": 100, "originResumeEventId": 50, "dispatchResumeEventId": 60,
            "autoNo": 1, "executionMode": "auto"}))
        self.assertFalse(worker.r4_cycle_result_ack_accepted(full_ack, None))

    def _blocked_auto_setup(self):
        p2 = json.loads(AUTO_FIXTURE.read_text(encoding="utf-8"))["frozenConfig"]
        topic = {**self.topic, "kind": "discussion", "resubmits": 0, "modelConfig": p2,
                 "maintenanceGeneration": 1, "autoR4": {
                     "version": 1, "startEventId": 41, "originResumeEventId": 30,
                     "dispatchResumeEventId": 35, "autoNo": 1, "executionMode": "auto",
                     "resumeEventId": None, "configDigest": "b" * 64, "source": "first", "canSubmit": True}}
        result, verdict, control = self.make_full_round()
        blocking = dict(self.fx["blockingVerified"])
        result_body = {"status": "done", "archive_dir": "runs/r4-1", "report_file": self.report_rel,
                       "blocking": [blocking]}
        w = self.bare_worker(model_config=p2, topic=topic)
        w.council_dispatch = control
        w.check_review(self.wd, "r4", result_body)
        (self.wd / "sota" / "stages" / "r4.json").write_text(
            json.dumps(result_body, ensure_ascii=False), encoding="utf-8")
        w.save_council_checkpoint(self.wd, "r4", w.trusted_verdicts["r4"])
        for stage, data in (
            ("r1", {"status": "done"}), ("draft", {"status": "done", "report_file": self.report_rel}),
            ("r2", {"status": "done"}), ("rev2", {"status": "done", "report_file": self.report_rel}),
            ("r3", {"status": "done"}),
            ("rev3", {"status": "done", "report_file": self.report_rel, "need_next_round": True}),
        ):
            (self.wd / "sota" / "stages" / f"{stage}.json").write_text(
                json.dumps(data), encoding="utf-8")
        w_pre = self.bare_worker(model_config=p2, topic=topic)
        prior_verdict = {"complete": True, "collected_only": False, "required_delivery_met": True,
                         "depth": "standard", "quorum_met": True, "strong_objections": [],
                         "strong_unparsed": [], "seat_verdicts": [], "seat_origin_proofs": []}
        for prior_stage in ("r1", "r2", "r3"):
            w_pre.save_council_checkpoint(self.wd, prior_stage, prior_verdict)
        worker.save_review_quorum(topic, {"r2": True, "r3": True, "r4": True})
        return topic, p2

    def test_non_candidate_gate_block_freezes_tracking_extra_across_reclaim(self):
        topic, p2 = self._blocked_auto_setup()
        topic = {**topic, "queuedAt": "2026-12-31T01:00:00Z",
                 "resumeGuidance": {"id": 33, "mode": "manual", "stage": "r4", "revise": True,
                                    "review": {"stage": "r4", "substantive": True, "issues": ["旧阻塞"]}}}
        topic["autoR4"] = {**topic["autoR4"], "canSubmit": False}
        first_bodies = []
        def run_once(generation, lease, outcome):
            w = self.bare_worker(model_config=p2, topic=topic)
            w.generation, w.lease_token = generation, lease
            def behavior(method, path, payload=None, **kw):
                if outcome == "ok":
                    return {"ok": True}
                raise worker.ApiError(f"HTTP {outcome}", status=outcome)
            with patch.object(worker, "api", side_effect=behavior), \
                    patch.object(worker, "api_retry",
                                 side_effect=lambda m, p, b=None, **k: (first_bodies.append(b), behavior(m, p, b))[1]), \
                    patch.object(worker, "seat_isolation_available", return_value=True):
                w.run_topic(topic, generation=generation, lease_token=lease)
        run_once(1, "l1", 500)
        self.assertEqual(len(first_bodies), 1)
        body = first_bodies[0]
        self.assertNotIn("r4Attempt", body, "非候选门禁阻断不得携带自动续修申请")
        self.assertIn("r4CycleResult", body)
        self.assertEqual(body["r4CycleResult"]["r4Outcome"], "blocked")
        self.assertIn("strongBlockersSync", body)
        record_path = worker._private_state_dir("blocked-replay") / (
            hashlib.sha256(worker._topic_key(topic).encode()).hexdigest() + ".json")
        self.assertTrue(record_path.is_file())
        record = json.loads(record_path.read_text())
        self.assertEqual(record["terminalExtra"], {
            "r4CycleResult": body["r4CycleResult"], "strongBlockersSync": body["strongBlockersSync"]})
        frozen = {k: v for k, v in body.items() if k not in ("generation", "leaseToken")}
        replay_bodies = []
        def run_replay(generation, lease, status):
            w = self.bare_worker(model_config=p2, topic=topic)
            w.generation, w.lease_token = generation, lease
            def behavior(method, path, payload=None, **kw):
                if status == 200:
                    return {"ok": True}
                raise worker.ApiError(f"HTTP {status}", status=status)
            with patch.object(worker, "api", side_effect=behavior), \
                    patch.object(worker, "api_retry",
                                 side_effect=lambda m, p, b=None, **k: (replay_bodies.append(b), behavior(m, p, b))[1]), \
                    patch.object(w, "run_stage", side_effect=AssertionError("不得进入阶段主循环")), \
                    patch.object(worker, "seat_isolation_available", return_value=True):
                w.run_topic(topic, generation=generation, lease_token=lease)
        run_replay(2, "l2", 409)
        self.assertTrue(record_path.is_file(), "409 保留私有阻断记录")
        self.assertEqual({k: v for k, v in replay_bodies[-1].items() if k not in ("generation", "leaseToken")}, frozen)
        run_replay(3, "l3", 200)
        self.assertFalse(record_path.exists())
        self.assertEqual({k: v for k, v in replay_bodies[-1].items() if k not in ("generation", "leaseToken")}, frozen)

    def test_r4_pending_is_frozen_before_invalidation_and_reclaim_completes(self):
        topic, p2 = self._blocked_auto_setup()
        w = self.bare_worker(model_config=p2, topic=topic)
        w.generation, w.lease_token = 1, "lease-token"
        w.report = lambda *a, **k: None
        pending_path = w._r4_pending_path()
        observed = {}
        def fail_invalid(t, stages, details=None):
            observed["pending_exists"] = pending_path.is_file()
            raise OSError("disk full")
        fail_calls = []
        def fake_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                fail_calls.append(payload)
                return {"ok": True}
            return {"active": True}
        with patch.object(worker, "save_invalid_stages", side_effect=fail_invalid), \
                patch.object(worker, "api", side_effect=fake_api), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: fake_api(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertTrue(observed.get("pending_exists"), "必须先冻结待提交载荷再持久化阶段失效")
        self.assertTrue(pending_path.is_file())
        self.assertEqual(fail_calls, [], "失效未完成时不得提交核心 fail")
        w2 = self.bare_worker(model_config=p2, topic=topic)
        w2.generation, w2.lease_token = 1, "lease-token"
        w2.report = lambda *a, **k: None
        stage_calls, fail_calls2 = [], []
        def stop_stage(wd, stage):
            stage_calls.append(stage)
            raise AssertionError("待提交恢复不得重跑已采纳复审")
        def fake_api2(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                fail_calls2.append(payload)
                return {"ok": True, "status": "queued"}
            return {"active": True}
        with patch.object(w2, "run_stage", side_effect=stop_stage), \
                patch.object(worker, "api", side_effect=fake_api2), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: fake_api2(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w2.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertEqual(stage_calls, [])
        self.assertEqual(len(fail_calls2), 1)
        self.assertIsNotNone(fail_calls2[0].get("r4Attempt"))
        self.assertFalse(pending_path.exists())
        self.assertTrue({"r4", "rev4", "final"} <= worker.load_invalid_stages(topic))
        self.assertNotIn("r4", worker.load_review_quorum(topic))

    def test_r4_pending_reclaim_after_response_loss_and_half_invalidation(self):
        topic, p2 = self._blocked_auto_setup()
        w = self.bare_worker(model_config=p2, topic=topic)
        w.generation, w.lease_token = 1, "lease-token"
        w.report = lambda *a, **k: None
        pending_path = w._r4_pending_path()
        lost_bodies = []
        def lost_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                lost_bodies.append(payload)
                raise worker.ApiError("HTTP 500", status=500)
            return {"active": True}
        with patch.object(worker, "api", side_effect=lost_api), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: lost_api(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertEqual(len(lost_bodies), 1)
        self.assertTrue(pending_path.is_file(), "响应未知必须保留原待提交身份")
        self.assertTrue({"r4", "rev4", "final"} <= worker.load_invalid_stages(topic))
        # 模拟失效只完成一半后崩溃：invalid 只保留 r4，quorum 仍留 r4
        worker.save_invalid_stages(topic, {"r4"})
        worker.save_review_quorum(topic, {"r2": True, "r3": True, "r4": True})
        w2 = self.bare_worker(model_config=p2, topic=topic)
        w2.generation, w2.lease_token = 1, "lease-token"
        w2.report = lambda *a, **k: None
        replay_bodies = []
        def ok_api(method, path, payload=None, timeout=30, deadline=None, cancelled=None):
            if path.endswith("/fail"):
                replay_bodies.append(payload)
                return {"ok": True, "status": "queued", "replayed": True}
            return {"active": True}
        with patch.object(w2, "run_stage", side_effect=AssertionError("不得重跑复审")), \
                patch.object(worker, "api", side_effect=ok_api), \
                patch.object(worker, "api_retry", side_effect=lambda method, path, payload=None, **kw: ok_api(method, path, payload)), \
                patch.object(worker, "seat_isolation_available", return_value=True):
            w2.run_topic(topic, generation=1, lease_token="lease-token")
        self.assertEqual(len(replay_bodies), 1)
        self.assertEqual(replay_bodies[0]["r4Attempt"], lost_bodies[0]["r4Attempt"])
        self.assertEqual(replay_bodies[0]["r4CycleResult"], lost_bodies[0]["r4CycleResult"])
        self.assertEqual(len({(replay_bodies[0]["r4Attempt"]["attemptId"],
                               replay_bodies[0]["r4Attempt"]["archiveDigest"],
                               replay_bodies[0]["r4Attempt"]["startEventId"])}), 1)
        self.assertFalse(pending_path.exists())
        self.assertTrue({"r4", "rev4", "final"} <= worker.load_invalid_stages(topic))
        self.assertNotIn("r4", worker.load_review_quorum(topic))

    def test_manual_requeue_batch_isolation_preparation_marker_and_revision_digest(self):
        for name in ("r4-brief.md", "r4-body.md", "r4-evidence.md"):
            (self.wd / "sota" / name).write_text("旧材料\n", encoding="utf-8")
        self.set_report(self.fx["report"]["text"])
        topic70 = {**self.topic, "resumeGuidance": {"id": 70, "mode": "manual", "stage": "r4", "revise": True},
                   "queuedAt": "2026-12-29T00:00:00.000Z"}
        r1, v1, c1 = self.make_full_round("r4-m1")
        ledger = self.run_tracker(r1, v1, c1, [self.fx["blockingVerified"]])
        bid = ledger["items"][0]["blockerId"]
        self.set_report(self.fx["report"]["revisedText"])
        self.mark_done(worker.RESUME_REVISION, self.report_rel)
        marker = self.state / f"r4-resume-{hashlib.sha256(worker._topic_key(topic70).encode()).hexdigest()}.json"
        marker.write_text("70", encoding="utf-8")
        w70 = self.bare_worker(topic=topic70)
        w70._record_stage_execution(self.wd, worker.RESUME_REVISION,
                                    {"status": "done", "report_file": self.report_rel})
        w70r = self.bare_worker(topic=topic70)
        w70r.restore_stage_executions(topic70, wd=self.wd)
        self.assertIn(worker.RESUME_REVISION, w70r._stage_executions)
        context70 = {"stageExecutions": dict(w70r._stage_executions),
                     "completedStages": sorted(w70r._completed_stages_this_run),
                     "guidanceId": 70, "queuedAt": topic70["queuedAt"]}
        r2, v2, c2 = self.make_full_round("r4-m2")
        revised_quote = "条款 C-01 要求提供可复现的一手来源、版本日期与采集范围。"
        l2 = self.run_tracker(r2, v2, c2, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                quote=revised_quote)], revision_context=context70,
                              topic=topic70)
        self.assertEqual(l2["items"][0]["linkStatus"], "continued")
        self.assertEqual(l2["items"][0]["manualFailures"], 1)
        self.assertEqual(l2["items"][0]["consecutiveFailures"], 1)
        # 同批次但准备标记不匹配时不得恢复 resume-r4 执行记录
        marker.write_text("99", encoding="utf-8")
        w70bad = self.bare_worker(topic=topic70)
        w70bad.restore_stage_executions(topic70, wd=self.wd)
        self.assertNotIn(worker.RESUME_REVISION, w70bad._stage_executions)
        # 再次人工重排 guidance id=71：旧 guidanceId 记录不得跨重排恢复
        topic71 = {**self.topic, "resumeGuidance": {"id": 71, "mode": "manual", "stage": "r4", "revise": True},
                   "queuedAt": "2026-12-29T01:00:00.000Z"}
        marker.write_text("71", encoding="utf-8")
        w71 = self.bare_worker(topic=topic71)
        w71.restore_stage_executions(topic71, wd=self.wd)
        self.assertNotIn(worker.RESUME_REVISION, w71._stage_executions)
        # 新重排未实际前修、沿用旧 done 与相同稿件，仅送审材料变化：不得误增人工失败次数
        for name in worker.R4_MATERIALS:
            (self.wd / "sota" / name).write_text("新材料\n", encoding="utf-8")
        context71 = {"stageExecutions": dict(w71._stage_executions),
                     "completedStages": sorted(w71._completed_stages_this_run),
                     "guidanceId": 71, "queuedAt": topic71["queuedAt"]}
        r3, v3, c3 = self.make_full_round("r4-m3")
        l3 = self.run_tracker(r3, v3, c3, [dict(self.fx["blockingVerified"], continuation_id=bid,
                                                quote=revised_quote)], revision_context=context71,
                              topic=topic71)
        self.assertEqual(l3["items"][0]["linkStatus"], "continued")
        self.assertEqual(l3["items"][0]["manualFailures"], 1)
        self.assertFalse(l3["items"][0]["history"][-1]["failureIncremented"])

    def test_cli_usage_partial_fields_and_missing_codex_runner_are_null(self):
        self.assertIsNone(worker.validated_cli_usage({"output_tokens": 5}))
        self.assertIsNone(worker.validated_cli_usage({"input_tokens": 5, "output_tokens": "5"}))
        self.assertIsNone(worker.validated_cli_usage({"input_tokens": 5}))
        parsed = worker.validated_cli_usage({"input_tokens": 5, "output_tokens": 2, "cache_read_input_tokens": 3})
        self.assertEqual(worker.call_total_tokens("claude", parsed), 10)
        call = {"provider": "claude", "kind": "seat", "seat_id": "skeptic", "phase": "critiques",
                "session_id": "c1", "total_tokens": 0, "usage_source": "worker-cli-result",
                "usage_reported": False, "upstream_requests": 2, "upstream_successes": 2,
                "upstream_retry_statuses": []}
        evidence = [{"correlationId": "a", "requestSequence": 1, "status": 200, "modelVerified": True,
                     "actualModel": "m", "expectedModel": "m"},
                    {"correlationId": "b", "requestSequence": 2, "status": 200, "modelVerified": True,
                     "actualModel": "m", "expectedModel": "m"}]
        stage = worker.evaluate_stage_telemetry(
            {"calls": [{"provider": "claude", "kind": "host", "messages": 1, "total_tokens": 100}, call],
             "collect_error": None, "collect_warnings": [], "incomplete_attribution": False,
             "missing_runners": []},
            council_evidence={("skeptic", "critiques"): evidence}, duration_ms=1)
        self.assertIsNone(stage["tokens"]["value"])
        self.assertIn("compat_usage_unreported", stage["tokens"]["reasons"])
        self.assertEqual(stage["modelCalls"]["value"], 3)
        # 实际包含原生 Codex 席位但采集结果缺席时不得据其余已归属调用计算完整调用次数
        fx = self.fx
        w = worker.Worker.__new__(worker.Worker)
        w.topic = self.topic
        w.model_config = fx["protocol1Config"]
        w.host_session = None
        w.agent_pids = set()
        fake_collected = {
            "claude": [{"session_id": "h1", "cwd": str(self.wd), "project": "", "first_at": "", "last_at": "",
                        "subagent_messages": 0, "marker_seen": False,
                        "models": [{"model": "claude-sonnet-5-5", "tier": "", "messages": 1,
                                    "input": 10, "output": 5, "cache_read": 0, "cache_write_5m": 0,
                                    "cache_write_1h": 0, "cache_write_unsplit": 0}]}],
            "codex": [], "agy": [], "opencode": [],
            "supported_runners": ["claude", "codex", "agy"], "claude_duplicates": 0, "errors": [],
        }
        with patch.object(w, "collect_usage", return_value=(fake_collected, None)):
            rec = w.seat_usage_record(str(self.wd), "r1", "r1-1", "2026-11-02T00:00:00Z",
                                      "2026-11-02T00:01:00Z", None, None, {}, 0, [])
        self.assertIn("codex", rec.get("missing_runners") or [])
        self.assertTrue(rec.get("incomplete_attribution"))
        stage2 = worker.evaluate_stage_telemetry(rec, duration_ms=1)
        self.assertIsNone(stage2["modelCalls"]["value"])
        self.assertIn("missing_runners", stage2["modelCalls"]["reasons"])


class PrivateStoragePermissionsTests(unittest.TestCase):
    def test_private_state_directories_and_files_are_owner_only(self):
        import stat
        with tempfile.TemporaryDirectory(prefix="r4-perm-") as tmp:
            root = Path(tmp)
            state = root / "state"
            with patch.object(worker, "STATE_DIR", state), patch.object(worker, "HOME", root):
                topic = {"id": 1, "publicId": "perm", "title": "t", "body": "b"}
                path = worker.strong_blocker_ledger_path(topic)
                worker.save_strong_blocker_ledger(topic, worker._new_strong_blocker_ledger(topic))
                d = path.parent
                self.assertEqual(stat.S_IMODE(os.lstat(d).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.lstat(path).st_mode), 0o600)
                telemetry = worker.r4_telemetry_path(topic)
                self.assertEqual(stat.S_IMODE(os.lstat(telemetry.parent).st_mode), 0o700)
                worker.save_r4_telemetry(topic, worker._new_r4_telemetry(topic))
                self.assertEqual(stat.S_IMODE(os.lstat(telemetry).st_mode), 0o600)
                execution_path = worker.stage_execution_state_path(topic)
                self.assertEqual(stat.S_IMODE(os.lstat(execution_path.parent).st_mode), 0o700)
                worker.persist_stage_execution(topic, {
                    "stage": "r4", "startEventId": 1, "originResumeEventId": 1,
                    "dispatchResumeEventId": 1, "guidanceId": None, "queuedAt": None,
                    "reportSha256": None, "recordedAt": worker.now_iso()})
                self.assertEqual(stat.S_IMODE(os.lstat(execution_path).st_mode), 0o600)
                w = worker.Worker.__new__(worker.Worker)
                w.topic = topic
                pending_path = w._r4_pending_path()
                self.assertTrue(w._save_r4_pending({"version": 1, "body": {}}))
                self.assertEqual(stat.S_IMODE(os.lstat(pending_path.parent).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.lstat(pending_path).st_mode), 0o600)
                snapshot_path = worker._private_state_path("material-snapshots", topic)
                worker.record_dispatch_material_snapshot(root, topic, "r4", "run-1", ("runs", "r4-1"),
                                                         "skeptic", None)
                self.assertEqual(stat.S_IMODE(os.lstat(snapshot_path.parent).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.lstat(snapshot_path).st_mode), 0o600)


class ContractPinTests(unittest.TestCase):
    def test_locked_commit_and_verdict_fixtures(self):
        fixture = load_fixture()
        commit = [line for line in LOCK.read_text(encoding="utf-8").splitlines()
                  if line.startswith("DISCUSSION_COMMIT=")][0].split("=", 1)[1]
        self.assertEqual(commit, "8f8ce3531fdc26f89f8173c573e77023c127f4aa")
        self.assertEqual(fixture["commit"], commit)
        fixtures = Path(__file__).parent / "fixtures" / "discussion-group"
        for name in ("verdict-critique-revise.json", "verdict-unparsed.json", "verdict-opinions-only.json"):
            data = json.loads((fixtures / name).read_text(encoding="utf-8"))
            self.assertEqual(data["commit"], commit)
    def test_fixture_line_anchors_match_report_text(self):
        fixture = load_fixture()
        lines = fixture["report"]["text"].splitlines()
        for key in ("blockingVerified", "blockingDifferent", "blockingParentThreshold",
                    "blockingSameParagraphOtherClaim", "blockingSameScopeDifferentClaim"):
            item = fixture[key]
            span = worker._span_text_for_lines(fixture["report"]["text"], item["startLine"], item["endLine"])
            self.assertIn(item["quote"], span, key)
            self.assertIn(item["target_object"].lower(), span.lower(), key)


if __name__ == "__main__":
    unittest.main()

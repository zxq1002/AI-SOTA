"""第三期执行器私有强席阻塞项追踪、可核实投入与脱敏同步测试：python3 -m unittest discuss/test_r4_tracking.py"""
import copy
import hashlib
import json
import os
import sys
import tempfile
import threading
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
        for stage in ("r2", "r3", "r4", "rev2", "rev3", worker.RESUME_REVISION):
            (self.wd / "sota" / "stages").mkdir(parents=True, exist_ok=True)

    def set_report(self, text):
        (self.wd / self.report_rel).write_text(text, encoding="utf-8")

    def mark_done(self, stage, report_file=None):
        data = {"status": "done"}
        if report_file:
            data["report_file"] = report_file
        (self.wd / "sota" / "stages" / f"{stage}.json").write_text(json.dumps(data), encoding="utf-8")

    def build_round(self, archive_name="r4-1", seat_text=None, verdict_extra=None, with_control=True,
                    run_id=None, stage="r4"):
        result = {"status": "done", "archive_dir": f"runs/{archive_name}",
                  "report_file": self.report_rel}
        archive = self.wd / "runs" / archive_name
        archive.mkdir(parents=True, exist_ok=True)
        for phase in ("responses", "critiques", "revisions"):
            (archive / phase).mkdir(exist_ok=True)
        skeptic_phase = "critiques"
        seat_text = seat_text if seat_text is not None else self.fx["seatSource"]["skeptic"]
        (archive / "responses" / "01-security-auditor.md").write_text(seat_text, encoding="utf-8")
        (archive / "critiques" / "01-security-auditor.md").write_text(seat_text, encoding="utf-8")
        verdict = copy.deepcopy(self.fx["verdict"])
        if verdict_extra:
            verdict.update(verdict_extra)
        verdict["summary"] = f"runs/{archive_name}/result/summary.json"
        verdict["_source"] = f"runs/{archive_name}/verdict.json"
        (archive / "result").mkdir(exist_ok=True)
        (archive / "result" / "summary.json").write_text(json.dumps({"status": "completed"}), encoding="utf-8")
        responses_sha = sha_text(seat_text)
        critiques_sha = sha_text(seat_text)
        verdict["seat_origin_proofs"] = [
            {**proof, "artifactSha256": {"independent-advice": responses_sha, "cross-critique": critiques_sha}}
            for proof in verdict.get("seat_origin_proofs", [])
        ]
        (archive / "verdict.json").write_text(json.dumps(verdict, ensure_ascii=False), encoding="utf-8")
        control = None
        if with_control:
            control = SimpleNamespace(verdict=verdict, archive=archive, run_id=run_id or f"{stage}-{archive_name}",
                                      calls=[], artifacts={}, stage=stage)
        return result, verdict, control

    def run_tracker(self, result, verdict, control, blocking, *, supplemented=None, stage="r4",
                    revision_context=None, revision_occurred=None, model_config=None):
        tracker = worker.StrongBlockerTracker(
            self.topic, self.wd, stage, result, verdict, blocking, supplemented or [],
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
        brief = {"seat": "skeptic", "issue": "旧式简略阻塞项", "location": "runs/r4-1/critiques/01-security-auditor.md:1"}
        supplemented = {"seat": "质疑席 security-auditor", "issue": "漏报补记", "location": "runs/r4-1/critiques/01-security-auditor.md", "source": "worker"}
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
            {"blocker_id": ids[1], "quote": f"BLOCKER_RESOLVED: {ids[0]}", "line": 3}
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
        result, verdict, control = self.build_round("r4-1")
        ledger = self.run_tracker(result, verdict, control, [self.fx["blockingVerified"]])
        blocker_id = ledger["items"][0]["blockerId"]
        prompt = worker.build_prompt(self.wd, "r4", self.topic)
        self.assertIn(blocker_id, prompt)
        self.assertIn("BLOCKER_RESOLVED:", prompt)
        self.assertIn("continuation_id", prompt)
        self.assertLessEqual(len(worker.strong_blocker_reference_text(self.topic, max_bytes=600).encode()), 600)
        # 闭环后不再注入
        self.set_report(self.fx["report"]["revisedText"])
        approve = [dict(s, final="APPROVE") for s in load_fixture()["verdict"]["seat_verdicts"]]
        result2, verdict2, control2 = self.build_round("r4-2", verdict_extra={
            "strong_objections": [], "passable": True, "seat_verdicts": approve})
        self.run_tracker(result2, verdict2, control2, [])
        self.assertNotIn(blocker_id, worker.build_prompt(self.wd, "r4", self.topic))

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
            return {"active": True}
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
            return {"active": True}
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


class ContractPinTests(unittest.TestCase):
    def test_locked_commit_and_verdict_fixtures(self):
        fixture = load_fixture()
        commit = [line for line in LOCK.read_text(encoding="utf-8").splitlines()
                  if line.startswith("DISCUSSION_COMMIT=")][0].split("=", 1)[1]
        self.assertEqual(commit, "5b228194e990cb848513e4eb55d771062977d825")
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

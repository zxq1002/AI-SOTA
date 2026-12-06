import gzip
import json
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import worker  # noqa: E402


class InterpretationSourceTest(unittest.TestCase):
    def test_detect_source_language(self):
        self.assertEqual(worker.detect_source_language("这是中文正文。" * 30), "zh")
        self.assertEqual(worker.detect_source_language("This is English text. " * 30), "en")

    def test_validate_extracted_source_rejects_login_wall(self):
        filler = "\n".join([
            "这是一段足够长的正文段落，用于确认登录墙检测不会被模板长度绕过。" * 2
            for _ in range(8)
        ])
        body = "Sign in to continue\n" + filler
        ok, reason = worker.validate_extracted_source(body, visible_text=body)
        self.assertFalse(ok)
        self.assertIn("登录墙", reason)

    def test_validate_extracted_source_rejects_long_template_shell(self):
        # 长模板 + 只有标题/导语/页脚，实质正文不足时不得放行。
        body = "\n".join([
            "Sign in to continue",
            "Welcome to this publication page with promotional copy and mission statement. " * 2,
            "Another long template paragraph repeating navigation and promotional copy here. " * 2,
            "Subscribe to our newsletter for updates and more stories like this one.",
            "All rights reserved. Privacy policy. Terms of service. Follow us on social media.",
        ])
        ok, reason = worker.validate_extracted_source(body, visible_text=body)
        self.assertFalse(ok)

    def test_validate_extracted_source_accepts_real_article(self):
        body = "\n".join("这是一个足够长的技术段落，用于验证正文有效性。" * 3 for _ in range(8))
        ok, reason = worker.validate_extracted_source(body)
        self.assertTrue(ok, reason)

    def test_interp_paragraphs(self):
        text = "a" * 60 + "\n\n" + "b" * 60 + "\n" + "short"
        self.assertEqual(len(worker._interp_paragraphs(text)), 2)

    def test_parser_ignores_unmatched_endtag_and_scripts(self):
        html = "<div><p>Hello world</div><script>var secret = 1;</script><p>Tail paragraph content</p>"
        out = worker.extract_article_content(html)
        self.assertNotIn("var secret", out["body"])
        self.assertIn("Hello world", out["body"])

    def test_gunzip_limited_rejects_bomb(self):
        raw = gzip.compress(b"a" * (worker.INTERP_MAX_BYTES + 1024))
        self.assertIsNone(worker._gunzip_limited(raw, worker.INTERP_MAX_BYTES))


class FenceTest(unittest.TestCase):
    def test_english_requires_strict_pairs(self):
        ok, reason, info, clean = worker.check_interpretation_fences("```en\nx\n```\n\n```zh\n中\n```\n", "en")
        self.assertTrue(ok, reason)
        self.assertEqual(info["pairs"], 1)
        self.assertEqual(clean.strip().startswith("```en"), True)
        bad, _, _, _ = worker.check_interpretation_fences("```en\nx\n```\n\n中文\n", "en")
        self.assertFalse(bad)

    def test_chinese_rejects_bilingual(self):
        text = "# 解读\n\n" + "中文正文。" * 40 + "\n\n```en\nx\n```\n\n```zh\n中\n```\n"
        ok, reason, _, _ = worker.check_interpretation_fences(text, "zh")
        self.assertFalse(ok)
        self.assertIn("双语围栏", reason)

    def test_strips_outer_markdown_shell(self):
        text = "```markdown\n# 标题\n\n" + "中文正文。" * 40 + "\n```"
        ok, reason, _, clean = worker.check_interpretation_fences(text, "zh")
        self.assertTrue(ok, reason)
        self.assertFalse(clean.startswith("```markdown"))
        self.assertEqual(worker.Worker.extract_report_h1(clean, "回退"), "标题")


class OutputParserTest(unittest.TestCase):
    def test_claude(self):
        self.assertEqual(
            worker.parse_claude_interpretation_output(json.dumps({"is_error": False, "result": "正文"})),
            "正文",
        )

    def test_codex(self):
        raw = "\n".join([
            json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "一"}}),
            json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "二"}}),
        ])
        self.assertEqual(worker.parse_codex_output(raw), "二")

    def test_agy(self):
        self.assertEqual(worker.parse_agy_output(json.dumps({"status": "SUCCESS", "response": "正文"})), "正文")

    def test_opencode(self):
        raw = "\n".join([
            json.dumps({"type": "text", "part": {"text": "甲"}}),
            json.dumps({"type": "text", "part": {"text": "乙"}}),
        ])
        self.assertEqual(worker.parse_opencode_output(raw), "甲乙")


class SeatsConfigTest(unittest.TestCase):
    def test_locked_v2_structure_and_roles(self):
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text())
        runner = {
            "runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
            "upstreamProviderId": "opencode-go", "routeId": "native",
            "originVendor": "zhipu", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm",
            "originAssurance": "approved-route",
        }
        seats_doc, plan = worker.build_interpretation_seats_config(runner, defaults)
        self.assertEqual(seats_doc["version"], 1)
        self.assertEqual(len(seats_doc["seats"]), 5)
        self.assertIsInstance(plan, list)
        self.assertEqual(len(plan), 6)
        self.assertEqual(plan[-1]["seat"], "chair-synthesis")
        for seat in seats_doc["seats"]:
            self.assertIn("votingPolicy", seat)
            self.assertEqual(seat["model"], "opencode-go/glm-5.3")
            self.assertEqual(seat["modelFamily"], "glm")


class PreflightSnapshotTest(unittest.TestCase):
    def test_merge_keeps_unchecked_provider_timestamp(self):
        prev = {"at": "2026-01-01T00:00:00Z", "providers": {"Claude": {"level": 1, "label": "有风险", "lines": ["a"]},
                                                           "OpenCode": {"level": 0, "label": "可用", "lines": ["b"]}}}
        parsed = {"providers": {"Claude": {"level": 0, "label": "可用", "lines": ["c"]}}, "conclusion": "可以开始"}
        merged = worker.merge_preflight_snapshot(prev, parsed, checked_providers=["Claude"],
                                                 at="2026-01-02T00:00:00Z", stage="interpret", code=0)
        self.assertEqual(merged["providers"]["Claude"]["level"], 0)
        self.assertEqual(merged["providers"]["Claude"]["checkedAt"], "2026-01-02T00:00:00Z")
        self.assertEqual(merged["providers"]["OpenCode"]["checkedAt"], "2026-01-01T00:00:00Z")


if __name__ == "__main__":
    unittest.main()

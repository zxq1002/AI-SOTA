import gzip
import http.server
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import worker  # noqa: E402


def long_article_preview():
    return [f"第{i}段：技术评估说明了吞吐量、测试环境与硬件资源对基准数据的具体影响，同时记录请求负载与延迟分布。" * 4
            for i in range(10)]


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

    def test_rejects_an_access_prompt_before_a_long_preview(self):
        preview = "\n".join(["Sign in to continue", *long_article_preview()[:5]])
        ok, reason = worker.validate_extracted_source(preview)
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
        # 实质正文按去重后段落计：每段内容必须不同，不能用重复段落堆长度。
        body = "\n".join(
            (f"第{i}段技术分析讨论模型推理、上下文窗口、缓存命中与工具调用的具体取舍，并给出可复核的观测数据。") * 2
            for i in range(8)
        )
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

    def test_rejects_long_paywall_tail_even_with_many_paragraphs(self):
        paragraphs = [
            f"Paragraph {i} explains a distinct technical observation with enough unique wording about distributed systems, "
            f"storage engines, consistency trade-offs and benchmark methodology for verification."
            for i in range(24)
        ]
        body = "\n".join(paragraphs + ["Subscribe to continue reading"])
        self.assertGreater(len(body.replace(" ", "")), 3000)
        ok, reason = worker.validate_extracted_source(body, visible_text=body)
        self.assertFalse(ok)
        self.assertIn("付费墙", reason)


class BalanceSnapshotHardeningTest(unittest.TestCase):
    def test_sanitize_keeps_wallet_and_reset_but_drops_credential_like_strings(self):
        clean = worker.sanitize_balance_snapshot({
            "balance": {
                "total_balance": "0.00",
                "currency": "USD",
                "resetsAt": "2026-12-06T12:00:00Z",
                "token": "sk-should-not-leak",
                "status": "limit_reached",
            }
        })
        self.assertEqual(clean["balance"]["total_balance"], "0.00")
        self.assertEqual(clean["balance"]["resetsAt"], "2026-12-06T12:00:00Z")
        self.assertEqual(clean["balance"]["status"], "limit_reached")
        self.assertNotIn("token", clean["balance"])

        leaked = worker.sanitize_balance_snapshot({"balance": {"total_balance": "Bearer sk-live-secret"}})
        self.assertNotIn("total_balance", leaked.get("balance", {}))

    def test_balance_exhausted_reads_nested_opencode_periods(self):
        payload = {"status": "ok", "balance": {"data": {
            "rolling_5h": {"used_percent": 100, "limit_reached": True, "status": "limit_reached"},
        }}}
        exhausted, reason = worker.Worker._balance_exhausted(None, "opencode", payload)
        self.assertTrue(exhausted, reason)

    def test_sanitize_keeps_primary_objects_and_recognized_status(self):
        raw = {"usage": {"rolling": {}, "rolling_5h": {"percent": 10},
                         "weekly": {"percent": "8.75%", "status": "near_limit", "reset_at": 1796572800}},
               "data": {"rolling": {"percent": 1, "status": "healthy"}}}
        clean = worker.sanitize_balance_snapshot(raw)
        self.assertEqual(clean["usage"]["rolling"], {})
        self.assertEqual(clean["usage"]["weekly"]["reset_at"], 1796572800)
        payload = {"status": "ok", "balance": clean}
        self.assertEqual(worker._balance_fingerprint("opencode", payload),
                         ["每周用量：接近上限（已用 8.8%）（重置于 1796572800）"])
        self.assertEqual(worker.sanitize_balance_snapshot({"usage": {}, "data": raw["data"]})["usage"], {})

    def test_sanitize_normalizes_string_booleans_and_rejects_non_finite(self):
        clean = worker.sanitize_balance_snapshot({"balance": {
            "limit_reached": "true", "is_available": "false", "currency": "USD",
        }})
        self.assertIs(clean["balance"]["limit_reached"], True)
        self.assertIs(clean["balance"]["is_available"], False)
        invalid = worker.sanitize_balance_snapshot({"balance": {"total_balance": float("inf")}})
        self.assertEqual(invalid, {})


class StructuredQuotaErrorTest(unittest.TestCase):
    def test_claude_error_field_is_preserved_when_result_is_plain(self):
        with self.assertRaises(worker.QuotaExhaustedError):
            worker.parse_claude_interpretation_output(json.dumps({
                "is_error": True, "result": "x" * 3000, "error": "QUOTA_EXHAUSTED: usage limit",
            }))

    def test_agy_error_field_is_preserved_when_response_is_plain(self):
        with self.assertRaises(RuntimeError) as ctx:
            worker.parse_agy_output(json.dumps({
                "status": "ERROR", "response": "请求失败", "error": "QUOTA_EXHAUSTED: usage limit",
            }))
        self.assertIn("QUOTA_EXHAUSTED", str(ctx.exception))

    def test_normal_output_mentioning_usage_limit_is_not_quota_error(self):
        proc = mock.Mock(stdout='{"type":"item.completed","item":{"text":"the article mentions usage limit"}}',
                         stderr="ERROR: network unreachable")
        with self.assertRaises(RuntimeError) as ctx:
            worker.raise_runner_failure("Codex", proc)
        self.assertNotIsInstance(ctx.exception, worker.QuotaExhaustedError)

    def test_success_result_mentioning_usage_limit_is_not_quota_error(self):
        proc = mock.Mock(stdout='{"type":"result","is_error":false,"result":"the article mentions usage limit"}',
                         stderr="ERROR: network unreachable")
        with self.assertRaises(RuntimeError) as ctx:
            worker.raise_runner_failure("Claude", proc)
        self.assertNotIsInstance(ctx.exception, worker.QuotaExhaustedError)

    def test_success_event_after_plain_log_stays_out_of_diagnostics(self):
        proc = subprocess.CompletedProcess([], 1, 'wrapper started\n'
            '{"type":"result","is_error":false,"result":"article mentions usage limit"}', "")
        with self.assertRaises(RuntimeError) as ctx:
            worker.raise_runner_failure("Claude", proc)
        self.assertNotIsInstance(ctx.exception, worker.QuotaExhaustedError)

    def test_structured_failure_event_marks_quota_error(self):
        proc = mock.Mock(stdout='{"type":"error","message":"QUOTA_EXHAUSTED: usage limit"}', stderr="")
        with self.assertRaises(worker.QuotaExhaustedError):
            worker.raise_runner_failure("Codex", proc)

    def test_indented_json_error_field_marks_quota_error(self):
        proc = mock.Mock(stdout='{\n  "error": "QUOTA_EXHAUSTED: usage limit"\n}', stderr="")
        with self.assertRaises(worker.QuotaExhaustedError):
            worker.raise_runner_failure("Antigravity", proc)


class DirectFetchWatchdogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("openssl"):
            raise unittest.SkipTest("本地 TLS 测试需要 openssl")
        certs = tempfile.TemporaryDirectory()
        cls.addClassCleanup(certs.cleanup)
        cert = Path(certs.name) / "cert.pem"
        key = Path(certs.name) / "key.pem"
        config = Path(certs.name) / "openssl.cnf"
        config.write_text("[req]\ndistinguished_name=dn\nx509_extensions=extensions\n"
                          "[dn]\n[extensions]\nsubjectAltName=DNS:example.com\n"
                          "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyCertSign\n"
                          "subjectKeyIdentifier=hash\n")
        subprocess.run(["openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048",
                        "-keyout", str(key), "-out", str(cert), "-days", "1", "-subj", "/CN=example.com",
                        "-config", str(config)],
                       check=True, capture_output=True)
        cls.server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.server_tls.load_cert_chain(cert, key)
        cls.client_tls = ssl.create_default_context(cafile=str(cert))

    def start_server(self, initial_data=None, *, use_tls=True):
        listener = socket.create_server(("127.0.0.1", 0))
        received = threading.Event()
        stop = threading.Event()

        def serve():
            try:
                with listener.accept()[0] as raw:
                    raw.settimeout(2)
                    if not use_tls:
                        received.set()
                        stop.wait(2)
                        return
                    with self.server_tls.wrap_socket(raw, server_side=True) as conn:
                        request = b""
                        while b"\r\n\r\n" not in request:
                            chunk = conn.recv(4096)
                            if not chunk:
                                return
                            request += chunk
                        # 完整请求已读到，先通知观察方；发送响应时客户端可能先完成并断开。
                        received.set()
                        if initial_data:
                            conn.sendall(initial_data)
                        stop.wait(2)
            except OSError:
                return

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(listener.close)
        self.addCleanup(stop.set)
        port = listener.getsockname()[1]
        cls = self

        class LocalConnection(worker._PinnedHTTPSConnection):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.port = port
                self._context = cls.client_tls

        return LocalConnection, received

    def fetch(self, connection, *, cancelled=None, timeout=1):
        with mock.patch.object(worker, "_resolve_public_ips", return_value=["127.0.0.1"]), \
             mock.patch.object(worker, "_PinnedHTTPSConnection", connection), \
             mock.patch.object(worker, "INTERP_FETCH_TIMEOUT", timeout):
            return worker._direct_fetch("https://example.com/article", cancelled=cancelled)

    def test_slow_headers_hit_total_deadline(self):
        connection, received = self.start_server()
        result = self.fetch(connection, timeout=0.5)
        self.assertTrue(received.is_set(), result)
        self.assertIn("超时", result["reason"])

    def test_cancel_interrupts_tls_handshake_and_connection_close_body(self):
        response = (b"HTTP/1.1 200 OK\r\nConnection: close\r\n"
                    b"Transfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n4\r\nbody\r\n")
        for initial_data, use_tls in ((None, False), (response, True)):
            with self.subTest(use_tls=use_tls):
                connection, received = self.start_server(initial_data, use_tls=use_tls)
                started = time.monotonic()
                with self.assertRaises(worker.Cancelled):
                    self.fetch(connection, cancelled=lambda: received.is_set() and time.monotonic() - started > 0.2,
                               timeout=2)
                self.assertLess(time.monotonic() - started, 1.5)

    def test_stuck_dns_is_bounded_across_cancellation_and_timeout(self):
        unblock = threading.Event()
        self.addCleanup(unblock.set)
        with mock.patch.object(worker, "_INTERP_DNS_SLOTS", threading.BoundedSemaphore(2)), \
             mock.patch.object(worker, "INTERP_FETCH_TIMEOUT", 0.15), \
             mock.patch.object(worker, "_resolve_public_ips", side_effect=lambda host: unblock.wait(3)) as resolve:
            started = time.monotonic()
            with self.assertRaises(worker.Cancelled):
                worker._direct_fetch("https://example.com/article",
                                     cancelled=lambda: time.monotonic() - started > 0.05)
            timed_out = worker._direct_fetch("https://example.com/article")
            saturated = worker._direct_fetch("https://example.com/article")
            self.assertIn("超时", timed_out["reason"])
            self.assertIn("仍在处理", saturated["reason"])
            self.assertEqual(resolve.call_count, 2)
            unblock.set()

    def test_long_http_200_preview_is_rejected_at_article_boundary(self):
        article = "<article>" + "".join(f"<p>{line}</p>" for line in long_article_preview()) + "</article>"
        pages = (
            article + "<section><p>Subscribe to continue reading</p></section>",
            article + "<dialog open><form><p>Subscribe to <strong>continue</strong> reading</p></form></dialog>",
            article + '<div role="dialog"><button>Subscribe to continue reading</button></div>'
            "<article><p>推荐阅读</p></article>",
            article[:-len("</article>")] + "<dialog open>Subscribe to continue reading</dialog></article>",
            "<dialog open>Subscribe to continue reading</dialog>" + article,
            article + "<form><p>Subscribe to continue reading</p></form>",
            article + "<button>Subscribe to continue reading</button>",
            article + "<aside><button>Subscribe to continue reading</button></aside>",
            article + '<aside><a href="/subscribe">Subscribe to continue reading</a></aside>',
            article + "<form><span>Subscribe</span> <span>to continue reading</span></form>",
            article + "<div><p>Subscribe to continue reading</p></div>" + article,
        )
        for index, page in enumerate(pages):
            with self.subTest(page=index):
                html = page.encode()
                response = (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "
                            + str(len(html)).encode() + b"\r\nConnection: close\r\n\r\n" + html)
                connection, received = self.start_server(response)
                result = self.fetch(connection)
                self.assertTrue(received.is_set())
                self.assertIn("付费墙", result["reason"])
                self.assertNotIn("Subscribe to continue reading", result["body"])
                self.assertFalse(result["ok"])

    def test_fallback_preview_with_visible_access_controls_fails_before_runner(self):
        preview = "<div>" + "".join(f"<p>{line}</p>" for line in long_article_preview())
        controls = ("<dialog open>Subscribe to continue reading</dialog>",
                    "<form><button>Subscribe to continue reading</button></form>",
                    "<aside><button>Subscribe to continue reading</button></aside>",
                    '<aside><a href="/subscribe">Subscribe to continue reading</a></aside>',
                    '<aside><p>Subscribe to continue reading</p><a href="/subscribe">Subscribe now</a></aside>',
                    '<div role="alert">Subscribe to continue reading</div><div>推荐文章</div>')
        for control in controls:
            with self.subTest(control=control):
                self._assert_preview_rejected(preview + "</div>" + control)

    def test_paywall_at_end_of_article_survives_recommendations_after_it(self):
        paragraphs = long_article_preview()
        article = "<article>" + "".join(f"<p>{line}</p>" for line in paragraphs[:5])
        recommendations = "<section>" + "".join(f"<p>{line}</p>" for line in paragraphs[5:]) + "</section>"
        controls = ("<aside><button>Subscribe to continue reading</button></aside>",
                    '<aside><h3>Subscribe</h3><p>to continue reading</p><a href="/subscribe">Subscribe now</a></aside>')
        for container in ("main", 'div role="main"'):
            end_container = f"</{container.split()[0]}>"
            for control in controls:
                for inside in (True, False):
                    with self.subTest(container=container, control=control, inside=inside):
                        ending = control + "</article>" if inside else "</article>" + control
                        self._assert_preview_rejected(f"<{container}>" + article + ending + recommendations + end_container)

    def test_chinese_previews_with_access_prompts_fail_before_runner(self):
        paragraphs = long_article_preview()[:5]
        article = "<article>" + "".join(f"<p>{line}</p>" for line in paragraphs)
        cases = (
            ("登录后继续阅读", "<p>登录后继续阅读。</p></article>"),
            ("订阅后继续阅读", '</article><aside><p>订阅后继续阅读</p><a href="/vip">立即订阅</a></aside>'),
            ("仅订阅用户可读", '</article><aside><p>仅订阅用户可读</p><button>开通会员</button></aside>'),
        )
        for message, ending in cases:
            with self.subTest(message=message):
                exa_preview = "\n".join([*paragraphs, f"{message}。"])
                self._assert_preview_rejected(article + ending, exa_rows=[{"text": exa_preview}])

    def test_exa_without_access_notice_must_supply_new_prose(self):
        paragraphs = long_article_preview()
        preview = paragraphs[:5]
        heading = "测试方法"
        html = (f'<article><h2><a href="https://example.com/method">{heading}</a></h2>'
                + "".join(f"<p>{line}</p>" for line in preview) + "</article>"
                '<aside><p>仅订阅用户可读</p><button>开通会员</button></aside>')
        # Exa 将短节标题与第一段合并到同一行，保留 Markdown 链接，但省略付费提示。
        exa_preview = f"[{heading}](https://example.com/method) " + "\n\n".join(
            line.replace("，", ", ") for line in preview)
        long_url = "https://example.com/" + "a" * 100
        footer = f"[文章目录]({long_url})"
        for text in (exa_preview, "## 继续阅读原文摘要\n\n" + exa_preview,
                     f"{exa_preview}\n\n{footer}", f"{exa_preview}\n\n文章目录 {long_url}"):
            self._assert_preview_rejected(html, exa_rows=[{"text": text}],
                                          fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        title = "模型推理技术评估"
        # 标题既可能保留在正文，也可能位于会被抽取器跳过的文章页眉。
        titled_preview = f"{title} {exa_preview}"
        for page_title, heading_tag in (
            (title, f"<h1>{title}</h1>"),
            (title, f"<header><h1>{title}</h1></header>"),
            (f"{title} | 技术研究网", f"<header><h1>{title}</h1></header>"),
            (f"技术研究网 | {title}", f"<header><h1>{title}</h1></header>"),
            ("技术研究网", "<header><h1>模型推理<strong>技术评估</strong></h1></header>"),
            ("", f"<header><h1>{title}</h1></header>"),
        ):
            with self.subTest(page_title=page_title, heading_tag=heading_tag):
                titled_html = f"<title>{page_title}</title>" + html.replace("<article>", f"<article>{heading_tag}")
                self._assert_preview_rejected(titled_html, exa_rows=[{"title": title, "text": titled_preview}],
                                              fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        sibling_heading = f"<title>技术研究网</title><header><h1>{title}</h1></header>" + html
        for exa_title in (title, ""):
            with self.subTest(layout="sibling heading", exa_title=exa_title):
                self._assert_preview_rejected(sibling_heading, exa_rows=[{"title": exa_title, "text": titled_preview}],
                                              fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        html = (f'<title>技术研究网</title><header><div role="heading" aria-level="1">{title}</div>'
                '<p>作者：编辑部</p><p>发布日期：2026年12月6日</p></header>' + html)
        for metadata in ("", "作者：编辑部", "作者：编辑部 发布日期：2026年12月6日",
                         "By Editorial Team, December 6, 2026"):
            with self.subTest(metadata=metadata):
                condensed_preview = " ".join(part for part in (title, metadata, exa_preview) if part)
                self._assert_preview_rejected(html, exa_rows=[{"title": title, "text": condensed_preview}],
                                              fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        long_title = "模型推理技术评估与测量结果分析" * 20
        bylines = ("作者：编辑部", "By Sarah Mitchell and Daniel Chen | Published December 6, 2026")
        for leading_lines, byline, trailing_lines in (
            ("", bylines[0], ""),
            ("", bylines[1], ""),
            ("", bylines[1], "## 继续阅读原文摘要\n\n"),
            ("", bylines[1], "继续阅读原文摘要\n---\n\n"),
            ("", bylines[1], "继续阅读原文摘要\n===\n\n"),
            ("## 技术研究网\n\n", bylines[1], ""),
            ("## 技术研究网\n\n", bylines[1], "## 继续阅读原文摘要\n\n日期：2026年12月6日\n\n"),
        ):
            with self.subTest(leading_lines=leading_lines, byline=byline, trailing_lines=trailing_lines):
                long_title_preview = f"{leading_lines}{long_title} {byline}\n\n{trailing_lines}{exa_preview}"
                self._assert_preview_rejected(html, exa_rows=[{"title": long_title, "text": long_title_preview}],
                                              fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        payload = html.encode()
        response = (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "
                    + str(len(payload)).encode() + b"\r\nConnection: close\r\n\r\n" + payload)
        # 已知预览之前的任意长说明，或无法与原文预览对齐的文本，都不能证明正文已恢复。
        for text in (
            f"{paragraphs[-1]}\n\n{long_title_preview}",
            "\n\n".join(paragraphs[5:]),
            f"{long_title_preview}\n\n{long_title}\n---",
        ):
            self._assert_preview_rejected(html, exa_rows=[{"text": text}],
                                          fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文")

        for separator in ("\n\n", " "):
            with self.subTest(continuation_separator=separator):
                connection, received = self.start_server(response)
                complete_text = f"{long_title_preview}{separator}{paragraphs[-1]}"
                with mock.patch.object(worker, "_resolve_public_ips", return_value=["127.0.0.1"]), \
                     mock.patch.object(worker, "_PinnedHTTPSConnection", connection), \
                     mock.patch.object(worker, "exa_request", return_value=[{"title": long_title, "text": complete_text}]) as exa:
                    result = worker.fetch_interpretation_source("https://example.com/article", exa_key="fixture")
                self.assertTrue(received.is_set())
                exa.assert_called_once()
                self.assertTrue(result["ok"], result["reason"])
                self.assertEqual(result["method"], "exa")
                self.assertIn(paragraphs[-1], result["body"])

    def test_horizontal_rules_and_long_access_prompts_preserve_preview_boundary(self):
        paragraphs = long_article_preview()
        preview = "\n\n".join(paragraphs[:5])
        prompt = ("Subscribe to continue reading this exclusive analysis and unlock full access "
                  "to all member-only technical reports.")
        sign_in = "Sign in to continue with your account and view all subscriber articles in the publication archive."
        article = "<article>" + "".join(f"<p>{line}</p>" for line in paragraphs[:5])
        for direct, content_type in (
            (f"{article}<hr><p>{prompt}</p></article>", "text/html"),
            (f"{article}<hr><p>{sign_in}</p><p>{prompt}</p></article>", "text/html"),
            (f"{preview}\r\n\r\n---\r\n\r\n{prompt}", "text/markdown"),
            (f"{preview}\n\n---\n\nSubscribe to continue reading", "text/markdown"),
        ):
            with self.subTest(content_type=content_type, continuation=False):
                self._assert_preview_rejected(
                    direct, content_type=content_type, exa_rows=[{"text": preview}],
                    fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文",
                )

            for recovered in (f"{preview}\n\n---\n\n{paragraphs[-1]}",
                              f"{preview}\n\n{paragraphs[-1]}\n\n---"):
                with self.subTest(content_type=content_type, continuation=True):
                    payload = direct.encode()
                    response = (f"HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n"
                                f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n").encode() + payload
                    connection, received = self.start_server(response)
                    with mock.patch.object(worker, "_resolve_public_ips", return_value=["127.0.0.1"]), \
                         mock.patch.object(worker, "_PinnedHTTPSConnection", connection), \
                         mock.patch.object(worker, "exa_request", return_value=[{"text": recovered}]) as exa:
                        result = worker.fetch_interpretation_source("https://example.com/article", exa_key="fixture")
                    self.assertTrue(received.is_set())
                    exa.assert_called_once()
                    self.assertTrue(result["ok"], result["reason"])
                    self.assertEqual(result["method"], "exa")
                    self.assertIn(paragraphs[-1], result["body"])

    def test_reflowed_quotation_does_not_move_the_preview_boundary(self):
        paragraphs = long_article_preview()
        discussion = "The access-control comparison measures separate authentication and authorization stages. " * 7
        quotations = (
            ('The banner says “for subscribers only” when an account lacks the required permission.',
             'The banner says “for subscribers only” when an account lacks the required permission.'),
            ("<strong>Subscribe to continue reading</strong> is the example shown in the interface.",
             "Subscribe to continue reading is the example shown in the interface."),
        )
        for html_quote, text_quote in quotations:
            article = "<article>" + "".join(f"<p>{line}</p>" for line in paragraphs[:4])
            article += f"<p>{html_quote} {discussion}</p>"
            reflowed_preview = "\n\n".join([*paragraphs[:4], text_quote, discussion])
            for html in (
                article + "<p>Subscribe to continue reading.</p></article>",
                article + ("<p>Sign in to continue to the technical report using your registered account.</p>"
                           "<p>Subscribe to continue reading and gain access to the complete technical report.</p></article>"),
                article + "</article><dialog open>Subscribe to continue reading</dialog>",
            ):
                with self.subTest(quotation=text_quote, in_article=html.endswith("</article>")):
                    self._assert_preview_rejected(
                        html, exa_rows=[{"text": reflowed_preview}],
                        fallback_reason="Exa 未能确认取得直连受限预览之后的实质正文",
                    )

                    payload = html.encode()
                    response = (f"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                                f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n").encode() + payload
                    connection, received = self.start_server(response)
                    recovered = f"{reflowed_preview}\n\n{paragraphs[-1]}"
                    with mock.patch.object(worker, "_resolve_public_ips", return_value=["127.0.0.1"]), \
                         mock.patch.object(worker, "_PinnedHTTPSConnection", connection), \
                         mock.patch.object(worker, "exa_request", return_value=[{"text": recovered}]) as exa:
                        result = worker.fetch_interpretation_source("https://example.com/article", exa_key="fixture")
                    self.assertTrue(received.is_set())
                    exa.assert_called_once()
                    self.assertTrue(result["ok"], result["reason"])
                    self.assertIn(paragraphs[-1], result["body"])

    def _assert_preview_rejected(self, page, *, exa_rows=(), fallback_reason="", content_type="text/html"):
        payload = page.encode()
        response = (f"HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n"
                    f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n").encode() + payload
        connection, received = self.start_server(response)
        with tempfile.TemporaryDirectory() as tmp:
            w = worker.Worker()
            w.proxy = mock.Mock()
            w.generation, w.lease_token = 1, "lease"
            w.report = mock.Mock()
            w.run_interpretation_preflight = mock.Mock()
            w.run_single_runner = mock.Mock()
            topic = {"id": 1, "publicId": "preview", "title": "解读", "body": "", "kind": "interpretation",
                     "interpretation": {"sourceUrl": "https://example.com/article",
                                        "runner": {"runnerType": "claude", "modelId": "model"}}}
            with mock.patch.object(worker, "HOME", Path(tmp)), \
                 mock.patch.dict(os.environ, {"EXA_API_KEY": "fixture"}), \
                 mock.patch.object(worker, "_resolve_public_ips", return_value=["127.0.0.1"]), \
                 mock.patch.object(worker, "_PinnedHTTPSConnection", connection), \
                 mock.patch.object(worker, "exa_request", return_value=exa_rows) as exa, \
                 mock.patch.object(worker, "api_retry") as fail:
                w.run_topic(topic, generation=1, lease_token="lease")
            self.assertTrue(received.is_set())
            exa.assert_called_once()
            w.run_single_runner.assert_not_called()
            fail.assert_called_once()
            self.assertEqual(fail.call_args.args[1], "/internal/worker/topics/1/fail")
            reason = fail.call_args.args[2]["message"]
            self.assertIn("付费墙", reason)
            if fallback_reason:
                self.assertIn(fallback_reason, reason)
            elif exa_rows:
                self.assertEqual(reason.count("页面显示登录墙或付费墙截断"), 2)

    def test_public_article_with_newsletter_footer_is_accepted_directly(self):
        article = "<article>" + "".join(f"<p>{line}</p>" for line in long_article_preview()) + "</article>"
        html = (article + "<footer><form>Our weekly newsletter is for subscribers only.</form></footer>"
                "<aside><button>Member-only story</button></aside>").encode()
        response = (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "
                    + str(len(html)).encode() + b"\r\nConnection: close\r\n\r\n" + html)
        connection, _ = self.start_server(response)
        result = self.fetch(connection)
        self.assertTrue(result["ok"], result["reason"])
        self.assertNotIn("newsletter", result["body"])

    def test_access_prompt_after_title_and_byline_blocks_both_channels(self):
        title = "A detailed technical assessment of browser identity and session recovery in production systems"
        byline = "Author: Example Staff, with contributions from the browser security and site reliability teams"
        date = "December 6, 2026 at 08:15 CST (updated to include the final evaluation results)"
        text = [title, byline, date, "Subscribe to continue reading", *long_article_preview()[:5]]
        page_title = f"{title} | 技术栏目 | 站点"
        html = (f"<title>{page_title}</title><article><h1>{title}</h1>"
                + "".join(f"<p>{line}</p>" for line in text[1:]) + "</article>").encode()
        response = (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "
                    + str(len(html)).encode() + b"\r\nConnection: close\r\n\r\n" + html)
        connection, _ = self.start_server(response)
        direct = self.fetch(connection)
        self.assertFalse(direct["ok"])
        self.assertIn("付费墙", direct["reason"])
        with mock.patch.object(worker, "exa_request", return_value=[{"text": "\n".join(text), "title": page_title}]):
            exa = worker._exa_fetch("https://example.com/article", "fixture")
        self.assertFalse(exa["ok"])
        self.assertIn("付费墙", exa["reason"])

    def test_tutorial_quoting_sign_in_prompt_is_accepted_by_both_channels(self):
        paragraphs = long_article_preview()[:5]
        self.assertLess(sum(map(len, paragraphs)), 1500)
        example = "Sign in to continue"
        for sample in (f"<pre>{example}</pre>", "<aside><p>Subscribe to continue reading</p></aside>",
                       '<aside><p>Subscribe to continue reading</p><a href="/subscribe">Subscribe now</a></aside>'):
            with self.subTest(sample=sample):
                html = ("<article>" + "".join(f"<p>{line}</p>" for line in paragraphs[:3])
                        + sample + "".join(f"<p>{line}</p>" for line in paragraphs[3:]) + "</article>").encode()
                response = (b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "
                            + str(len(html)).encode() + b"\r\nConnection: close\r\n\r\n" + html)
                connection, _ = self.start_server(response)
                direct = self.fetch(connection)
                self.assertTrue(direct["ok"], direct["reason"])
        exa_text = "\n".join([*paragraphs[:2], example, *paragraphs[2:]])
        with mock.patch.object(worker, "exa_request", return_value=[{"text": exa_text}]):
            exa = worker._exa_fetch("https://example.com/article", "fixture")
        self.assertTrue(exa["ok"], exa["reason"])

    def test_hidden_dialog_does_not_block_full_article(self):
        article = "<article>" + "".join(f"<p>{line}</p>" for line in long_article_preview()) + "</article>"
        for dialog in ("<dialog>Subscribe to continue reading</dialog>",
                       '<div role="dialog" hidden>Subscribe to continue reading</div>',
                       '<div role="dialog" aria-hidden="true">Subscribe to continue reading</div>',
                       '<form hidden><button>Subscribe to continue reading</button></form>'):
            with self.subTest(dialog=dialog):
                extracted = worker.extract_article_content(article + dialog)
                ok, reason = worker.validate_extracted_source(extracted["body"], visible_text=extracted["visible_text"],
                                                               access_text=extracted["access_text"])
                self.assertTrue(ok, reason)

    def test_cancelled_direct_fetch_does_not_start_exa(self):
        cancelled = threading.Event()
        def direct(*args, **kwargs):
            cancelled.set()
            return {"ok": False, "reason": "直连失败"}
        with mock.patch.object(worker, "_direct_fetch", side_effect=direct), \
             mock.patch.object(worker, "_exa_fetch") as exa:
            with self.assertRaises(worker.Cancelled):
                worker.fetch_interpretation_source("https://example.com/article", exa_key="fixture",
                                                   cancelled=cancelled.is_set)
        exa.assert_not_called()


class InterpretationCompletionErrorTest(unittest.TestCase):
    """站点 /complete 的 400 禁图应直接失败，422 格式错误才允许返工。"""

    def _run(self, statuses):
        w = worker.Worker()
        w.proxy = mock.Mock()
        w.report = mock.Mock()
        w.progress = mock.Mock(return_value={})
        w.interpretation_runner = mock.Mock(return_value={"runnerType": "claude", "modelId": "model"})
        w.run_interpretation_preflight = mock.Mock()
        w.build_interpretation_prompt = mock.Mock(return_value="prompt")
        w.build_interpretation_short_prompt = mock.Mock(return_value="short")
        w.run_single_runner = mock.Mock(return_value="# 解读\n\n正文")
        completes = []
        fail_calls = []
        state = {"i": 0}

        def fake_api(method, path, payload=None):
            if path.endswith("/complete"):
                completes.append(path)
                code = statuses[min(state["i"], len(statuses) - 1)]
                state["i"] += 1
                if code:
                    raise worker.ApiError("站点拒绝", code)
                return {}
            return {}

        def fake_retry(method, path, payload=None):
            if path.endswith("/fail"):
                fail_calls.append(payload)
            return {}

        topic = {
            "id": 1, "publicId": "interp", "title": "解读", "kind": "interpretation",
            "interpretation": {"sourceUrl": "https://example.com/a", "runner": {"runnerType": "claude", "modelId": "model"}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            wd = home / "work"
            wd.mkdir()
            with mock.patch.object(worker, "HOME", home), \
                 mock.patch.object(worker, "ensure_workdir", return_value=wd), \
                 mock.patch.object(worker, "fetch_interpretation_source",
                                   return_value={"ok": True, "body": "body", "method": "direct"}), \
                 mock.patch.object(worker, "safe_mkdirs"), mock.patch.object(worker, "safe_write"), \
                 mock.patch.object(worker, "detect_source_language", return_value="en"), \
                 mock.patch.object(worker, "check_interpretation_fences", return_value=(True, "", {}, "clean")), \
                 mock.patch.object(worker, "assert_contained"), \
                 mock.patch.object(worker, "api", side_effect=fake_api), \
                 mock.patch.object(worker, "api_retry", side_effect=fake_retry):
                w.run_topic(topic, generation=1, lease_token="lease")
        return w, completes, fail_calls

    def test_400_inline_image_stops_without_retry(self):
        w, completes, fail_calls = self._run([400])
        self.assertEqual(len(completes), 1)
        self.assertEqual(w.run_single_runner.call_count, 1)
        self.assertEqual(len(fail_calls), 1)
        self.assertIn("站点拒绝", str(fail_calls[0].get("message", "")))

    def test_422_format_error_retries_then_succeeds(self):
        w, completes, fail_calls = self._run([422, None])
        self.assertEqual(len(completes), 2)
        self.assertEqual(w.run_single_runner.call_count, 2)
        self.assertEqual(fail_calls, [])

    def test_422_exhausted_reports_failure(self):
        w, completes, fail_calls = self._run([422, 422])
        self.assertEqual(len(completes), worker.INTERP_MAX_ATTEMPTS)
        self.assertEqual(w.run_single_runner.call_count, worker.INTERP_MAX_ATTEMPTS)
        self.assertEqual(len(fail_calls), 1)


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

    def test_chinese_ignores_code_urls_like_site_language_profile(self):
        body = ("这是中文技术解读正文，讨论缓存、并发和索引。\n\n" * 30
                + "```python\nprint('only code not counted')\n```\n\n"
                + "`inline_code_only`\n\nhttps://example.com/very/long/url\n")
        ok, reason, _, _ = worker.check_interpretation_fences(body, "zh")
        self.assertTrue(ok, reason)
        code_only = "```python\n" + "print('code')\n" * 100 + "```\n\nhttps://example.com/x"
        bad, bad_reason, _, _ = worker.check_interpretation_fences(code_only, "zh")
        self.assertFalse(bad)
        self.assertIn("中文", bad_reason)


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


class RunnerCommandTest(unittest.TestCase):
    def test_runner_environment_is_scrubbed_after_launcher(self):
        fixtures = {
            "claude": {"type": "result", "is_error": False, "result": "正文"},
            "codex": {"type": "item.completed", "item": {"type": "agent_message", "text": "正文"}},
            "agy": {"status": "SUCCESS", "response": "正文"},
            "opencode": {"type": "text", "part": {"text": "正文"}},
        }
        polluted = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                    "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY",
                    "ROUTE_SECRET_FIXTURE", "OPENCODE_STATUS_FILE", "OPENCODE_USAGE_FILE")
        directories = {"CODEX_HOME": "/fixture/codex", "XDG_DATA_HOME": "/fixture/xdg"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for runner, event in fixtures.items():
                path = root / runner
                path.write_text("#!/usr/bin/env python3\nimport os, sys\n"
                                f"assert not any(key in os.environ for key in {polluted!r})\n"
                                f"assert all(os.environ.get(k) == v for k, v in {directories!r}.items())\n"
                                "if '--version' in sys.argv: print('2.0.1')\n"
                                f"else: print({json.dumps(event, ensure_ascii=False)!r})\n")
                path.chmod(0o755)
            def launcher(cmd, *_args):
                pollution = [f"{key}=fixture-secret" for key in polluted]
                login_paths = [f"{key}={value}" for key, value in directories.items()]
                return ["/usr/bin/env", *pollution, *login_paths, *cmd]

            with mock.patch.dict(os.environ, PATH=f"{root}{os.pathsep}{os.environ['PATH']}"), \
                 mock.patch.object(worker, "agent_command", side_effect=launcher), \
                 mock.patch.object(worker, "CLAUDE_BIN", "claude"):
                for runner in fixtures:
                    with self.subTest(runner=runner):
                        result = worker.Worker().run_single_runner(
                            {"runnerType": runner, "modelId": "fixture-model"}, "测试", root)
                        self.assertEqual(result, "正文")

    def test_compat_claude_uses_short_lived_loopback_credentials(self):
        seen = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.headers.get("x-api-key"), payload["model"]))
                body = json.dumps({"model": payload["model"]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(upstream.server_close)
        self.addCleanup(upstream.shutdown)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = root / "claude"
            cli.write_text("""#!/usr/bin/env python3
import json, os, shlex, subprocess, sys, urllib.request
settings = json.loads(sys.argv[sys.argv.index("--settings") + 1])
assert "ANTHROPIC_API_KEY" not in os.environ and "ANTHROPIC_AUTH_TOKEN" not in os.environ
token = subprocess.check_output(shlex.split(settings["apiKeyHelper"]), text=True).strip()
assert token != "fixture-upstream" and token not in sys.argv
with open("used-token", "w") as captured:
    captured.write(token)
model = sys.argv[sys.argv.index("--model") + 1]
base = settings["env"]["ANTHROPIC_BASE_URL"]
req = urllib.request.Request(base + "/v1/messages", data=json.dumps({"model": model}).encode(),
                             headers={"x-api-key": token, "Content-Type": "application/json"})
with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5) as response:
    assert json.load(response)["model"] == "upstream-model"
print(json.dumps({"type": "result", "is_error": False, "result": "正文"}))
""", encoding="utf-8")
            cli.chmod(0o755)
            route = {"id": "route-test", "version": "1", "credentialRef": "fixture",
                     "endpoint": f"http://127.0.0.1:{upstream.server_port}", "originVendor": "deepseek",
                     "modelFamily": "deepseek", "models": {"seat-model": {"upstreamModel": "upstream-model"}}}
            runner = {"runnerType": "claude", "modelId": "seat-model", "routeId": route["id"],
                      "routeRevision": "1", "route": {"id": route["id"]}}
            with mock.patch.dict(os.environ, {"ALLOW_HTTP_TEST": "1"}), \
                 mock.patch.object(worker, "AGENT_USER", ""), mock.patch.object(worker, "STATE_DIR", root), \
                 mock.patch.object(worker, "CLAUDE_BIN", str(cli)), \
                 mock.patch.object(worker, "load_registered_routes", return_value=[route]), \
                 mock.patch.object(worker, "load_route_secret", return_value="fixture-upstream"):
                w = worker.Worker()
                w.topic, w.lease_token, w.generation = {"publicId": "topic"}, "lease", 1
                w.proxy.start()
                try:
                    self.assertEqual(w.run_single_runner(runner, "提示词", root), "正文")
                    replay = urllib.request.Request(w.proxy.base_url + "/v1/messages", data=b"{}",
                                                    headers={"x-api-key": (root / "used-token").read_text()})
                    with self.assertRaises(urllib.error.HTTPError) as rejected:
                        urllib.request.build_opener(urllib.request.ProxyHandler({})).open(replay, timeout=5)
                    self.assertEqual(rejected.exception.code, 401)
                    rejected.exception.close()
                finally:
                    w.proxy.stop()
            self.assertEqual(list((root / "host-keys").glob("*.key")), [])
        self.assertEqual(seen, [("fixture-upstream", "upstream-model")])

    def test_all_generation_timeouts_reap_model_process_groups(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            code = """#!/usr/bin/env python3
import pathlib, subprocess, sys, time
if "--version" in sys.argv:
    print("2.0.1")
    sys.exit(0)
child = "import pathlib,time; pathlib.Path('ready').touch(); time.sleep(2); pathlib.Path('escaped').touch()"
subprocess.Popen([sys.executable, "-c", child])
while not pathlib.Path("ready").exists():
    time.sleep(0.01)
time.sleep(20)
"""
            for runner in ("claude", "codex", "agy", "opencode"):
                cli = root / runner
                cli.write_text(code, encoding="utf-8")
                cli.chmod(0o755)
            with mock.patch.dict(os.environ, PATH=f"{root}{os.pathsep}{os.environ['PATH']}"), \
                 mock.patch.object(worker, "CLAUDE_BIN", "claude"), \
                 mock.patch.object(worker, "AGENT_USER", ""), \
                 mock.patch.object(worker, "INTERP_STAGE_TIMEOUT", 1.3):
                for runner in ("claude", "codex", "agy", "opencode"):
                    with self.subTest(runner=runner):
                        wd = root / f"work-{runner}"
                        wd.mkdir()
                        with self.assertRaises(subprocess.TimeoutExpired):
                            worker.Worker().run_single_runner(
                                {"runnerType": runner, "modelId": "model"}, "测试", wd)
                        self.assertTrue((wd / "ready").exists())
                time.sleep(2)
                self.assertEqual(list(root.glob("work-*/escaped")), [])

    def test_opencode_v2_adds_standalone_and_keeps_v1_compatible(self):
        w = worker.Worker()
        wd = Path(tempfile.mkdtemp())
        calls = []

        def fake_agent(cmd, timeout, **kwargs):
            calls.append(list(cmd))
            if cmd[-2:] == ["opencode", "--version"]:
                return subprocess.CompletedProcess(cmd, 0, "", "opencode v2.0.31\n")
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"type": "text", "part": {"text": "正文"}}) + "\n", "")

        with mock.patch.object(worker, "run_agent", side_effect=fake_agent):
            self.assertEqual(w.run_single_runner({"runnerType": "opencode", "modelId": "m", "effort": "high"}, "p", wd, short_prompt="s"), "正文")
        self.assertIn("--standalone", calls[-1])
        calls.clear()

        def fake_v1(cmd, timeout, **kwargs):
            calls.append(list(cmd))
            if cmd[-2:] == ["opencode", "--version"]:
                return subprocess.CompletedProcess(cmd, 0, "opencode v1.2.0\n", "")
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"type": "text", "part": {"text": "正文"}}) + "\n", "")

        with mock.patch.object(worker, "run_agent", side_effect=fake_v1):
            self.assertEqual(w.run_single_runner({"runnerType": "opencode", "modelId": "m", "effort": "high"}, "p", wd, short_prompt="s"), "正文")
        self.assertNotIn("--standalone", calls[-1])
        self.assertIn("--variant", calls[-1])

    def test_glm_coding_plan_dispatches_namespaced_model_without_effort_suffix(self):
        # GLM Coding Plan 目录没有命名档位：effort 为 null 时不拼接 #variant，模型 ID 保留提供方命名空间
        w = worker.Worker()
        wd = Path(tempfile.mkdtemp())
        calls = []

        def fake_agent(cmd, timeout, **kwargs):
            calls.append(list(cmd))
            if cmd[-2:] == ["opencode", "--version"]:
                return subprocess.CompletedProcess(cmd, 0, "", "opencode v2.0.31\n")
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"type": "text", "part": {"text": "正文"}}) + "\n", "")

        binding = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
                   "upstreamProviderId": "zhipuai-coding-plan", "originVendor": "zhipu", "modelFamily": "glm",
                   "canonicalOriginKey": "zhipu:glm"}
        with mock.patch.object(worker, "run_agent", side_effect=fake_agent):
            self.assertEqual(w.run_single_runner(binding, "p", wd, short_prompt="s"), "正文")
        self.assertIn("--standalone", calls[-1])
        self.assertEqual(calls[-1][calls[-1].index("--model") + 1], "zhipuai-coding-plan/glm-5.4")
        self.assertNotIn("--variant", calls[-1])


class SeatsConfigTest(unittest.TestCase):
    def test_locked_v2_structure_and_roles_for_all_four_runners(self):
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text())
        runners = [
            {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high", "routeId": "native", "routeRevision": "1",
             "originVendor": "anthropic", "modelFamily": "claude", "canonicalOriginKey": "anthropic:claude", "originAssurance": "approved-route"},
            {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high", "routeId": "native", "routeRevision": "1",
             "originVendor": "openai", "modelFamily": "gpt", "canonicalOriginKey": "openai:gpt", "originAssurance": "approved-route"},
            {"runnerType": "agy", "modelId": "gemini-3.8-flash-high", "effort": "high", "routeId": "native", "routeRevision": "1",
             "originVendor": "google", "modelFamily": "gemini", "canonicalOriginKey": "google:gemini", "originAssurance": "approved-route"},
            {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
             "upstreamProviderId": "opencode-go", "routeId": "native", "routeRevision": "1",
             "originVendor": "zhipu", "modelFamily": "glm", "canonicalOriginKey": "zhipu:glm", "originAssurance": "approved-route"},
        ]
        for runner in runners:
            with self.subTest(runner=runner["runnerType"]):
                seats_doc, plan = worker.build_interpretation_seats_config(runner, defaults)
                self.assertEqual(seats_doc["version"], 1)
                self.assertEqual(len(seats_doc["seats"]), 5)
                self.assertIsInstance(plan, list)
                self.assertEqual(len(plan), 6)
                self.assertEqual(plan[-1]["seat"], "chair-synthesis")
                for seat in seats_doc["seats"]:
                    self.assertIn("votingPolicy", seat)
                    self.assertEqual(seat["model"], runner["modelId"])
                    self.assertEqual(seat["effort"], runner["effort"])
                    self.assertEqual(seat["modelFamily"], runner["modelFamily"])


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

    def test_merge_backfills_legacy_checked_at(self):
        prev = {"at": "2026-01-01T00:00:00Z", "providers": {"Claude": {"level": 1, "label": "有风险", "lines": ["a"]},
                                                           "OpenCode": {"level": 0, "label": "可用", "lines": ["b"]}}}
        parsed = {"providers": {"Claude": {"level": 0, "label": "可用", "lines": ["c"]}}}
        merged = worker.merge_preflight_snapshot(prev, parsed, checked_providers=["Claude"],
                                                 at="2026-01-02T00:00:00Z", stage="interpret", code=0)
        self.assertEqual(merged["providers"]["OpenCode"]["checkedAt"], "2026-01-01T00:00:00Z")


class StructuredErrorTest(unittest.TestCase):
    def test_claude_is_error_keeps_structured_text(self):
        with self.assertRaises(RuntimeError) as ctx:
            worker.parse_claude_interpretation_output(json.dumps({"is_error": True, "result": "You've hit your usage limit"}))
        self.assertIn("usage limit", str(ctx.exception))

    def test_agy_failure_keeps_structured_text(self):
        with self.assertRaises(RuntimeError) as ctx:
            worker.parse_agy_output(json.dumps({"status": "FAILED", "error": "QUOTA_EXHAUSTED"}))
        self.assertIn("QUOTA_EXHAUSTED", str(ctx.exception))

    def test_invalid_json_is_runtime_error(self):
        for parser in (worker.parse_claude_interpretation_output, worker.parse_agy_output):
            with self.assertRaises(RuntimeError):
                parser("not-json")

    def test_runner_error_detail_keeps_both_streams(self):
        proc = subprocess.CompletedProcess([], 1, '{"error":"QUOTA_EXHAUSTED"}', "ordinary log line")
        detail = worker.runner_error_detail(proc)
        self.assertIn("QUOTA_EXHAUSTED", detail)
        self.assertIn("ordinary log line", detail)


class BalanceSnapshotTest(unittest.TestCase):
    def test_sanitize_drops_upstream_error_and_credentials(self):
        raw = {
            "is_available": True,
            "api_key": "SENTINEL_CREDENTIAL_VALUE",
            "error": "upstream echoed SENTINEL_CREDENTIAL_VALUE",
            "balance_infos": [{"currency": "CNY", "total_balance": "100.00", "prompt": "SENTINEL_CREDENTIAL_VALUE"}],
        }
        clean = worker.sanitize_balance_snapshot(raw)
        text = json.dumps(clean)
        self.assertNotIn("SENTINEL_CREDENTIAL_VALUE", text)
        self.assertNotIn("error", clean)
        self.assertEqual(clean["balance_infos"][0]["total_balance"], "100.00")

    def test_balance_fingerprint_uses_frozen_account_values(self):
        payload = {"status": "ok", "balance": {"balance_infos": [{"total_balance": "100.00"}]}}
        self.assertEqual(worker._balance_fingerprint("deepseek", payload), ["账户余额（CNY）：总额 ¥100.00（充值 ¥0.00，赠送 ¥0.00）"])
        payload = {"status": "ok", "balance": {"data": {"rolling_5h": {"used_percent": 10.0}}}}
        self.assertEqual(worker._balance_fingerprint("opencode", payload), ["5 小时滚动用量：已用 10.0%"])
        payload = {"status": "ok", "balance": {"data": {"rolling_5h": {"used_percent": 12.34}}}}
        self.assertEqual(worker._balance_fingerprint("opencode", payload), ["5 小时滚动用量：已用 12.3%"])


class CompatRouteGuardTest(unittest.TestCase):
    def route(self):
        return {"id": "route-opencode-compat", "version": "3", "endpoint": "https://opencode.example",
                "credentialRef": "cred-oc", "originVendor": "deepseek", "modelFamily": "deepseek",
                "models": {"deepseek-v4-pro": {"upstreamModel": "deepseek-v4-pro", "originVendor": "deepseek", "modelFamily": "deepseek"}}}

    def runner(self):
        route = self.route()
        return {"runnerType": "claude", "modelId": "deepseek-v4-pro", "routeId": route["id"], "routeRevision": "3",
                "route": {"id": route["id"], "version": "3", "endpoint": route["endpoint"], "credentialRef": route["credentialRef"],
                          "models": route["models"]}}

    def test_requires_local_registration(self):
        with mock.patch.object(worker, "load_registered_routes", return_value=[]):
            with self.assertRaises(RuntimeError):
                worker.Worker()._interpretation_compat_route(self.runner())

    def test_rejects_endpoint_or_model_mapping_drift(self):
        changed = self.route()
        changed["endpoint"] = "https://other.example"
        with mock.patch.object(worker, "load_registered_routes", return_value=[changed]):
            with self.assertRaises(RuntimeError):
                worker.Worker()._interpretation_compat_route(self.runner())
        changed = self.route()
        changed["models"]["deepseek-v4-pro"]["upstreamModel"] = "different-model"
        with mock.patch.object(worker, "load_registered_routes", return_value=[changed]):
            with self.assertRaises(RuntimeError):
                worker.Worker()._interpretation_compat_route(self.runner())

    def test_accepts_matching_registration(self):
        with mock.patch.object(worker, "load_registered_routes", return_value=[self.route()]):
            self.assertEqual(worker.Worker()._interpretation_compat_route(self.runner())["id"], "route-opencode-compat")

    def test_accepts_omitted_model_fields_filled_by_route_defaults(self):
        route = self.route()
        route["models"]["deepseek-v4-pro"] = {}
        runner = self.runner()
        runner["route"]["models"]["deepseek-v4-pro"] = {
            "upstreamModel": "deepseek-v4-pro", "originVendor": "deepseek", "modelFamily": "deepseek",
        }
        with mock.patch.object(worker, "load_registered_routes", return_value=[route]):
            self.assertEqual(worker.Worker()._interpretation_compat_route(runner)["id"], "route-opencode-compat")

    def test_accepts_wildcard_mapping_with_site_defaults(self):
        route = self.route()
        route["models"] = {"*": {}}
        runner = self.runner()
        runner["route"]["models"] = {"*": {"upstreamModel": "*", "originVendor": "deepseek", "modelFamily": "deepseek"}}
        with mock.patch.object(worker, "load_registered_routes", return_value=[route]):
            normalized = worker.Worker()._interpretation_compat_route(runner)
        self.assertIn("*", normalized["models"])
        self.assertEqual(normalized["models"]["*"]["upstreamModel"], "*")
        self.assertNotIn("deepseek-v4-pro", normalized["models"])


class InterpretationPreflightTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / "scripts").mkdir(parents=True)
        (self.home / "scripts" / "quota-preflight.sh").write_text("#!/bin/bash\nexit 0\n")
        self.wd = self.home / "debates" / "001-sota-interp"
        self.wd.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def test_isolates_balance_sources_and_clears_temp_snapshot(self):
        route = CompatRouteGuardTest().route()
        runner = {"runnerType": "claude", "modelId": "deepseek-v4-pro", "routeId": route["id"], "routeRevision": "3",
                  "route": {"id": route["id"], "version": "3", "endpoint": route["endpoint"], "credentialRef": route["credentialRef"]}}
        captured = {}

        def fake_agent(cmd, timeout, cwd=None, input_text=None, env=None, user=None, cancelled=None,
                       cleanup_timeout=None, deadline=None):
            if cmd and cmd[-1].startswith("command -v "):
                return subprocess.CompletedProcess(cmd, 0, "", "")
            captured["cmd"] = list(cmd)
            captured["env"] = dict(env or {})
            path = next(arg.split("=", 1)[1] for arg in cmd if arg.startswith("QUOTA_RESULT_FILE="))
            Path(path).write_text(json.dumps({
                "providers": ["claude"], "seat_level": 0, "quota_level": 0, "config_level": 0, "overall": 0,
                "details": {"Claude": {"level": 0, "lines": ["数据来源：OpenCode 官方 API（实时，不消耗额度）", "5 小时滚动用量：已用 10.0%"]}},
            }), encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, "Claude：✅ 可用\n", "")

        w = worker.Worker()
        w.proxy = mock.MagicMock()
        base_env = {"OPENCODE_BALANCE_FILE": "/unrelated", "DEEPSEEK_BALANCE_FILE": "/unrelated",
                    "QUOTA_DEEPSEEK_BALANCE_FILE": "/unrelated", "QUOTA_DEEPSEEK_API_KEY": "secret",
                    "DEEPSEEK_API_KEY": "secret", "OPENCODE_API_KEY": "secret", "ANTHROPIC_API_KEY": "secret"}
        with mock.patch.object(worker, "HOME", self.home), \
             mock.patch.object(w, "_interpretation_compat_route", return_value=route), \
             mock.patch.object(w, "_interpretation_balance_payload", return_value=(
                 "opencode", {"status": "ok", "balance": {"data": {"rolling_5h": {"used_percent": 10.0}}}})), \
             mock.patch.object(worker, "build_interpretation_seats_config", return_value=({"version": 1, "seats": []}, [])), \
             mock.patch.object(worker, "run_agent", side_effect=fake_agent), \
             mock.patch.dict(os.environ, base_env, clear=False):
            w.run_interpretation_preflight(self.wd, runner)
        joined_cmd = " ".join(captured["cmd"])
        self.assertIn("OPENCODE_BALANCE_FILE=", joined_cmd)
        self.assertNotIn("DEEPSEEK_BALANCE_FILE=", joined_cmd)
        self.assertNotIn("QUOTA_DEEPSEEK_API_KEY=", joined_cmd)
        self.assertNotIn("QUOTA_DEEPSEEK_API_KEY", worker._INTERPRETATION_ENV_KEYS)
        for key in ("DEEPSEEK_API_KEY", "OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "QUOTA_DEEPSEEK_BALANCE_FILE"):
            self.assertNotIn(key, captured["env"])
        # 本轮临时余额快照用完即删，不留在模型用户可读目录。
        self.assertEqual(list((self.wd / "sota").glob("interp-*-balance-*.json")), [])

    def native_runner(self):
        return {"runnerType": "opencode", "modelId": "opencode-go/glm-5.3", "effort": "high",
                "upstreamProviderId": "opencode-go", "routeId": "native"}

    def run_native_usage_case(self, usage, wait=False, runner=None, snapshot_code=0,
                              config_level=0, stdout="结论：可以开始\n", short_line=None, manual=None):
        calls = []
        runner = runner or self.native_runner()
        normalized = worker.opencode_model_provider(runner)[1] or runner.get("modelId")

        def fake_agent(cmd, timeout, cwd=None, input_text=None, env=None, user=None, cancelled=None,
                       cleanup_timeout=None, deadline=None):
            if cmd and cmd[-1].startswith("command -v "):
                return subprocess.CompletedProcess(cmd, 0, "", "")
            calls.append(cmd)
            target = next(a.split("=", 1)[1] for a in cmd if a.startswith("QUOTA_RESULT_FILE="))
            Path(target).write_text(json.dumps({
                "providers": ["opencode"], "seat_level": 0, "quota_level": 0,
                "config_level": config_level, "overall": max(config_level, 0),
                "opencode_specs": [normalized],
                "details": {"OpenCode": {"level": 2 if short_line else 0, "lines": [
                    f"本轮 OpenCode 席位机型：{normalized}",
                    f"机型 {normalized}：" + (short_line or "短请求探测成功（仅验证可用性，无法得知剩余量）")]}},
            }), encoding="utf-8")
            return subprocess.CompletedProcess(cmd, snapshot_code, stdout, "")

        w = worker.Worker()
        w.proxy = mock.MagicMock()
        with mock.patch.object(worker, "HOME", self.home), \
             mock.patch.object(worker, "query_native_usage", return_value=usage) as query, \
             mock.patch.object(worker, "build_interpretation_seats_config", return_value=({"version": 1, "seats": []}, [])) as seats_builder, \
             mock.patch.object(worker, "run_agent", side_effect=fake_agent), \
             mock.patch.object(w, "sleep_until", side_effect=worker.Cancelled) as sleep, \
             mock.patch.object(w, "report"):
            if wait:
                with self.assertRaises(worker.Cancelled):
                    w.run_interpretation_preflight(self.wd, runner)
            else:
                result = w.run_interpretation_preflight(self.wd, runner, manual=manual)
                if manual:
                    return result["snapshot"]
        return w, calls, sleep, query, seats_builder

    def test_native_usage_high_percent_still_runs_short_request_and_stays_risk(self):
        usage = {"provider": "opencode-go", "status": "ok", "windows": [
            {"id": "monthly", "usedPercent": 100, "resetsAt": 1767225600, "limited": False}]}
        w, calls, sleep, query, _ = self.run_native_usage_case(usage)
        self.assertEqual(len(calls), 1, "纯高百分比不得跳过短请求")
        sleep.assert_not_called()
        query.assert_called_once()
        entry = w.preflight["providers"]["OpenCode"]
        self.assertEqual(entry["level"], 1)
        self.assertIn("Extra Usage", "\n".join(entry["lines"]))
        self.assertIn("短请求探测成功", "\n".join(entry["lines"]))
        self.assertNotIn("⛔", "\n".join(entry["lines"]))

    def test_native_usage_explicit_limit_blocks_and_keeps_reset(self):
        usage = {"provider": "opencode-go", "status": "rate_limited", "reason": "http_429", "windows": [
            {"id": "weekly", "usedPercent": 100, "resetsAt": 1767225600, "limited": True}]}
        w, calls, sleep, _, _ = self.run_native_usage_case(usage, wait=True)
        self.assertEqual(len(calls), 1)
        self.assertEqual(w.preflight["providers"]["OpenCode"]["level"], 2)
        lines = w.preflight["providers"]["OpenCode"]["lines"]
        self.assertTrue(lines[0].startswith("⛔"))
        self.assertIn("额度耗尽", lines[0])
        self.assertIn("重置", lines[0])
        self.assertNotIn("⛔", lines[1], "Provider 摘要不得携带阻塞标记")

    def test_native_single_runner_snapshot_preserves_complete_quota_evidence(self):
        now = int(time.time() // 60 * 60)
        early, late = now + 3600, now + 7200
        short_line = "探测执行失败：[1308] 已达到使用上限，" + worker.format_usage_reset(late)
        for go_reset, expected in ((None, None), (early, late)):
            usage = {"status": "rate_limited", "reason": "http_429", "limitResets": [go_reset], "windows": []}
            for manual in (None, {"deadline": time.monotonic() + 120}):
                with self.subTest(go_reset=go_reset, manual=bool(manual)):
                    result = self.run_native_usage_case(usage, wait=not manual, snapshot_code=2,
                                                        short_line=short_line, manual=manual)
                    snapshot = result if manual else result[0].preflight
                    entry = snapshot["providers"]["OpenCode"]
                    self.assertNotIn("_blocking_reset", entry)
                    self.assertEqual(worker.preflight_resume_at(snapshot, now=now), expected)
                    self.assertIn(worker.format_usage_reset(late) if expected else "恢复时间未知", entry["lines"][0])
                    self.assertNotIn(worker.format_usage_reset(early), entry["lines"][0])

    def test_native_usage_recomputes_snapshot_conclusion_despite_synthetic_script_output(self):
        # 合成席位计划的插件配置项会让锁定脚本退出 2 并输出「不建议开始/有风险」；
        # 范围、席位和机型校验通过后，快照必须按目标最终等级重算，不能被脚本原文覆盖。
        usage = {"provider": "opencode-go", "status": "ok", "windows": [
            {"id": "monthly", "usedPercent": 100, "resetsAt": 1767225600, "limited": False}]}
        w, calls, sleep, _, _ = self.run_native_usage_case(
            usage, snapshot_code=2, config_level=2, stdout="结论：可以开始\n")
        entry = w.preflight["providers"]["OpenCode"]
        self.assertEqual((entry["level"], w.preflight["code"], w.preflight["conclusion"]),
                         (1, 1, "有风险，建议确认后再开始"), w.preflight)
        self.assertLessEqual(entry["level"], 1, "合成插件配置不得把目标快照升成不可用")

    def test_native_usage_auth_failure_does_not_skip_short_request(self):
        usage = {"provider": "opencode-go", "status": "auth", "reason": "http_403", "windows": []}
        w, calls, sleep, _, _ = self.run_native_usage_case(usage)
        self.assertEqual(len(calls), 1)
        sleep.assert_not_called()
        entry = w.preflight["providers"]["OpenCode"]
        self.assertEqual(entry["level"], 1)
        self.assertIn("认证失败", "\n".join(entry["lines"]))
        self.assertIn("短请求探测成功", "\n".join(entry["lines"]))

    def test_native_usage_normalizes_legacy_split_binding_and_syncs_conclusion(self):
        legacy = {"runnerType": "opencode", "modelId": "glm-5.3", "effort": "high",
                  "upstreamProviderId": "opencode-go", "routeId": "native"}
        usage = {"provider": "opencode-go", "status": "rate_limited", "windows": [
            {"id": "weekly", "usedPercent": 100, "resetsAt": 1767225600, "limited": True}]}
        w, calls, sleep, _, seats_builder = self.run_native_usage_case(usage, wait=True, runner=legacy)
        self.assertIn("OPENCODE_SPECS=opencode-go/glm-5.3", " ".join(calls[0]))
        self.assertIn("SOTA_OPENCODE_EFFORT=high", " ".join(calls[0]),
                      "冻结档位必须传给模型侧包装器，实际短请求才能校验同一档位")
        self.assertNotIn("#high", " ".join(calls[0]),
                         "OPENCODE_SPECS 按锁定脚本契约只传模型 ID；档位由模型侧包装器注入")
        self.assertEqual(seats_builder.call_args.args[0]["modelId"], "opencode-go/glm-5.3")
        entry = w.preflight["providers"]["OpenCode"]
        self.assertEqual(entry["level"], 2)
        self.assertEqual(w.preflight["conclusion"], "不建议开始")
        self.assertEqual(w.preflight["code"], 2)

    def test_exhausted_balance_merges_snapshot_before_waiting(self):
        route = CompatRouteGuardTest().route()
        runner = {"runnerType": "claude", "modelId": "deepseek-v4-pro", "routeId": route["id"], "routeRevision": "3",
                  "route": {"id": route["id"], "version": "3", "endpoint": route["endpoint"], "credentialRef": route["credentialRef"]}}
        w = worker.Worker()
        w.proxy = mock.MagicMock()
        w.preflight = {"at": "2026-01-01T00:00:00Z", "providers": {"OpenCode": {"level": 0, "label": "可用", "lines": ["b"]}}}

        def stop_wait(_until):
            raise RuntimeError("stop-after-wait")

        with mock.patch.object(worker, "HOME", self.home), \
             mock.patch.object(w, "_interpretation_compat_route", return_value=route), \
             mock.patch.object(w, "_interpretation_balance_payload", return_value=(
                 "deepseek", {"status": "ok", "balance": {"is_available": False, "balance_infos": []}})), \
             mock.patch.object(worker, "build_interpretation_seats_config", return_value=({"version": 1, "seats": []}, [])), \
             mock.patch.object(worker, "run_agent", return_value=subprocess.CompletedProcess([], 0, "", "")), \
             mock.patch.object(w, "sleep_until", side_effect=stop_wait), \
             mock.patch.object(w, "report"):
            with self.assertRaises(RuntimeError):
                w.run_interpretation_preflight(self.wd, runner)
        self.assertEqual(w.preflight["providers"]["Claude"]["level"], 2)
        self.assertTrue(w.preflight["providers"]["Claude"].get("checkedAt"))
        self.assertNotEqual(w.preflight["providers"]["Claude"]["checkedAt"], "2026-01-01T00:00:00Z")
        self.assertEqual(w.preflight["providers"]["OpenCode"]["checkedAt"], "2026-01-01T00:00:00Z")

    def topic(self):
        return {"id": 1, "publicId": "interp-1", "title": "解读", "kind": "interpretation",
                "interpretation": {"sourceUrl": "https://example.com/a", "sourceUrlNorm": "https://example.com/a",
                                   "runner": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "routeId": "native"},
                                   "formatSpec": {"spec_markdown": "# 规约"}}}

    def test_source_fetch_failure_never_starts_runner(self):
        w = worker.Worker()
        w.proxy = mock.MagicMock()
        w.generation, w.lease_token = 1, "lease"
        w.report = mock.MagicMock()
        w.run_interpretation_preflight = mock.MagicMock()
        runner = mock.MagicMock()
        with mock.patch.object(worker, "HOME", self.home), \
             mock.patch.object(worker, "ensure_workdir", return_value=self.wd), \
             mock.patch.object(worker, "fetch_interpretation_source", return_value={"ok": False, "reason": "登录墙"}), \
             mock.patch.object(w, "run_single_runner", runner), \
             mock.patch.object(worker, "api_retry") as fail_api:
            w.run_interpretation_topic(self.topic())
        runner.assert_not_called()
        fail_api.assert_called_once()
        self.assertIn("/fail", fail_api.call_args[0][1])

    def test_paywall_preview_and_empty_exa_never_start_runner(self):
        preview = "<article>" + "".join(f"<p>{line}</p>" for line in long_article_preview())
        direct = worker.extract_article_content(preview + "</article><dialog open>Subscribe to continue reading</dialog>")
        ok, reason = worker.validate_extracted_source(direct["body"], visible_text=direct["visible_text"],
                                                      access_text=direct["access_text"])
        self.assertFalse(ok)
        w = worker.Worker()
        w.proxy = mock.MagicMock()
        w.generation, w.lease_token = 1, "lease"
        w.report = mock.Mock()
        w.run_interpretation_preflight = mock.Mock()
        w.run_single_runner = mock.Mock()
        with mock.patch.dict(os.environ, {"EXA_API_KEY": "fixture"}), \
             mock.patch.object(worker, "HOME", self.home), mock.patch.object(worker, "ensure_workdir", return_value=self.wd), \
             mock.patch.object(worker, "_direct_fetch", return_value={"ok": ok, "reason": reason}), \
             mock.patch.object(worker, "exa_request", return_value=[]) as exa, \
             mock.patch.object(worker, "api_retry") as fail:
            w.run_interpretation_topic(self.topic())
        exa.assert_called_once()
        w.run_single_runner.assert_not_called()
        self.assertIn("付费墙", fail.call_args.args[2]["message"])

    def test_execution_quota_uses_only_its_own_retry_budget(self):
        output = "# 中文解读\n\n" + "这是完整中文正文。" * 30
        quota = worker.QuotaExhaustedError("额度不足")
        ordinary = RuntimeError("普通执行失败")
        cases = [
            ("ordinary", [ordinary] * worker.INTERP_MAX_ATTEMPTS, 0, "/fail"),
            ("recovers", [quota, output], 1, "/complete"),
            ("exhausted", [quota] * (worker.INTERP_MAX_EXEC_QUOTA_RETRIES + 1), worker.INTERP_MAX_EXEC_QUOTA_RETRIES, "/fail"),
        ]
        for name, results, waits, endpoint in cases:
            with self.subTest(name=name), mock.patch.object(worker, "HOME", self.home), \
                 mock.patch.object(worker, "ensure_workdir", return_value=self.wd), \
                 mock.patch.object(worker, "assert_contained"), \
                 mock.patch.object(worker, "fetch_interpretation_source", return_value={
                     "ok": True, "body": "已抓取的中文原文。" * 30, "method": "direct"}), \
                 mock.patch.object(worker, "api") as api, mock.patch.object(worker, "api_retry") as fail:
                w = worker.Worker()
                w.proxy = mock.MagicMock()
                w.generation, w.lease_token = 1, "lease"
                w.report = mock.Mock()
                w.sleep_until = mock.Mock()
                w.run_interpretation_preflight = mock.Mock()
                w.run_single_runner = mock.Mock(side_effect=results)
                w.run_interpretation_topic(self.topic())
                self.assertEqual(w.sleep_until.call_count, waits)
                self.assertEqual(w.run_interpretation_preflight.call_count, waits + 1)
                self.assertEqual(w.run_single_runner.call_count, len(results))
                target = api if endpoint == "/complete" else fail
                target.assert_called_once()
                self.assertTrue(target.call_args.args[1].endswith(endpoint))

    def test_preflight_cancel_does_not_enter_quota_wait(self):
        w = worker.Worker()
        w.sleep_until = mock.Mock()
        runner = {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "routeId": "native",
                  "originVendor": "anthropic", "modelFamily": "claude"}
        def fake_agent(cmd, timeout, **kwargs):
            if cmd[-1].startswith("command -v "):
                return subprocess.CompletedProcess(cmd, 0, "", "")
            w.cancel.set()
            self.assertTrue(kwargs["cancelled"]())
            raise subprocess.TimeoutExpired(cmd, timeout)

        with mock.patch.object(worker, "HOME", self.home), mock.patch.object(worker, "run_agent", side_effect=fake_agent):
            with self.assertRaises(worker.Cancelled):
                w.run_interpretation_preflight(self.wd, runner)
        w.sleep_until.assert_not_called()

    def test_complete_returns_fenced_output_with_source_language(self):
        w = worker.Worker()
        w.proxy = mock.MagicMock()
        w.generation, w.lease_token = 1, "lease"
        w.report = mock.MagicMock()
        w.run_interpretation_preflight = mock.MagicMock()
        text = "# 双语解读\n\n```en\nEnglish body\n```\n\n```zh\n中文正文\n```\n"
        completed = {}
        def fake_api(method, path, payload=None, timeout=30):
            if path.endswith("/complete"):
                completed.update(payload or {})
                return {"ok": True}
            return {}
        with mock.patch.object(worker, "HOME", self.home), \
             mock.patch.object(worker, "ensure_workdir", return_value=self.wd), \
             mock.patch.object(worker, "assert_contained"), \
             mock.patch.object(worker, "fetch_interpretation_source", return_value={"ok": True, "body": "English article body " * 30, "method": "direct"}), \
             mock.patch.object(w, "run_single_runner", return_value=text), \
             mock.patch.object(worker, "api", side_effect=fake_api):
            w.run_interpretation_topic(self.topic())
        self.assertEqual(completed.get("sourceLang"), "en")
        self.assertIn("```en", completed.get("markdown", ""))


if __name__ == "__main__":
    unittest.main()

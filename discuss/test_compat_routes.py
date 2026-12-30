#!/usr/bin/env python3
"""讨论组兼容路由、受控回环代理与第三方核验异议全流程测试"""

import copy
import hashlib
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("WORKER_STATE_DIR", tempfile.mkdtemp(prefix="worker-state-"))
os.environ.setdefault("WORKER_USAGE_SNAPSHOTS", "0")
os.environ.setdefault("DISCUSSION_SCRIPTS_DIR", str(Path(__file__).resolve().parent / "fixtures" / "fake-codex-review"))
import worker


class LoopbackProxyTests(unittest.TestCase):
    def setUp(self):
        self.env_patcher = patch.dict(os.environ, {"ALLOW_HTTP_TEST": "1"})
        self.env_patcher.start()
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name)
        self.proxy = worker.LoopbackProxy(self.state_dir)
        self.proxy.start()
        # 禁用环境中的 HTTP_PROXY 以便直连 127.0.0.1 回环代理
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def tearDown(self):
        self.proxy.stop()
        self.tmp.cleanup()
        self.env_patcher.stop()

    def test_zhipu_proxy_and_usage_boundary(self):
        paths = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                paths.append(self.path)
                self.send_response(429)
                self.send_header("X-Private", "sentinel")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"code": business_code, "message": "sentinel"}}).encode())

            def do_GET(self):
                paths.append(self.path)
                if self.path == "/slow":
                    time.sleep(0.5)
                    return
                self.send_response(302 if self.path == "/redirect" else 200)
                self.send_header("Location", "/forbidden")
                self.end_headers()
                if self.path == "/redirect":
                    return
                self.wfile.write(b'{"code":401,"success":false}' if self.path == "/auth" else b" " * 1048577)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}"
        route = {"id": worker.ZHIPU_ROUTE, "originVendor": "zhipu", "modelFamily": "glm",
                 "endpoint": base, "originAssurance": "approved-route", "credentialRef": "cred-zhipu-compat",
                 "models": {"glm-test": {"upstreamModel": "glm-test"}}}
        with patch.object(worker, "OFFICIAL_ZHIPU_ENDPOINT", base), patch.object(worker, "load_route_secret", return_value="synthetic"):
            token = self.proxy.issue_token("topic", 1, "lease", "r1", 1, 1, "verifier", "glm-test", route, call_id="req")
            business_code = 1308
            req = urllib.request.Request(self.proxy.base_url + "/v1/messages", data=b'{"model":"glm-test"}',
                                         headers={"x-api-key": token, "Content-Type": "application/json"})
            with self.assertRaises(urllib.error.HTTPError) as cm:
                self.opener.open(req, timeout=5)
            with cm.exception as exc:
                self.assertEqual(exc.code, 429)
                body = exc.read().decode()
                self.assertIn("1308", body)
                self.assertNotIn("sentinel", body + str(exc.headers))
            business_code = 1309
            with self.assertRaises(urllib.error.HTTPError) as cm:
                self.opener.open(req, timeout=5)
            with cm.exception as exc:
                self.assertNotRegex(exc.read().decode(), "1309|sentinel")
            with patch.object(urllib.request, "build_opener") as opener:
                opener.return_value.open.side_effect = OSError("sentinel")
                with self.assertRaises(urllib.error.HTTPError) as cm:
                    self.opener.open(req, timeout=5)
                with cm.exception as exc:
                    self.assertEqual(json.load(exc)["error"]["message"], "Zhipu upstream unavailable")
        for path, status in (("/auth", "auth"), ("/redirect", "unknown"), ("/large", "unknown")):
            with patch.object(worker, "ZHIPU_USAGE_URL", base + path):
                self.assertEqual(worker.fetch_zhipu_balance("synthetic")["status"], status)
        self.assertEqual(paths, ["/v1/messages", "/v1/messages", "/auth", "/redirect", "/large"])
        with patch.object(worker, "ZHIPU_USAGE_URL", base + "/slow"):
            started = time.monotonic()
            self.assertEqual(worker.fetch_zhipu_balance("synthetic", timeout=0.1)["status"], "unknown")
            self.assertLess(time.monotonic() - started, 0.45)
            with patch.object(worker, "OFFICIAL_ZHIPU_ENDPOINT", base), patch.object(worker, "load_route_secret", return_value="synthetic"):
                with self.assertRaises(worker.Cancelled):
                    worker.zhipu_snapshot(route, cancelled=lambda: True)
        with patch.object(worker, "load_route_secret") as secret:
            with self.assertRaises(worker.RouteConfigurationError):
                worker.zhipu_snapshot(route)
            secret.assert_not_called()

    def test_zhipu_windows_and_account_boundaries(self):
        def sample(value, reset=1900000000000):
            return worker.parse_zhipu_balance({"code": 200, "success": True, "data": {"limits": [
                {"type": "TIME_LIMIT", "unit": 3, "number": 5, "percentage": 100},
                {"type": "CREDIT_LIMIT", "unit": 3, "number": 5, "percentage": value,
                 "nextResetTime": reset, "secret": "sentinel"}]}})
        for value, status in [(0, "ok"), (79.99, "ok"), (80, "warning"), (95, "quota_blocked"), (100, "exhausted"),
                              (True, "unknown"), ("80", "unknown"), (float("nan"), "unknown"), (-1, "unknown"), (101, "exhausted")]:
            payload = sample(value)
            self.assertEqual(payload["status"], status)
            self.assertNotIn("sentinel", str(payload))
        missing_success = {"code": 200, "data": {"limits": [
            {"type": "CREDIT_LIMIT", "unit": 6, "number": 1, "percentage": 10}]}}
        self.assertEqual(worker.parse_zhipu_balance(missing_success)["status"], "unknown")
        for code in worker.ZHIPU_LIMIT_CODES:
            self.assertEqual(worker.parse_zhipu_balance({"code": code})["status"], "rate_limited")
        self.assertEqual(worker.parse_zhipu_balance({"code": 1001})["status"], "auth")
        self.assertEqual(worker.parse_zhipu_balance(None, 429)["status"], "rate_limited")
        self.assertEqual(worker.parse_zhipu_balance(None, 403)["status"], "auth")
        self.assertEqual(worker.fetch_zhipu_balance(None)["status"], "auth")
        pre = json.dumps(sample(30))
        for post, status, net in [(sample(32.5), "ok", 2.5), (sample(10), "reset", None),
                                  (sample(34, 1900100000000), "reset", None), (sample(33, None), "incomparable", None),
                                  (sample(None), "missing", None)]:
            result = worker.account_change(pre, json.dumps(post), False, is_compat=True)
            self.assertEqual(result["status"], status)
            self.assertEqual(result["windows"]["rolling_5h"]["net"], net)
        for concurrent in (True, None):
            result = worker.account_change(pre, json.dumps(sample(34)), concurrent, is_compat=True)
            self.assertIsNone(result["windows"]["rolling_5h"]["net"])
        payload = sample(95)
        detail = {"level": 2, "lines": ["数据来源：智谱官方用量 API（实时，不消耗额度）",
                                        "智谱额度达到阻断阈值", *worker.zhipu_lines(payload)]}
        self.assertTrue(worker.verify_zhipu_preflight(detail, payload))
        self.assertEqual(detail["_blocking_reset"], 1900000000)
        self.assertFalse(worker.verify_zhipu_preflight(detail, sample(96)))

    def test_zhipu_probe_evidence_and_route_authority(self):
        route = next(r for r in json.loads((Path(__file__).parent / "claude-routes.default.json").read_text())["routes"]
                     if r["id"] == worker.ZHIPU_ROUTE)
        model = next(iter(route["models"]))
        config = {"protocol": 2, "routes": [route], "host": {"bindingRef": "host"},
                  "bindings": {"host": {"runnerType": "claude", "routeId": route["id"], "modelId": model}}}
        w = worker.Worker()
        w.model_config = config
        w.proxy = self.proxy
        drift = dict(route, endpoint="https://other.invalid")
        self.assertFalse(worker.is_official_zhipu_route(dict(route, originVendor="other")))
        with self.assertRaises(worker.RouteConfigurationError):
            worker.check_zhipu_route(dict(route, models={"*": {}}))
        self.assertEqual(worker.claude_route_runtime(route, model), (model, {}))
        with patch.object(worker, "load_registered_routes", return_value=[drift]), \
             patch.object(worker, "isolation_blocked", return_value=None), patch.object(worker, "AGENT_USER", "test"), \
             patch.object(worker, "run_agent", return_value=SimpleNamespace(returncode=0, stdout="")), \
             patch.object(worker, "load_route_secret") as secret:
            with self.assertRaisesRegex(worker.RouteConfigurationError, "漂移"):
                w.get_route_by_id(route["id"])
            self.assertIn("漂移", w.check_ready())
            secret.assert_not_called()

        def probe(*args, input_text, **kwargs):
            cfg = json.loads(input_text)["config"]
            self.assertNotIn("sentinel", input_text)
            token = cfg["_probeProxy"]["routeTokens"][route["id"]]
            self.proxy.tokens[token]["evidence"] = evidence
            return SimpleNamespace(returncode=0, stdout='{"results":[{"status":"passed"}]}')

        valid = dict(status=200, modelVerified=True, requestModel=model)
        job = dict(id="candidate", token="lease", config=config)
        with patch.object(w, "proxy", None), patch.object(worker, "run_agent") as launch, \
             patch.object(worker, "api", side_effect=[{"job": job}, {}]) as api:
            w.process_model_job()
            self.assertTrue(api.call_args.args[2]["failed"])
            launch.assert_not_called()
        for routes, evidence, failed in [([], [valid], True), ([drift], [valid], True),
                                         ([route], [], True), ([route], [dict(valid, modelVerified=False)], True),
                                         ([route], [dict(valid, requestModel="unexpected")], True),
                                         ([dict(route, secret="sentinel", apiKey="sentinel")], [valid], False)]:
            with self.subTest(routes=len(routes), evidence=evidence), \
                 patch.object(worker, "load_registered_routes", return_value=routes), \
                 patch.object(worker, "load_route_secret", return_value="synthetic"), \
                 patch.object(worker, "run_agent", side_effect=probe) as launch, \
                 patch.object(worker, "api", side_effect=[{"job": job}, {}]) as api:
                w.process_model_job()
                self.assertEqual(api.call_args.args[2].get("failed", False), failed)
                if not routes or routes == [drift]:
                    launch.assert_not_called()

    def test_zhipu_child_and_credentials(self):
        ref = "cred-zhipu-compat"
        credentials = self.state_dir / "secrets.json"
        credentials.write_text(json.dumps({ref: "from-file"}))
        credentials.chmod(0o600)
        with patch.dict(os.environ, dict(CREDENTIALS_DIRECTORY=str(self.state_dir),
                        CLAUDE_ROUTES_SECRETS_FILE=str(credentials), ROUTE_SECRET_CRED_ZHIPU_COMPAT="from-env",
                        ZHIPU_BALANCE_FILE="private")):
            (self.state_dir / ref).write_text("from-systemd")
            self.assertEqual(worker.load_route_secret(ref), "from-systemd")
            (self.state_dir / ref).unlink()
            self.assertEqual(worker.load_route_secret(ref), "from-file")
            credentials.unlink()
            self.assertEqual(worker.load_route_secret(ref), "from-env")
            for env in (worker.child_env(), worker.quota_child_env()):
                subprocess.run([sys.executable, "-c", 'import os; assert "ZHIPU_BALANCE_FILE" not in os.environ; '
                                'assert not any(k.startswith("ROUTE_SECRET_") for k in os.environ)'], env=env, check=True)

    def test_zhipu_stage_archive(self):
        w = worker.Worker.__new__(worker.Worker)
        w.topic, w.model_config, w.council_dispatch, w.preflight_out = {}, None, None, None
        w.cancel = threading.Event()
        w.report = Mock()
        w.is_compatible_route = lambda: True
        wd = self.state_dir
        (wd / "sota").mkdir(exist_ok=True)
        def snapshot(used):
            return json.dumps({"provider": "zhipu", "status": "ok", "secret": "sentinel",
                               "windows": [{"id": "weekly", "used_percent": used, "next_reset_at": 1900000000}]})
        with patch.object(worker, "USAGE_SNAPSHOTS", False):
            w.record_stage_usage(wd, "r1", "r1-a1", worker.now_iso(), snapshot(10), snapshot(12.5), {}, 0)
        raw = (wd / "sota/usage/r1-a1/host.json").read_text()
        self.assertNotIn("sentinel", raw)
        usage = json.loads(raw)["claude_usage"]
        self.assertEqual(usage["provider"], "zhipu")
        self.assertEqual(usage["windows"]["weekly"]["net"], 2.5)
        self.assertIn("智谱", str(w.report.call_args_list))

    def test_proxy_dynamic_port_and_auth_check(self):
        self.assertGreater(self.proxy.port, 0)
        self.assertTrue(self.proxy.base_url.startswith("http://127.0.0.1:"))

        # 未带凭据请求被 401 拦截
        req = urllib.request.Request(f"{self.proxy.base_url}/v1/messages", data=b"{}", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 401)

        # 非法路径被 400 拦截
        req = urllib.request.Request(f"{self.proxy.base_url}/v2/invalid", data=b"{}", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 400)

    def test_token_lifecycle_and_model_mismatch(self):
        route = {
            "id": "route-test",
            "version": "1",
            "endpoint": "http://127.0.0.1:9",  # 哑端点
            "originVendor": "vendor-x",
            "modelFamily": "family-x",
            "models": {
                "seat-model": {"upstreamModel": "actual-upstream-model"}
            }
        }
        token = self.proxy.issue_token(
            topic_pid="topic-1",
            generation=1,
            lease_token="lease-1",
            stage="r1",
            attempt=1,
            round_num=1,
            seat="verifier",
            model="seat-model",
            route=route,
            ttl=60
        )

        # 请求不匹配的模型被 403 拦截
        req_body = json.dumps({"model": "illegal-other-model"}).encode()
        req = urllib.request.Request(
            f"{self.proxy.base_url}/v1/messages",
            data=req_body,
            headers={"x-api-key": token, "Content-Type": "application/json"},
            method="POST"
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 403)

        # 撤销凭据后被 401 拦截
        self.proxy.revoke_token(token)
        req = urllib.request.Request(
            f"{self.proxy.base_url}/v1/messages",
            data=json.dumps({"model": "seat-model"}).encode(),
            headers={"x-api-key": token, "Content-Type": "application/json"},
            method="POST"
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 401)

    def test_proxy_forwarding_and_ledger_recording(self):
        # 启动模拟的上游服务器
        captured = []

        class UpstreamHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                clen = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(clen)
                captured.append({"headers": dict(self.headers), "body": json.loads(body.decode())})
                resp = json.dumps({"id": "msg-12345", "type": "message", "model": "upstream-actual-model", "content": []}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
        u_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        u_thread.start()

        try:
            route = {
                "id": "route-test",
                "version": "1",
                "endpoint": f"http://127.0.0.1:{upstream.server_port}",
                "credentialRef": "cred-test",
                "originVendor": "vendor-mock",
                "modelFamily": "mock-family",
                "models": {
                    "claude-seat-model": {"upstreamModel": "upstream-actual-model"}
                }
            }
            with patch.object(worker, "load_route_secret", return_value="secret-api-key"):
                token = self.proxy.issue_token(
                    topic_pid="topic-42",
                    generation=2,
                    lease_token="lease-42",
                    stage="r2",
                    attempt=1,
                    round_num=2,
                    seat="verifier",
                    model="claude-seat-model",
                    route=route,
                    ttl=120
                )

                req = urllib.request.Request(
                    f"{self.proxy.base_url}/v1/messages",
                    data=json.dumps({"model": "claude-seat-model", "metadata": {"user_id": "native-session"},
                                     "messages": [{"role": "user", "content": "hi"}]}).encode(),
                    headers={"x-api-key": token, "Content-Type": "application/json"},
                    method="POST"
                )
                with self.opener.open(req) as resp:
                    self.assertEqual(resp.status, 200)
                    resp_data = json.loads(resp.read().decode())
                    self.assertEqual(resp_data.get("id"), "msg-12345")

            # 验证上游收到的请求已被改写为映射的 upstreamModel 且携带注入的 secret
            self.assertEqual(len(captured), 1)
            self.assertEqual(captured[0]["body"]["model"], "upstream-actual-model")
            self.assertEqual(captured[0]["body"]["metadata"], {"user_id": "native-session"})
            auth_val = captured[0]["headers"].get("X-api-key") or captured[0]["headers"].get("x-api-key") or captured[0]["headers"].get("X-Api-Key")
            self.assertEqual(auth_val, "secret-api-key")

            # 响应结束后核对 worker 的私有诊断记录。
            for _ in range(50):
                if self.proxy.ledger_file.is_file():
                    break
                time.sleep(0.02)
            record = json.loads(self.proxy.ledger_file.read_text())[0]
            self.assertEqual(record["seat"], "verifier")
            self.assertEqual(record["requestModel"], "claude-seat-model")
            self.assertEqual(record["actualModel"], "upstream-actual-model")
            self.assertTrue(record["modelVerified"])
        finally:
            upstream.shutdown()
            upstream.server_close()

    def test_host_cannot_claim_a_council_seat_token(self):
        host = self.proxy.issue_token("topic-host", 1, "lease-host", "r2", 1, 2, "host", "host-model", {
            "id": "route-test", "models": {"host-model": {"upstreamModel": "host-model"}}})
        req = urllib.request.Request(
            f"{self.proxy.base_url}/_council/dispatch",
            data=b'{"seat":"verifier","phase":"independent-advice"}',
            headers={"Authorization": f"Bearer {host}"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 401)
        req = urllib.request.Request(
            f"{self.proxy.base_url}/v1/messages", data=b'{"model":"verifier-model"}',
            headers={"x-api-key": host, "Content-Type": "application/json"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.opener.open(req)
        self.assertEqual(ctx.exception.code, 403)

    def test_deepseek_cache_identity_is_stable_without_merging_seat_evidence(self):
        captured = []
        captured_headers = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                captured_headers.append({k.lower(): v for k, v in self.headers.items()})
                captured.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                data = json.dumps({"model": "deepseek-flash"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        route = {"id": "deepseek-test", "version": "1", "originVendor": "deepseek", "modelFamily": "deepseek",
                 "endpoint": f"http://127.0.0.1:{server.server_port}", "credentialRef": "test-ref",
                 "models": {"seat-model": {"upstreamModel": "deepseek-flash"}}}
        tokens = []
        with patch.object(worker, "load_route_secret", return_value="test-secret"):
            for index, seat in enumerate(("host", "primary-chair", "verifier")):
                token = self.proxy.issue_token("topic-cache", index + 1, "lease-" + str(index), "r" + str(index + 1),
                    index + 1, index + 1, seat, "seat-model", route, call_id="call-" + str(index))
                tokens.append(token)
                body = {"model": "seat-model", "output_config": {"effort": "high"},
                        "metadata": {"user_id": "cli-session-" + str(index), "other": "keep"},
                        "messages": [{"role": "user", "content": "Shared synthetic source.\nRole: " + seat}]}
                request = urllib.request.Request(self.proxy.base_url + "/v1/messages", data=json.dumps(body).encode(),
                    headers={"x-api-key": token, "Content-Type": "application/json",
                             "X-Claude-Code-Session-Id": "test-session-1",
                             "x-opencode-session": "oc-session-1"})
                with self.opener.open(request) as response:
                    response.read()
        self.assertEqual(len(set(tokens)), 3)
        # 会话头必须透传到上游（OpenCode Go 依赖 x-claude-code-session-id / x-opencode-session）
        for headers in captured_headers:
            self.assertEqual(headers.get("x-claude-code-session-id"), "test-session-1")
            self.assertEqual(headers.get("x-opencode-session"), "oc-session-1")
        self.assertEqual(len({row["metadata"]["user_id"] for row in captured}), 1)
        self.assertTrue(captured[0]["metadata"]["user_id"].startswith("ai_sota_"))
        self.assertNotIn("topic-cache", captured[0]["metadata"]["user_id"])
        # 缓存身份不能作为凭据使用，三个席位仍是独立认证和独立证据链。
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.opener.open(urllib.request.Request(self.proxy.base_url + "/v1/messages", data=b'{}',
                headers={"x-api-key": captured[0]["metadata"]["user_id"]}))
        self.assertEqual(error.exception.code, 401)
        for index, row in enumerate(captured):
            self.assertEqual(row["model"], "deepseek-flash")
            self.assertEqual(row["output_config"], {"effort": "high"})
            self.assertEqual(row["metadata"]["other"], "keep")
            evidence = self.proxy.tokens[tokens[index]]["evidence"]
            deadline = time.monotonic() + 2
            while not evidence and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(len(evidence), 1)
            self.assertEqual(evidence[0]["seat"], ("host", "primary-chair", "verifier")[index])
            self.assertEqual(evidence[0]["callId"], "call-" + str(index))
            self.assertTrue(evidence[0]["modelVerified"])
            self.assertEqual(evidence[0]["canonicalOriginKey"], "deepseek:deepseek")

    def test_cache_identity_keeps_topic_route_and_provider_boundaries(self):
        route = {"id": "route-deepseek-compat", "version": "1", "endpoint": "https://api.deepseek.com/anthropic",
                 "originVendor": "deepseek", "models": {"model": {"upstreamModel": "deepseek-flash"}}}
        identity = worker.route_cache_user_id(route, "model", "topic-1")
        self.assertNotEqual(identity, worker.route_cache_user_id(route, "model", "topic-2"))
        for key in ("id", "version", "endpoint"):
            self.assertNotEqual(identity, worker.route_cache_user_id(dict(route, **{key: "other"}), "model", "topic-1"))
        self.assertIsNone(worker.route_cache_user_id(route, "model", ""))
        self.assertIsNone(worker.route_cache_user_id(dict(route, originVendor="anthropic"), "model", "topic-1"))
        mixed = dict(route, models={"model": {"originVendor": "anthropic"}, "deepseek": {"originVendor": "deepseek"}})
        self.assertIsNone(worker.route_cache_user_id(mixed, "model", "topic-1"))
        self.assertEqual(identity, worker.route_cache_user_id(mixed, "deepseek", "topic-1"))

    def test_cache_identity_normalizes_equivalent_version_and_endpoint_formats(self):
        route = {"id": "route-deepseek-compat", "version": "1", "endpoint": "https://api.deepseek.com/anthropic",
                 "originVendor": "deepseek"}
        expected = worker.route_cache_user_id(route, "model", "topic-1")
        for version in (1, "1", None):
            for suffix in ("", "/", "///"):
                with self.subTest(version=version, suffix=suffix):
                    equivalent = dict(route, version=version, endpoint=route["endpoint"] + suffix)
                    self.assertEqual(expected, worker.route_cache_user_id(equivalent, "model", "topic-1"))
        self.assertNotEqual(expected, worker.route_cache_user_id(dict(route, version="2"), "model", "topic-1"))
        self.assertNotEqual(expected, worker.route_cache_user_id(dict(route, endpoint=route["endpoint"] + "/other"), "model", "topic-1"))

    def test_missing_or_invalid_secret_never_contacts_upstream(self):
        token = self.proxy.issue_token("t", 1, "l", "r2", 1, 2, "verifier", "seat-model", {
            "id": "route-test", "endpoint": "http://127.0.0.1:9", "credentialRef": "test-ref",
            "models": {"seat-model": {"upstreamModel": "upstream-model"}}})
        for result in ("", worker.RouteConfigurationError("凭据文件不可读")):
            with self.subTest(result=type(result).__name__):
                kwargs = {"side_effect": result} if isinstance(result, Exception) else {"return_value": result}
                req = urllib.request.Request(f"{self.proxy.base_url}/v1/messages", data=b'{"model":"seat-model"}',
                    headers={"x-api-key": token, "Content-Type": "application/json"}, method="POST")
                with patch.object(worker, "load_route_secret", **kwargs), patch.object(worker.urllib.request, "build_opener") as upstream:
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        self.opener.open(req)
                    self.assertEqual(ctx.exception.code, 502)
                    self.assertEqual(json.loads(ctx.exception.read())["error"]["type"], "route_configuration_error")
                    upstream.assert_not_called()

    def test_stage_settings_strips_api_key_and_configured_seats_per_model_origin(self):
        # 1. stage_settings 绝不在命令行 JSON 中暴露 ANTHROPIC_API_KEY，并支持 apiKeyHelper
        settings_raw = worker.stage_settings(
            None,
            extra_env={"ANTHROPIC_BASE_URL": "http://127.0.0.1:9999", "ANTHROPIC_API_KEY": "secret-token-must-not-leak"},
            api_key_helper="python3 -c 'print(1)'",
        )
        self.assertNotIn("secret-token-must-not-leak", settings_raw)
        self.assertNotIn("ANTHROPIC_API_KEY", settings_raw)
        parsed_settings = json.loads(settings_raw)
        self.assertEqual(parsed_settings["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:9999")
        self.assertEqual(parsed_settings["apiKeyHelper"], "python3 -c 'print(1)'")

        # 2. configured_seats 与 issue_token 对带 per-model origin 覆盖的路由生成一致的 canonicalOriginKey
        route = {
            "id": "route-multi",
            "version": "2",
            "endpoint": "https://gateway.example.com/anthropic",
            "originVendor": "gateway-default",
            "modelFamily": "gateway-family",
            "models": {
                "claude-sonnet-5-5": {"upstreamModel": "deepseek-chat", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "deepseek-r1": {"upstreamModel": "deepseek-reasoner", "originVendor": "deepseek", "modelFamily": "deepseek-r1-family"},
            },
        }
        v2_cfg = {
            "protocol": 2,
            "configId": "v2-multi-test",
            "routes": [route],
            "bindings": {
                "b-primary": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high", "routeId": "route-multi", "routeRevision": "2"},
                "b-skeptic": {"runnerType": "codex", "modelId": "gpt-6.1-sol", "effort": "high", "originVendor": "openai", "modelFamily": "gpt"},
                "b-advisor": {"runnerType": "agy", "modelId": "gemini-3.8-flash-high", "effort": "high", "originVendor": "google", "modelFamily": "gemini"},
                "b-verifier": {"runnerType": "claude", "modelId": "deepseek-r1", "effort": "high", "routeId": "route-multi", "routeRevision": "2"},
                "b-secondary": {"runnerType": "codex", "modelId": "gpt-6-sol", "effort": "medium", "originVendor": "openai", "modelFamily": "gpt"},
            },
            "council": {
                "seats": [
                    {"id": "primary-chair", "bindingRef": "b-primary"},
                    {"id": "skeptic", "bindingRef": "b-skeptic"},
                    {"id": "advisor", "bindingRef": "b-advisor"},
                    {"id": "verifier", "bindingRef": "b-verifier"},
                    {"id": "secondary-chair", "bindingRef": "b-secondary"},
                ]
            },
        }
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text(encoding="utf-8"))
        snap = worker.configured_seats(v2_cfg, defaults)
        verifier_seat = next(s for s in snap["seats"] if s["id"] == "verifier")
        self.assertEqual(verifier_seat["originVendor"], "deepseek")
        self.assertEqual(verifier_seat["modelFamily"], "deepseek-r1-family")
        self.assertEqual(verifier_seat["canonicalOriginKey"], "deepseek:deepseek-r1-family")
        tok = self.proxy.issue_token("t1", 1, "l1", "r2", 1, 2, "verifier", "deepseek-r1", route)
        self.assertEqual(self.proxy.tokens[tok]["canonicalOriginKey"], verifier_seat["canonicalOriginKey"])


    def test_upstream_model_mismatch_invalidates_proof(self):
        captured = []

        class UpstreamHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                clen = int(self.headers.get("Content-Length", 0))
                self.rfile.read(clen)
                body = json.dumps({"id": "msg-1", "type": "message", "model": "different-model", "content": []}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        try:
            route = {
                "id": "route-test", "version": "1", "endpoint": f"http://127.0.0.1:{upstream.server_port}",
                "originVendor": "vendor", "modelFamily": "family",
                "models": {"seat-model": {"upstreamModel": "expected-model"}},
            }
            token = self.proxy.issue_token("topic-m", 1, "lease", "r2", 1, 2, "verifier", "seat-model", route)
            req = urllib.request.Request(
                f"{self.proxy.base_url}/v1/messages",
                data=json.dumps({"model": "seat-model"}).encode(),
                headers={"x-api-key": token, "Content-Type": "application/json"}, method="POST")
            with patch.object(worker, "load_route_secret", return_value="test-secret"), self.opener.open(req) as resp:
                self.assertEqual(resp.status, 200)
            time.sleep(0.1)
            proof = json.loads(self.proxy.ledger_file.read_text())[0]
            self.assertEqual(proof["expectedModel"], "expected-model")
            self.assertEqual(proof["actualModel"], "different-model")
            self.assertFalse(proof["modelVerified"])
        finally:
            upstream.shutdown(); upstream.server_close()


class RouteConfigurationTests(unittest.TestCase):
    def test_explicit_route_file_errors_do_not_fall_back(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "routes.json"
            with patch.dict(os.environ, {"CLAUDE_ROUTES_FILE": str(path)}):
                with self.assertRaisesRegex(worker.RouteConfigurationError, "不存在"):
                    worker.load_registered_routes()
                for raw in ("{", "[]", '{"routes":{}}'):
                    path.write_text(raw)
                    with self.assertRaisesRegex(worker.RouteConfigurationError, "格式错误"):
                        worker.load_registered_routes()
                path.write_text('{"routes":[]}')
                self.assertEqual(worker.load_registered_routes(), [])

    def test_absent_optional_system_routes_use_packaged_defaults(self):
        default_read = Path.read_text
        def read(path, *args, **kwargs):
            if path == Path("/etc/ai-sota-routes.json"):
                raise FileNotFoundError()
            return default_read(path, *args, **kwargs)
        with patch.dict(os.environ):
            os.environ.pop("CLAUDE_ROUTES_FILE", None)
            with patch.object(Path, "read_text", read):
                self.assertIsInstance(worker.load_registered_routes(), list)

    def test_secret_file_errors_are_visible_without_exposing_content(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "secrets.json"
            with patch.dict(os.environ, {"CLAUDE_ROUTES_SECRETS_FILE": str(path),
                    "WORKER_ROUTE_CREDENTIALS_FILE": "", "CREDENTIALS_DIRECTORY": ""}):
                path.write_text('{"test-ref":"test-secret-do-not-log"}')
                path.chmod(0o644)
                with self.assertRaisesRegex(worker.RouteConfigurationError, "0600") as error:
                    worker.load_route_secret("test-ref")
                self.assertNotIn("test-secret-do-not-log", str(error.exception))
                path.chmod(0o600)
                self.assertEqual(worker.load_route_secret("test-ref"), "test-secret-do-not-log")
                path.write_text("{")
                with self.assertRaisesRegex(worker.RouteConfigurationError, "格式错误"):
                    worker.load_route_secret("test-ref")


class CouncilEvidenceTests(unittest.TestCase):
    def call(self, count):
        proxy = worker.LoopbackProxy("/unused-test-state")
        token = proxy.issue_token("topic", 3, "private-lease", "r3", 2, 3, "verifier", "seat-model", {
            "id": "route-test", "version": "4", "endpoint": "https://upstream.example.test",
            "originVendor": "deepseek", "modelFamily": "deepseek",
            "models": {"seat-model": {"upstreamModel": "actual-model"}},
        }, call_id="test-call")
        call = proxy.tokens[token]
        call["messageRequests"] = count
        rows = []
        for index in range(count):
            row = {k: call[k] for k in ("callId", "topicPublicId", "generation", "leaseToken", "stage", "attempt", "round", "seat", "canonicalOriginKey")}
            row.update(routeId="route-test", routeRevision="4", endpoint="https://upstream.example.test",
                       requestModel="seat-model", expectedModel="actual-model", actualModel="actual-model",
                       modelVerified=True, status=200, requestSequence=index + 1,
                       correlationId=f"request-{index + 1}", responseSha256=hashlib.sha256(str(index).encode()).hexdigest())
            rows.append(row)
        return call, rows

    def test_one_two_three_responses_preserve_all_verified_evidence(self):
        for count in (1, 2, 3):
            with self.subTest(count=count):
                call, rows = self.call(count)
                ordered, successful, retries = worker.validate_council_evidence(list(reversed(rows)), call)
                self.assertEqual(ordered, rows)
                self.assertEqual(successful, rows)
                self.assertEqual(retries, [])

    def test_empty_or_incomplete_evidence_is_rejected(self):
        call, rows = self.call(2)
        for bad in ([], rows[:1], [rows[0], rows[0]]):
            with self.subTest(count=len(bad)):
                with self.assertRaisesRegex(RuntimeError, "没有收到|未完整入账"):
                    worker.validate_council_evidence(bad, call)

    def test_every_successful_response_must_match_model_and_call(self):
        call, rows = self.call(3)
        for index in (0, 1, 2):
            for key, value in (("actualModel", "wrong-model"), ("actualModel", ""), ("modelVerified", False),
                               ("canonicalOriginKey", "another:family"), ("routeId", "other-route"),
                               ("routeRevision", "old-version"), ("leaseToken", "other-lease"),
                               ("callId", "other-call"), ("seat", "primary-chair"), ("stage", "r2")):
                with self.subTest(index=index, key=key):
                    bad = copy.deepcopy(rows)
                    bad[index][key] = value
                    with self.assertRaisesRegex(RuntimeError, "不匹配|不一致") as ctx:
                        worker.validate_council_evidence(bad, call)
                    self.assertNotIn("private-lease", str(ctx.exception))

    def test_retry_failures_are_diagnostic_and_do_not_contribute_proof(self):
        for status in (429, 502, 503, 529):
            with self.subTest(status=status):
                call, rows = self.call(3)
                rows[0].update(status=status, modelVerified=False, actualModel="")
                ordered, successful, retries = worker.validate_council_evidence(rows, call)
                self.assertEqual(ordered, rows)
                self.assertEqual(successful, rows[1:])
                self.assertEqual(retries, rows[:1])

    def test_auth_failure_and_final_failure_still_block(self):
        call, rows = self.call(2)
        for index, status in ((0, 401), (0, 403), (1, 503)):
            with self.subTest(index=index, status=status):
                bad = copy.deepcopy(rows)
                bad[index].update(status=status, modelVerified=False, actualModel="")
                with self.assertRaisesRegex(RuntimeError, "失败"):
                    worker.validate_council_evidence(bad, call)
        for row in rows:
            row.update(status=503, modelVerified=False, actualModel="")
        with self.assertRaisesRegex(RuntimeError, "没有成功"):
            worker.validate_council_evidence(rows, call)


class CouncilDispatchResponseTests(unittest.TestCase):
    setUp = LoopbackProxyTests.setUp
    tearDown = LoopbackProxyTests.tearDown

    def run_dispatch(self, responses, *, after_cli=None, cli_result=None, cli_code=0, timeout=None):
        pending = list(responses)

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                status, model = pending.pop(0)
                data = json.dumps({"model": model}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        self.addCleanup(upstream.server_close)
        self.addCleanup(upstream.shutdown)
        route = {"id": "route-test", "version": "1", "endpoint": f"http://127.0.0.1:{upstream.server_port}",
                 "originVendor": "vendor", "modelFamily": "family",
                 "models": {"seat-model": {"upstreamModel": "actual-model"}}}
        row = {"id": "verifier", "model": "seat-model", "routeId": "route-test", "routeRevision": "1",
               "responsibility": "核验"}
        w = SimpleNamespace(topic={"publicId": "topic"}, generation=1, lease_token="lease", model_config={},
                            proxy=self.proxy, cancel=threading.Event(), get_route_by_id=lambda _: route, report=Mock())
        with patch.object(worker, "configured_seats", return_value={"seats": [row]}), \
             patch.object(worker, "compatible_council_seats", return_value=["verifier"]):
            control = worker.CouncilDispatch(w, self.state_dir, "r3", 1)
        control.project_env = {}
        self.control = control

        real_run = worker.run_agent

        def cli(cmd, *, input_text, **kwargs):
            with patch.dict(os.environ, ZHIPU_BALANCE_FILE="private", ROUTE_SECRET_TEST="synthetic"), \
                 patch.object(worker, "agent_command", side_effect=lambda *args: [
                     sys.executable, "-c", 'import os; assert "ZHIPU_BALANCE_FILE" not in os.environ; '
                     'assert not any(k.startswith("ROUTE_SECRET_") for k in os.environ)']):
                child = real_run(cmd, input_text=input_text, **kwargs)
                self.assertEqual(child.returncode, 0, child.stderr)
            job = json.loads(input_text)
            self.assertEqual(job["prompt"], "核验\n\nSeat responsibility:\n核验")
            self.assertNotIn("apiKey", job)
            for _ in responses:
                req = urllib.request.Request(self.proxy.base_url + "/v1/messages",
                      data=json.dumps({"model": job["model"]}).encode(), headers={"x-api-key": job["token"]})
                try:
                    with self.opener.open(req) as response:
                        response.read()
                except urllib.error.HTTPError as exc:
                    exc.read()
                    exc.close()
            if timeout is not None:
                # 等待代理完成入账后再模拟席位进程超时被杀，避免测试与请求处理线程竞争。
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    record = self.proxy.tokens.get(job["token"])
                    if record and record["pendingMessages"] == 0 and len(record["evidence"]) == len(responses):
                        break
                    time.sleep(0.01)
                raise subprocess.TimeoutExpired(cmd, timeout[0], timeout[1], timeout[2])
            if after_cli:
                after_cli(w, job["token"])
            return subprocess.CompletedProcess(cmd, cli_code, json.dumps(cli_result if cli_result is not None else
                {"type": "result", "is_error": False, "result": "VERDICT: APPROVE"}), "")

        with patch.object(worker, "seat_isolation_available", return_value=True), \
             patch.object(worker, "load_route_secret", return_value="test-secret"), \
             patch.object(worker, "run_agent", side_effect=cli), patch.object(worker, "STATE_DIR", self.state_dir):
            output = control.dispatch({"seat": "verifier", "phase": "independent-advice", "prompt": "核验"})
        self.assertEqual(output, b"VERDICT: APPROVE\n")
        self.assertFalse(self.proxy.tokens, "调用结束后必须撤销短效凭据")
        return control

    def test_retry_and_delayed_ledger_keep_whole_call_chain(self):
        original = self.proxy.record_ledger
        recorded = []

        def delayed(evidence):
            # HTTP 已读完，但最后一条证据尚未写完账本。
            time.sleep(0.1)
            original(evidence)
            recorded.append(evidence)

        with patch.object(self.proxy, "record_ledger", side_effect=delayed):
            control = self.run_dispatch([(200, "actual-model"), (503, ""), (200, "actual-model")])
        self.assertEqual(len(recorded), 3)
        self.assertEqual([r["status"] for r in control.artifacts[("verifier", "independent-advice")][1]], [200, 503, 200])
        self.assertEqual(control.calls[0]["upstream_successes"], 2)
        self.assertEqual(control.calls[0]["upstream_retry_statuses"], [503])

    def test_last_wrong_model_is_not_hidden_by_first_success(self):
        with self.assertRaisesRegex(RuntimeError, "响应 2 条.*#2.*模型身份不匹配"):
            self.run_dispatch([(200, "actual-model"), (200, "wrong-model")])
        self.assertFalse(self.proxy.tokens)

    def test_expired_lease_or_token_still_blocks(self):
        for mode in ("lease", "token"):
            with self.subTest(mode=mode):
                def invalidate(w, token):
                    if mode == "lease":
                        w.lease_token = "new-lease"
                    else:
                        self.proxy.tokens[token]["expiresAt"] = 0
                with self.assertRaisesRegex(RuntimeError, "租约已失效"):
                    self.run_dispatch([(200, "actual-model")], after_cli=invalidate)
                self.assertFalse(self.proxy.tokens)

    def test_output_exhaustion_has_redacted_diagnostic_and_never_becomes_a_vote(self):
        result = {"type": "result", "is_error": True, "result": "PRIVATE-PROMPT secret-token",
                  "errors": ["Claude's response exceeded the 32000 output token maximum. PRIVATE-KEY"],
                  "usage": {"input_tokens": 20222, "output_tokens": 128000,
                            "output_tokens_details": {"thinking_tokens": 127000}}}
        with self.assertRaisesRegex(worker.CouncilSeatCLIError, "输出预算耗尽.*exit=1.*128000") as error:
            self.run_dispatch([(200, "actual-model")] * 4, cli_result=result, cli_code=1)
        saved = list((self.state_dir / "council-cli").rglob("*.json"))
        self.assertEqual(len(saved), 1)
        text = saved[0].read_text()
        diagnostic = json.loads(text)
        self.assertEqual(diagnostic["category"], "output_budget_exhausted")
        self.assertEqual(diagnostic["thinking_tokens"], 127000)
        self.assertEqual(saved[0].stat().st_mode & 0o777, 0o600)
        for private in ("PRIVATE-PROMPT", "secret-token", "PRIVATE-KEY"):
            self.assertNotIn(private, text + str(error.exception))
        self.assertFalse(self.control.artifacts)
        self.assertFalse(self.proxy.tokens)
        self.assertIn("输出预算耗尽", self.control.worker.report.call_args.args[1])
        self.assertTrue(self.control.worker.report.call_args.kwargs["internal"])

    def test_timeout_diagnostic_reports_proxy_request_counts_and_redacts_output(self):
        with self.assertRaisesRegex(worker.CouncilSeatCLIError,
                                    "category=timeout.*exit=unknown.*output_tokens=unknown"):
            self.run_dispatch([(200, "actual-model"), (200, "actual-model")],
                              timeout=(900, "PRIVATE-STDOUT", "PRIVATE-STDERR"))
        saved = list((self.state_dir / "council-cli").rglob("*.json"))
        self.assertEqual(len(saved), 1)
        text = saved[0].read_text()
        diagnostic = json.loads(text)
        self.assertEqual(diagnostic["category"], "timeout")
        self.assertEqual(diagnostic["exit_code"], "unknown")
        for key in ("output_tokens", "thinking_tokens", "input_tokens"):
            self.assertEqual(diagnostic[key], "unknown", key)
        self.assertEqual(diagnostic["request_count"], 2)
        self.assertEqual(diagnostic["message_requests"], 2)
        self.assertEqual(diagnostic["last_request_sequence"], 2)
        self.assertEqual(diagnostic["pending_messages"], 0)
        self.assertEqual(diagnostic["stdout_bytes"], len(b"PRIVATE-STDOUT"))
        self.assertEqual(diagnostic["stderr_bytes"], len(b"PRIVATE-STDERR"))
        for private in ("PRIVATE-STDOUT", "PRIVATE-STDERR", "test-secret"):
            self.assertNotIn(private, text)
        self.assertFalse(self.control.artifacts)
        self.assertFalse(self.proxy.tokens)

    def test_zero_exit_with_error_flag_is_still_rejected(self):
        with self.assertRaisesRegex(worker.CouncilSeatCLIError, "category=cli_error.*exit=0"):
            self.run_dispatch([(200, "actual-model")], cli_result={
                "type": "result", "is_error": True, "result": "VERDICT: APPROVE", "usage": {"output_tokens": 20}})
        self.assertFalse(self.control.artifacts)
        self.assertFalse(self.proxy.tokens)


class ClaudeRuntimeTests(unittest.TestCase):
    def test_profile_uses_registered_origin_and_actual_model_without_mutating_snapshot(self):
        route = {"id": "route-deepseek-compat", "endpoint": "https://api.deepseek.com/anthropic",
                 "originVendor": "deepseek", "models": {"claude-seat": {"upstreamModel": "deepseek-flash"}}}
        before = copy.deepcopy(route)
        model, env = worker.claude_route_runtime(route, "claude-seat")
        self.assertEqual(model, "claude-seat[1m]")
        self.assertEqual(env, {"CLAUDE_CODE_AUTO_COMPACT_WINDOW": "786432", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "128000"})
        self.assertEqual(route, before)
        for other in (None, {"originVendor": "anthropic"}, {"originVendor": "other", "models": route["models"]}):
            self.assertEqual(worker.claude_route_runtime(other, "claude-seat"), ("claude-seat", {}))

    def test_other_compat_routes_never_inherit_deepseek_runtime_profile(self):
        # OpenCode 兼容路由把 deepseek 模型映射为真实厂商，但不是 DeepSeek 官方接入：
        # 不得加 [1m] 标记、自动压缩窗口或 DeepSeek 缓存身份。
        route = {
            "id": "route-opencode-compat",
            "version": "2",
            "endpoint": "https://opencode.ai/inference/go/anthropic",
            "originVendor": "opencode",
            "models": {"deepseek-v4-pro": {"upstreamModel": "deepseek-v4-pro", "originVendor": "deepseek"}},
        }
        self.assertEqual(worker.claude_route_runtime(route, "deepseek-v4-pro"), ("deepseek-v4-pro", {}))
        self.assertIsNone(worker.route_cache_user_id(route, "deepseek-v4-pro", "topic-1"))
        # DeepSeek 路由本身（含自定义登记）仍保留该特例。
        official = dict(route, id="custom-ds", originVendor="deepseek", endpoint="https://api.deepseek.com/anthropic")
        self.assertEqual(worker.claude_route_runtime(official, "deepseek-v4-pro")[0], "deepseek-v4-pro[1m]")
        self.assertIsNotNone(worker.route_cache_user_id(official, "deepseek-v4-pro", "topic-1"))

    def test_opencode_route_targets_go_catalog_only(self):
        # 线上清单：https://opencode.ai/inference/go/v1/models（Go 计划 30 个模型）。
        # 目录混入 Console 专有、已下线或 Go 变体 ID 都会在选中时失败，这里冻结完整集合。
        route = next(r for r in worker.load_registered_routes() if r.get("id") == "route-opencode-compat")
        self.assertEqual(route["endpoint"], "https://opencode.ai/inference/go/anthropic")
        self.assertEqual(str(route.get("version")), "2")
        expected = {
            "claude-haiku-5-5", "deepseek-v4.1-flash", "deepseek-v4-pro",
            "glm-5.3-flash", "glm-5.3", "glm-5.2",
            "kimi-k3.1-pro", "kimi-k3", "kimi-k2.7-code",
            "longcat-2.0", "longcat-2.5-free", "step-5-preview",
            "beam-free", "iceman-contributor-free",
            "mimo-v2.6-flash", "mimo-v2.6-pro",
            "minimax-m3.1-flash", "minimax-m3",
            "muse-spark-1.3-contributor", "muse-spark-1.2-contributor",
            "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus",
            "hy4", "hy4-preview", "hy3",
            "grok-4.7", "gpt-6-luna", "gpt-5.6-luna", "gemini-4-argon",
        }
        self.assertEqual(set(route["models"]) - {"*"}, expected)
        for model in expected:
            spec = route["models"][model]
            self.assertEqual(spec["upstreamModel"], model)
            self.assertNotEqual(spec["originVendor"], "opencode", model)

    def test_launcher_accepts_only_bounded_runtime_values_and_keeps_model_identity(self):
        launcher = (Path(__file__).resolve().parents[1] / "deploy/agent-launch.sh").read_text()
        script = launcher.split("exec /usr/bin/setpriv --no-new-privs /usr/bin/python3 -c '\n", 1)[1].split("\n'\nfi", 1)[0]
        wrapper = 'import os,json\nos.execve=lambda cli,args,env: print(json.dumps({"args":args,"env":env}))\n' + script
        job = {"endpoint": "http://127.0.0.1:1234", "token": "synthetic", "model": "deepseek-flash[1m]",
               "effort": "high", "prompt": "synthetic", "runtimeEnv": {
                   "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "786432", "CLAUDE_CODE_MAX_OUTPUT_TOKENS": "128000",
                   "ANTHROPIC_API_KEY": "HOST-KEY", "EVIL_EXTRA": "not-inherited"}}
        def run():
            return subprocess.run([sys.executable, "-c", wrapper], input=json.dumps(job), capture_output=True,
                                  text=True, env={"HOME": tempfile.gettempdir(), "PATH": os.environ["PATH"]})
        proc = run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        output = json.loads(proc.stdout)
        self.assertEqual(output["env"]["ANTHROPIC_API_KEY"], "synthetic")
        self.assertNotIn("EVIL_EXTRA", output["env"])
        self.assertEqual(output["env"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "128000")
        self.assertIn("deepseek-flash[1m]", output["args"])
        self.assertEqual(output["args"][-2:], ["--effort", "high"])
        for invalid in ("128001", "0", "$(env)", "１２８０００", 128000):
            job["runtimeEnv"]["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = invalid
            self.assertEqual(run().returncode, 125)


class CouncilResumeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.wd = Path(self.tmp.name) / "debate"
        (self.wd / "sota/stages").mkdir(parents=True)
        self.state = Path(self.tmp.name) / "private"
        patcher = patch.object(worker, "STATE_DIR", self.state)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.w = worker.Worker.__new__(worker.Worker)
        self.w.topic = {"id": 12, "publicId": "resume", "title": "t"}
        self.w.model_config = {"protocol": 2, "bindings": {"v": {"runnerType": "claude", "routeId": "compat"}},
                               "council": {"seats": [{"id": "verifier", "bindingRef": "v"}]}}
        self.w.trusted_verdicts = {}
        self.w.invalid = worker.stages_from("r3")
        self.w.quorum = {"r2": True}
        self.w.report = Mock()
        self.w.proxy = SimpleNamespace(revoke_tokens_for_topic=Mock())
        self.w.council_dispatch = None
        self.w.lock = threading.Lock()
        self.w.activity = None
        for stage in ("r1", "draft", "r2", "rev2"):
            (self.wd / "sota/stages" / f"{stage}.json").write_text(json.dumps({"status": "done", "archive_dir": f"runs/{stage}-1"}))
        self.verdict = {"depth": "standard", "complete": True, "collected_only": False, "quorum_met": True,
                        "required_delivery_met": True, "ordinary_objections": [], "strong_objections": [],
                        "strong_unparsed": [], "approving_origins": 2, "passable": True}
        for stage in ("r1", "r2"):
            self.w.save_council_checkpoint(self.wd, stage, self.verdict)
        worker.save_invalid_stages(self.w.topic, self.w.invalid)
        worker.save_review_quorum(self.w.topic, self.w.quorum)

    def test_requeue_restarts_at_r3_and_restores_prior_verdicts(self):
        topic = self.w.topic.copy()
        started = []
        def stage(wd, key):
            started.append(key)
            self.assertEqual(set(self.w.trusted_verdicts), {"r1", "r2"})
            self.assertTrue(self.w.quorum["r2"])
            raise worker.Cancelled()
        with patch.object(worker, "ensure_workdir", return_value=self.wd), \
             patch.object(worker, "HOME", self.wd.parent), patch.object(worker, "api_retry") as api, \
             patch.object(self.w, "bind_model_config"), patch.object(self.w, "discussion_version", return_value=None), \
             patch.object(self.w, "run_stage", side_effect=stage):
            self.w.run_topic(topic, generation=99, lease_token="new-lease")
        api.assert_not_called()
        self.assertEqual(started, ["r3"])
        self.assertEqual(worker.load_invalid_stages(topic), worker.stages_from("r3"))

    def test_stale_checkpoint_only_invalidates_affected_round_and_later(self):
        for field in ("configSha256", "resultSha256"):
            with self.subTest(field=field):
                self.w.invalid = worker.stages_from("r3")
                self.w.quorum = {"r2": True}
                self.w.trusted_verdicts = {}
                self.w.save_council_checkpoint(self.wd, "r2", self.verdict)
                data = self.w.read_council_checkpoints()
                data["r2"][field] = "changed"
                self.w.council_checkpoint_path().write_text(json.dumps(data))
                self.w.restore_council_progress(self.wd)
                self.assertEqual(set(self.w.trusted_verdicts), {"r1"})
                self.assertNotIn("r1", self.w.invalid)
                self.assertIn("r2", self.w.invalid)
                self.assertNotIn("r2", self.w.quorum)

    def test_invalid_future_round_is_never_restored(self):
        (self.wd / "sota/stages/r3.json").write_text(json.dumps({"status": "done"}))
        self.w.save_council_checkpoint(self.wd, "r3", self.verdict)
        self.w.restore_council_progress(self.wd)
        self.assertEqual(set(self.w.trusted_verdicts), {"r1", "r2"})
        self.w.clear_council_checkpoints(worker.stages_from("r3"))
        self.assertEqual(set(self.w.read_council_checkpoints()), {"r1", "r2"})

    def test_missing_legacy_evidence_does_not_accept_public_done(self):
        self.w.council_checkpoint_path().unlink()
        with patch.object(self.w, "recover_legacy_council", side_effect=RuntimeError("私有账本不一致")):
            self.w.restore_council_progress(self.wd)
        self.assertEqual(self.w.trusted_verdicts, {})
        self.assertIn("r1", self.w.invalid)

    def test_current_session_cannot_claim_old_archive(self):
        with self.assertRaisesRegex(RuntimeError, "本次归档绑定的可信判定"):
            self.w.check_review(self.wd, "r1", {"archive_dir": "runs/r1-1"})

    def test_restored_collection_does_not_become_quorum_or_approval(self):
        verdict = dict(self.verdict, complete=False, collected_only=True, quorum_met=False,
                       passable=False, approving_origins=0,
                       strong_objections=[{"seat": "skeptic", "phase": "responses", "verdict": "REVISE"}])
        self.w.save_council_checkpoint(self.wd, "r2", verdict)
        self.w.restore_council_progress(self.wd)
        self.assertFalse(self.w.quorum["r2"])
        self.assertFalse(self.w.trusted_verdicts["r2"]["passable"])
        self.assertEqual(self.w.trusted_verdicts["r2"]["strong_objections"], verdict["strong_objections"])

    def test_corrupt_private_checkpoint_is_not_replaced_by_public_verdict(self):
        self.w.council_checkpoint_path().write_text("{broken")
        with patch.object(self.w, "recover_legacy_council") as recover:
            with self.assertRaisesRegex(RuntimeError, "私有断点不可读"):
                self.w.restore_council_progress(self.wd)
        recover.assert_not_called()

    def test_private_checkpoint_failure_is_not_silently_ignored(self):
        with patch.object(worker, "_write_private_json", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                self.w.save_council_checkpoint(self.wd, "r2", self.verdict)


class ObjectionProtocolAndQuorumTests(unittest.TestCase):
    def test_compatible_seat_is_rejected_before_launch(self):
        w = worker.Worker.__new__(worker.Worker)
        w.model_config = {"protocol": 2, "bindings": {
            "v": {"runnerType": "claude", "routeId": "compat"},
        }, "council": {"seats": [{"id": "verifier", "bindingRef": "v"}]}}
        with patch.object(w, "get_host_route") as route:
            with self.assertRaisesRegex(RuntimeError, "缺少独立可信席位派发"):
                w.run_claude(Path("."), "r3", 1)
            route.assert_not_called()
        w.model_config["council"]["seats"] = []
        self.assertEqual(worker.compatible_council_seats(w.model_config), [])

    def test_compatible_seat_aliases_share_binding_resolution(self):
        for alias in ("runnerType", "runner", "provider"):
            cfg = {"protocol": 2, "bindings": {"v": {alias: "claude", "model": "deepseek-r1"}},
                   "council": {"seats": [{"id": "verifier", "bindingRef": "v", "routeId": "compat"}]}}
            self.assertEqual(worker.compatible_council_seats(cfg), ["verifier"])
            binding = worker.council_seat_binding(cfg, "verifier")
            self.assertEqual((binding["runnerType"], binding["modelId"], binding["routeId"]),
                             ("claude", "deepseek-r1", "compat"))
        cfg["bindings"]["v"]["runnerType"] = "codex"
        with self.assertRaisesRegex(RuntimeError, "字段冲突"):
            worker.compatible_council_seats(cfg)

    def test_control_key_is_excluded_from_settings_argv(self):
        raw = worker.stage_settings(extra_env={"COUNCIL_CONTROL_KEY": "private-stage-key",
                                               "COUNCIL_CONTROL_KEY_FILE": "/private/stage.control"})
        self.assertNotIn("private-stage-key", raw)
        self.assertEqual(json.loads(raw)["env"]["COUNCIL_CONTROL_KEY_FILE"], "/private/stage.control")

    def test_compatible_host_without_compatible_seats_keeps_native_gate(self):
        w = worker.Worker.__new__(worker.Worker)
        w.invalid, w.quorum, w.final_review_ok, w.trusted_verdicts = set(), {}, None, None
        w.final_council = None
        with patch.object(w, "activity_snapshot", return_value=None), \
             patch.object(worker, "progress_snapshot", return_value={}) as snapshot:
            w.progress(Path("."))
        self.assertFalse(snapshot.call_args.kwargs["compat"])

    def test_frozen_route_must_still_match_registration(self):
        w = worker.Worker.__new__(worker.Worker)
        route = {"id": "compat", "version": "1", "endpoint": "https://old.example.invalid",
                 "models": {"m": {"upstreamModel": "m"}}}
        w.model_config = {"routes": [route]}
        with patch.object(worker, "load_registered_routes", return_value=[dict(route)]):
            self.assertEqual(w.get_route_by_id("compat"), route)
        for registered in ([], [dict(route, version="2")], [dict(route, endpoint="https://new.example.invalid")]):
            with patch.object(worker, "load_registered_routes", return_value=registered):
                with self.assertRaisesRegex(RuntimeError, "权威登记不一致"):
                    w.get_route_by_id("compat")

    def test_verdict_quorum_met_and_final_pass_blocked(self):
        # 插件法定人数检查保持独立语义
        v1 = {"depth": "standard", "complete": True, "quorum_met": True, "collected_only": False}
        self.assertTrue(worker.verdict_quorum_met(v1))
        self.assertFalse(worker.verdict_quorum_met({"depth": "quick", "complete": True, "quorum_met": True}))

        # 终审门禁检查必需交付与跨规范来源赞成票（不足 2 票时拦截）
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp)
            (wd / "runs" / "r3-1").mkdir(parents=True)
            (wd / "runs" / "r4-1").mkdir(parents=True)
            v_low_origins = {
                "depth": "standard", "complete": True, "quorum_met": True, "collected_only": False,
                "required_delivery_met": True, "strong_objections": [], "strong_unparsed": [], "seat_verdicts": [],
                "approving_origins": 1
            }
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(v_low_origins))
            (wd / "runs" / "r4-1" / "verdict.json").write_text(json.dumps(v_low_origins))
            (wd / "sota" / "stages").mkdir(parents=True)
            (wd / "sota" / "stages" / "rev3.json").write_text(json.dumps({"status": "done", "need_next_round": False}))
            
            # 只有一家规范来源：不可跳过第 4 轮，且终审放行被拦截
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}), set())
            blocked = worker.final_pass_blocked(wd, frozenset(), {"r3": True, "r4": True})
            self.assertIsNotNone(blocked)
            self.assertIn("同源赞成去重后不足 2 票", blocked)

            # 必需交付不满足：终审放行被拦截
            v_not_delivered = dict(v_low_origins, approving_origins=2, required_delivery_met=False)
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(v_not_delivered))
            (wd / "runs" / "r4-1" / "verdict.json").write_text(json.dumps(v_not_delivered))
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}), set())
            blocked = worker.final_pass_blocked(wd, frozenset(), {"r3": True, "r4": True})
            self.assertIsNotNone(blocked)
            self.assertIn("必需交付不满足", blocked)

            # 两家独立规范来源且交付满足：允许跳过第 4 轮并放行终审
            v_pass = dict(v_low_origins, approving_origins=2, required_delivery_met=True)
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(v_pass))
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}), {"r4", "rev4"})
            blocked = worker.final_pass_blocked(wd, frozenset(), {"r3": True})
            self.assertIsNone(blocked)

    def test_compat_gates_require_trusted_verdict_and_delivery_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp)
            (wd / "runs" / "r3-1").mkdir(parents=True)
            (wd / "runs" / "r4-1").mkdir(parents=True)
            (wd / "sota" / "stages").mkdir(parents=True)
            (wd / "sota" / "stages" / "rev3.json").write_text(json.dumps({"status": "done", "need_next_round": False}))
            quorum = {"r3": True, "r4": True}
            # 缺少 verdict 文件：兼容模式不得跳轮或放行终审
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}, compat=True), set())
            self.assertIsNotNone(worker.final_pass_blocked(wd, frozenset(), quorum, compat=True))
            # 缺少新增交付字段：同样拒绝
            base = {"depth": "standard", "complete": True, "quorum_met": True, "collected_only": False,
                    "approving_origins": 2, "strong_objections": [], "strong_unparsed": [], "seat_verdicts": []}
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(base))
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}, compat=True), set())
            self.assertIsNotNone(worker.final_pass_blocked(wd, frozenset(), quorum, compat=True))
            # 完整可信判定：允许跳过第 4 轮并放行
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(dict(base, required_delivery_met=True)))
            (wd / "runs" / "r4-1" / "verdict.json").write_text(json.dumps(dict(base, required_delivery_met=True)))
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}, compat=True), {"r4", "rev4"})
            self.assertIsNone(worker.final_pass_blocked(wd, frozenset(), {"r3": True}, compat=True))
            # 强席位最终异议：即使字段齐全也不能放行
            strong = {"index": 1, "seat": "skeptic", "phase": "critiques", "verdict": "REVISE"}
            (wd / "runs" / "r3-1" / "verdict.json").write_text(json.dumps(dict(base, required_delivery_met=True,
                strong_objections=[strong])))
            (wd / "runs" / "r4-1" / "verdict.json").write_text(json.dumps(dict(base, required_delivery_met=True,
                strong_objections=[strong])))
            self.assertEqual(worker.skipped_stages(wd, frozenset(), {"r3": True}, compat=True), set())
            self.assertIsNotNone(worker.final_pass_blocked(wd, frozenset(), quorum, compat=True))

    def test_final_review_objection_verdicts_validation(self):
        oid1 = "a" * 64
        oid2 = "b" * 64
        objections = json.dumps([{"id": oid1, "proposedDisposition": {"action": "FIX"}},
                                 {"id": oid2, "proposedDisposition": {"action": "REBUTTAL"}}])
        materials = {"final": "final report", "diff": "diff", "request": "req", "objections": objections}
        identity = {k: hashlib.sha256(v.encode()).hexdigest() for k, v in materials.items()}

        raw_events_template = (
            '{{"type": "thread.started", "thread_id": "t1"}}\n'
            '{{"type": "turn.completed", "usage": {{}}}}\n'
        )

        def make_events(reply_text):
            lines = []
            for name, (fname, _) in worker.REVIEW_MATERIALS.items():
                if name in materials:
                    lines.append(json.dumps({
                        "type": "item.completed",
                        "item": {
                            "type": "command_execution",
                            "command": f"cat {fname}",
                            "aggregated_output": materials[name],
                            "exit_code": 0,
                            "status": "completed"
                        }
                    }))
            msg_event = json.dumps({
                "type": "item.completed",
                "item": {"type": "agent_message", "text": reply_text}
            })
            return raw_events_template + "\n".join(lines) + "\n" + msg_event

        # 1. 正常放行：两项异议均一对一裁决（ACCEPT_FIX / ACCEPT_REBUTTAL）
        valid_reply = (
            f"OBJECTION_VERDICT: {oid1} ACCEPT_FIX\n"
            f"OBJECTION_VERDICT: {oid2} ACCEPT_REBUTTAL\n"
            "REQUIRES_COUNCIL: false\n"
            "VERDICT: APPROVE\n"
        )
        res = worker.derive_review(make_events(valid_reply), "", 0, False, False, materials, identity)
        self.assertTrue(res["valid"])
        self.assertTrue(res["passed"])
        self.assertEqual(res["objection_verdicts"], {oid1: "ACCEPT_FIX", oid2: "ACCEPT_REBUTTAL"})

        mismatch = worker.derive_review(make_events(valid_reply.replace("ACCEPT_FIX", "ACCEPT_REBUTTAL")),
                                        "", 0, False, False, materials, identity)
        self.assertFalse(mismatch["passed"])
        self.assertTrue(any("处置类别不一致" in r for r in mismatch["reasons"]))

        with_context = {**materials, "council": '{"synthesis":"本轮讨论结论"}'}
        unread = worker.derive_review(make_events(valid_reply), "", 0, False, False, with_context, identity)
        self.assertFalse(unread["passed"])
        self.assertTrue(any("council.md" in r for r in unread["reasons"]))

        # 2. 缺项拦截：漏裁决 oid2
        missing_reply = (
            f"OBJECTION_VERDICT: {oid1} ACCEPT_FIX\n"
            "REQUIRES_COUNCIL: false\n"
            "VERDICT: APPROVE\n"
        )
        res_missing = worker.derive_review(make_events(missing_reply), "", 0, False, False, materials, identity)
        self.assertFalse(res_missing["passed"])
        self.assertTrue(any("缺 1 项" in r for r in res_missing["reasons"]))

        # 3. 驳回拦截：裁决了 REJECT
        reject_reply = (
            f"OBJECTION_VERDICT: {oid1} ACCEPT_FIX\n"
            f"OBJECTION_VERDICT: {oid2} REJECT\n"
            "REQUIRES_COUNCIL: false\n"
            "VERDICT: APPROVE\n"
        )
        res_reject = worker.derive_review(make_events(reject_reply), "", 0, False, False, materials, identity)
        self.assertFalse(res_reject["passed"])
        self.assertTrue(any("REJECT" in r for r in res_reject["reasons"]))
        self.assertTrue(res_reject["valid"], "材料完整且逐项裁决可用，驳回转宿主修订")
        incomplete = worker.derive_review(make_events(reject_reply), "", 0, False, False, with_context, identity)
        self.assertFalse(incomplete["valid"], "缺少必读材料的驳回仍走技术重试")
        needs_council = worker.derive_review(make_events(valid_reply.replace("COUNCIL: false", "COUNCIL: true")),
                                             "", 0, False, False, materials, identity)
        self.assertTrue(needs_council["valid"])
        self.assertFalse(needs_council["passed"], "要求全员复审的终稿不能放行")


        # 4. 未知 ID 拦截
        unknown_id = "c" * 64
        unknown_reply = (
            f"OBJECTION_VERDICT: {oid1} ACCEPT_FIX\n"
            f"OBJECTION_VERDICT: {oid2} ACCEPT_FIX\n"
            f"OBJECTION_VERDICT: {unknown_id} ACCEPT_FIX\n"
            "REQUIRES_COUNCIL: false\n"
            "VERDICT: APPROVE\n"
        )
        res_unknown = worker.derive_review(make_events(unknown_reply), "", 0, False, False, materials, identity)
        self.assertFalse(res_unknown["passed"])
        self.assertTrue(any("未知异议 ID" in r for r in res_unknown["reasons"]))

        # 5. 重复 ID 拦截
        duplicate_reply = (
            f"OBJECTION_VERDICT: {oid1} ACCEPT_FIX\n"
            f"OBJECTION_VERDICT: {oid1} ACCEPT_REBUTTAL\n"
            f"OBJECTION_VERDICT: {oid2} ACCEPT_FIX\n"
            "REQUIRES_COUNCIL: false\n"
            "VERDICT: APPROVE\n"
        )
        res_dup = worker.derive_review(make_events(duplicate_reply), "", 0, False, False, materials, identity)
        self.assertFalse(res_dup["passed"])
        self.assertTrue(any("重复" in r for r in res_dup["reasons"]))

    def test_disposition_uses_same_measured_body_as_request(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "STATE_DIR", Path(tmp) / "state"):
            wd = Path(tmp) / "wd"
            wd.mkdir()
            w = worker.Worker.__new__(worker.Worker)
            w.topic = {"id": 1, "publicId": "length-review", "reportBodyMaxWords": 10000}
            w.trusted_verdicts = {}
            original = "旧稿字数与申报不符"
            oid = "d" * 64
            item = {"id": oid, "status": "OPEN", "stage": "r3", "sourceContent": original,
                    "fileSha256": hashlib.sha256(original.encode()).hexdigest()}
            w.save_objections_ledger(wd, {"topicId": "length-review", "items": [item]})
            result = {"report_file": "final.md", "objection_dispositions": {
                oid: {"action": "FIX", "location": "全文", "explanation": "站点实测 {{BODY_WORDS}} 字"}}}
            for text, words in (("文审前稿", 9277), ("实际送审的文审稿", 9292)):
                (wd / "final.md").write_text(text)
                with patch.object(w, "count_report_body", return_value=words) as count:
                    review = w.review_materials(wd, result)
                count.assert_called_once_with(text)
                self.assertIn(f"报告正文 {words} 字", review["request"])
                proposal = json.loads(review["objections"])[0]["proposedDisposition"]
                self.assertEqual(proposal["explanation"], f"站点实测 {words} 字")
            self.assertNotIn("proposedDisposition", w.load_objections_ledger(wd)["items"][0])

    def test_review_source_chunks_preserve_private_ledger_and_reconciliation(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "STATE_DIR", Path(tmp) / "state"), \
             patch.object(worker, "load_report_snapshot", return_value=(None, None)), \
             patch.object(worker, "safe_write"):
            wd = Path(tmp) / "wd"
            wd.mkdir()
            w = worker.Worker.__new__(worker.Worker)
            w.topic, w.trusted_verdicts = {"publicId": "chunk-review"}, {}
            # 包括 JSON 转义、CRLF、多字节字符及控制字符，重组后必须逐字符一致。
            source = ('核验 😀 "引文" \\路径\r\n\t\x01\b' * 700) + "结束"
            digest = hashlib.sha256(source.encode()).hexdigest()
            item = {"id": "a" * 64, "stage": "r3", "sourceFile": "verifier.md", "location": "verifier.md:1",
                    "fileSha256": digest, "sourceContent": source, "status": "OPEN"}
            w.save_objections_ledger(wd, {"version": 1, "items": [item]})
            (wd / "final.md").write_text("终稿定位：完成修复")
            result = {"report_file": "final.md", "objection_dispositions": {
                item["id"]: {"action": "FIX", "location": "终稿定位", "explanation": "修复依据"}}}
            materials = w.review_materials(wd, result)
            reviewed = json.loads(materials["objections"])
            chunks = reviewed[0]["sourceContent"]
            self.assertIsInstance(chunks, list)
            self.assertEqual("".join(chunks), source)
            self.assertEqual(reviewed[0]["fileSha256"], digest)
            self.assertEqual(w.load_objections_ledger(wd)["items"], [item])
            self.assertEqual(w.objection_digest(reviewed[0]), w.objection_digest(item))
            self.assertIn("数组各片直接拼接", materials["request"])
            self.assertEqual(json.loads(worker.render_review_objections([{"sourceContent": "短原文"}])),
                             [{"sourceContent": "短原文"}])
            for changed in (chunks[:-1], chunks[::-1], chunks + ["篡改"], chunks + [1]):
                altered = copy.deepcopy(reviewed)
                altered[0]["sourceContent"] = changed
                with self.assertRaises(RuntimeError):
                    w.resolve_topic_objections(wd, {item["id"]: "ACCEPT_FIX"}, "final-sha", altered)
                self.assertEqual(w.load_objections_ledger(wd)["items"], [item])
            w.resolve_topic_objections(wd, {item["id"]: "ACCEPT_FIX"}, "final-sha", reviewed)
            resolved = w.load_objections_ledger(wd)["items"][0]
            self.assertEqual(resolved["sourceContent"], source)
            self.assertTrue(w.objection_resolved(resolved, "final-sha"))
            self.assertEqual(resolved["resolution"]["verdict"], "ACCEPT_FIX")

    def test_shared_source_references_preserve_private_hashes_and_all_dispositions(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "STATE_DIR", Path(tmp) / "state"), \
             patch.object(worker, "load_report_snapshot", return_value=(None, None)):
            wd = Path(tmp) / "wd"
            wd.mkdir()
            w = worker.Worker.__new__(worker.Worker)
            w.topic, w.trusted_verdicts = {"publicId": "shared-source"}, {}
            source = ('核验原文 😀 "引用"\r\n' * 400) + "结束"
            digest = hashlib.sha256(source.encode()).hexdigest()
            items = [{"id": f"{n:064x}", "stage": "r3", "sourceFile": "verifier.md",
                      "location": f"verifier.md:{n + 1}", "fileSha256": digest,
                      "sourceContent": source, "status": "OPEN"} for n in range(3)]
            w.save_objections_ledger(wd, {"version": 1, "items": items})
            (wd / "final.md").write_text("终稿已逐项处理")
            result = {"report_file": "final.md", "objection_dispositions": {
                item["id"]: {"action": "FIX", "location": "终稿", "explanation": "修复依据"} for item in items}}
            materials = w.review_materials(wd, result)
            packed = json.loads(materials["objections"])
            self.assertIn("sourceRef", materials["request"])
            self.assertEqual([row.get("sourceRef") for row in packed], [None, items[0]["id"], items[0]["id"]])
            self.assertEqual(w.load_objections_ledger(wd)["items"], items)
            for kind in ("unknown", "forward", "different-hash", "both", "changed-source"):
                altered = copy.deepcopy(packed)
                if kind == "unknown": altered[1]["sourceRef"] = "f" * 64
                elif kind == "forward": altered[1]["sourceRef"] = items[2]["id"]
                elif kind == "different-hash": altered[1]["fileSha256"] = "b" * 64
                elif kind == "both": altered[1]["sourceContent"] = source
                else: altered[0]["sourceContent"].append("篡改")
                with self.subTest(kind=kind), self.assertRaises(RuntimeError):
                    w.resolve_topic_objections(wd, {item["id"]: "ACCEPT_FIX" for item in items}, "final-sha", altered)
                self.assertEqual(w.load_objections_ledger(wd)["items"], items)
            w.resolve_topic_objections(wd, {item["id"]: "ACCEPT_FIX" for item in items}, "final-sha", packed)
            resolved = w.load_objections_ledger(wd)["items"]
            self.assertTrue(all(w.objection_resolved(item, "final-sha") for item in resolved))
            self.assertTrue(all(item["sourceContent"] == source and "sourceRef" not in item for item in resolved))

    def test_shared_text_with_distinct_digest_spellings_roundtrips_and_reconciles(self):
        """摘要大小写都可通过既有校验，但引用必须与展开时的摘要表示相同。"""
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "STATE_DIR", Path(tmp) / "state"), \
             patch.object(worker, "load_report_snapshot", return_value=(None, None)):
            wd = Path(tmp) / "wd"
            wd.mkdir()
            w = worker.Worker.__new__(worker.Worker)
            w.topic, w.trusted_verdicts = {"publicId": "digest-spelling"}, {}
            source = "完整核验原文与可追溯定位。\n" * 100
            digest = hashlib.sha256(source.encode()).hexdigest()
            items = [{"id": f"{n:064x}", "stage": "r3", "sourceFile": f"verifier-{n}.md",
                      "location": f"verifier-{n}.md:1", "sourceContent": source,
                      "fileSha256": digest if n % 2 == 0 else digest.upper(), "status": "OPEN"}
                     for n in range(4)]
            w.save_objections_ledger(wd, {"version": 1, "items": items})
            (wd / "final.md").write_text("终稿已处理全部异议")
            result = {"report_file": "final.md", "objection_dispositions": {
                item["id"]: {"action": "FIX", "location": "终稿", "explanation": "修复依据"} for item in items}}
            packed = json.loads(w.review_materials(wd, result)["objections"])
            self.assertEqual([row.get("sourceRef") for row in packed], [None, None, items[0]["id"], items[1]["id"]])
            restored = worker.expand_review_objections(packed)
            self.assertEqual([w.objection_digest(row) for row in restored], [w.objection_digest(row) for row in items])
            altered = copy.deepcopy(packed)
            altered[2]["sourceRef"] = items[1]["id"]
            verdicts = {item["id"]: "ACCEPT_FIX" for item in items}
            with self.assertRaisesRegex(RuntimeError, "原文引用无效或摘要不一致"):
                w.resolve_topic_objections(wd, verdicts, "final-sha", altered)
            self.assertEqual(w.load_objections_ledger(wd)["items"], items)
            w.resolve_topic_objections(wd, verdicts, "final-sha", packed)
            resolved = w.load_objections_ledger(wd)["items"]
            self.assertTrue(all(w.objection_resolved(item, "final-sha") for item in resolved))
            self.assertEqual([item["fileSha256"] for item in resolved], [item["fileSha256"] for item in items])

    def test_resolve_topic_objections_only_updates_current_verdicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            wd = Path(tmp) / "wd"
            wd.mkdir(parents=True)
            with patch.object(worker, "STATE_DIR", state_dir), \
                 patch.object(worker, "safe_write"):
                w = worker.Worker.__new__(worker.Worker)
                w.topic = {"publicId": "t-obj-1"}
                oid1 = "1" * 64
                oid2 = "2" * 64
                source = wd / "verifier.md"
                source.write_text("核验原文")
                digest = hashlib.sha256(source.read_bytes()).hexdigest()
                for oid, stage in ((oid1, "r2"), (oid2, "r3")):
                    w.update_objections_ledger(wd, stage, [{"id": oid, "seat": "verifier",
                                                         "sourceFile": source.name, "fileSha256": digest}])
                reviewed = w.load_objections_ledger(wd)["items"]
                w.resolve_topic_objections(wd, {oid1: "ACCEPT_FIX"}, "sha-round-1", reviewed)
                with self.assertRaisesRegex(RuntimeError, "拒绝复用 ID"):
                    w.update_objections_ledger(wd, "r3", [{"id": oid1, "sourceFile": source.name,
                                                         "fileSha256": "f" * 64}])
                w.resolve_topic_objections(wd, {oid2: "ACCEPT_REBUTTAL"}, "sha-round-2", reviewed)
                ledger = w.load_objections_ledger(wd)
                by_id = {it["id"]: it for it in ledger["items"]}
                self.assertEqual(by_id[oid1]["resolution"]["reportSha256"], "sha-round-1")
                self.assertEqual(by_id[oid2]["resolution"]["reportSha256"], "sha-round-2")


class RoutesRegistrationTests(unittest.TestCase):
    def test_load_registered_routes_env_schema_and_fail_closed(self):
        # 1. 有效的 CLAUDE_ROUTES_JSON 能够加载并直接返回 routes 列表
        env_routes = {
            "routes": [
                {
                    "id": "route-env-worker-test",
                    "version": "1",
                    "endpoint": "https://api.env.com/anthropic",
                    "models": {"*": {"upstreamModel": "*"}}
                }
            ]
        }
        with patch.dict(os.environ, {"CLAUDE_ROUTES_JSON": json.dumps(env_routes)}, clear=False):
            loaded = worker.load_registered_routes()
            self.assertEqual(len(loaded), 1)
            self.assertEqual(loaded[0]["id"], "route-env-worker-test")

        # 2. 顶层为数组而非 {"routes": [...]} 必须显式抛出 RouteConfigurationError
        with patch.dict(os.environ, {"CLAUDE_ROUTES_JSON": json.dumps([{"id": "array"}])}, clear=False):
            with self.assertRaises(worker.RouteConfigurationError) as ctx:
                worker.load_registered_routes()
            self.assertIn("必须为包含 routes 列表的 JSON 对象", str(ctx.exception))

        # 3. 破损 JSON 必须显式抛出 RouteConfigurationError
        with patch.dict(os.environ, {"CLAUDE_ROUTES_JSON": "{invalid-json"}, clear=False):
            with self.assertRaises(worker.RouteConfigurationError) as ctx:
                worker.load_registered_routes()
            self.assertIn("JSON 解析失败", str(ctx.exception))


class DeepSeekBalanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_fetch_deepseek_balance_success_and_error(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_GET(self):
                if self.path.startswith("/redirect-probe"):
                    self.send_response(302)
                    self.send_header("Location", "http://attacker.example.com/steal")
                    self.end_headers()
                elif self.path == "/user/balance" and self.headers.get("Authorization") == "Bearer sk-test":
                    payload = json.dumps({
                        "is_available": True,
                        "balance_infos": [{
                            "currency": "CNY",
                            "total_balance": "110.00",
                            "granted_balance": "10.00",
                            "topped_up_balance": "100.00"
                        }]
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_response(401)
                    self.end_headers()

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # 1. 成功获取余额
            data, err = worker.fetch_deepseek_balance("sk-test", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(err)
            self.assertTrue(data["is_available"])
            self.assertEqual(data["balance_infos"][0]["total_balance"], "110.00")

            # 2. 错误凭据 401
            data, err = worker.fetch_deepseek_balance("sk-wrong", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("HTTP 401", err)

            # 3. 未传凭据
            data, err = worker.fetch_deepseek_balance("", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("未提供 API Key", err)

            # 4. 拒绝 302 重定向防止 Token 泄露
            data, err = worker.fetch_deepseek_balance("sk-test", endpoint=f"http://127.0.0.1:{port}/redirect-probe")
            self.assertIsNone(data)
        finally:
            server.shutdown()
            server.server_close()

    def test_parse_deepseek_balance(self):
        raw_json = json.dumps({
            "is_available": True,
            "balance_infos": [{
                "currency": "CNY",
                "total_balance": "110.50",
                "granted_balance": "10.50",
                "topped_up_balance": "100.00"
            }]
        })
        parsed = worker.parse_deepseek_balance(raw_json)
        self.assertIsNotNone(parsed)
        self.assertTrue(parsed["is_available"])
        self.assertEqual(parsed["currency"], "CNY")
        self.assertEqual(parsed["total_balance"], 110.50)
        self.assertEqual(parsed["granted_balance"], 10.50)
        self.assertEqual(parsed["topped_up_balance"], 100.00)

        # 嵌套格式
        wrapped = json.dumps({"provider": "deepseek", "balance": json.loads(raw_json)})
        parsed_wrapped = worker.parse_deepseek_balance(wrapped)
        self.assertEqual(parsed_wrapped["total_balance"], 110.50)

        # 多币种数组（USD 0.00 与 CNY 110.50）优先选取有余额的币种
        multi_curr = json.dumps({
            "is_available": True,
            "balance_infos": [
                {"currency": "USD", "total_balance": "0.00", "granted_balance": "0.00", "topped_up_balance": "0.00"},
                {"currency": "CNY", "total_balance": "110.50", "granted_balance": "10.50", "topped_up_balance": "100.00"}
            ]
        })
        parsed_multi = worker.parse_deepseek_balance(multi_curr)
        self.assertEqual(parsed_multi["currency"], "CNY")
        self.assertEqual(parsed_multi["total_balance"], 110.50)

        # 无效格式
        self.assertIsNone(worker.parse_deepseek_balance(""))
        self.assertIsNone(worker.parse_deepseek_balance("{}"))

    def test_account_change_deepseek_balance(self):
        pre = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "110.00"}]})
        post = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "109.85"}]})
        change = worker.account_change(pre, post, False, is_compat=True)
        self.assertEqual(change["provider"], "deepseek")
        self.assertEqual(change["currency"], "CNY")
        self.assertEqual(change["pre"], 110.00)
        self.assertEqual(change["post"], 109.85)
        self.assertEqual(change["net"], 0.15)
        self.assertEqual(change["status"], "ok")

        # 无法解析时回退
        fallback = worker.account_change(None, None, False, is_compat=True)
        self.assertEqual(fallback["status"], "unknown")
        self.assertIn("兼容路由额度未知", fallback["reason"])

    def test_run_preflight_and_stage_usage_with_deepseek_balance(self):
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        v2_cfg = {
            "protocol": 2, "configId": "test-ds-cfg",
            "routes": [ds_route],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "deepseek-flash", "effort": "high", "routeId": "route-deepseek-compat", "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"},
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": []},
            "finalReview": {}
        }
        w = worker.Worker()
        w.model_config = v2_cfg
        wd = self.state_dir / "workdir"
        (wd / "sota").mkdir(parents=True)

        bal_resp = {
            "is_available": True,
            "balance_infos": [{"currency": "CNY", "total_balance": "100.00", "granted_balance": "0.00", "topped_up_balance": "100.00"}]
        }
        with patch.object(worker, "load_route_secret", return_value="sk-ds-fake"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=(bal_resp, None)), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_proc = unittest.mock.MagicMock()
            mock_proc.returncode = 0
            mock_proc.stdout = "讨论组额度检查\n结论：可以开始\n"
            mock_proc.stderr = ""
            mock_agent.return_value = mock_proc

            fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
            fake_script.parent.mkdir(parents=True, exist_ok=True)
            fake_script.write_text("#!/bin/bash\nexit 0\n")
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")

            # 验证生成了 deepseek-balance.json 并作为环境变量传入
            bal_file = wd / "sota" / "deepseek-balance.json"
            self.assertTrue(bal_file.exists())
            written_bal = json.loads(bal_file.read_text())
            self.assertEqual(written_bal["status"], "ok")
            self.assertEqual(written_bal["balance"]["balance_infos"][0]["total_balance"], "100.00")

            call_args = mock_agent.call_args[0][0]
            self.assertTrue(any(a.startswith("DEEPSEEK_BALANCE_FILE=") for a in call_args))

        # 验证 record_stage_usage
        pre_bal = json.dumps({"provider": "deepseek", "balance": bal_resp})
        post_resp = {
            "is_available": True,
            "balance_infos": [{"currency": "CNY", "total_balance": "99.80", "granted_balance": "0.00", "topped_up_balance": "99.80"}]
        }
        post_bal = json.dumps({"provider": "deepseek", "balance": post_resp})
        reports = []
        with patch.object(w, "report", side_effect=lambda kind, msg, **k: reports.append(msg)):
            w.record_stage_usage(wd, "draft", "tag1", "2026-11-08T00:00:00Z", pre_bal, post_bal, {}, 0)

        host_file = wd / "sota" / "usage" / "tag1" / "host.json"
        self.assertTrue(host_file.exists())
        host_data = json.loads(host_file.read_text())
        self.assertEqual(host_data["claude_usage"]["status"], "ok")
        self.assertEqual(host_data["claude_usage"]["balance_diff"], 0.20)
        self.assertTrue(any("同期 DeepSeek 余额 ¥100.00→¥99.80（减少 ¥0.20）" in r for r in reports))

    def test_scoped_preflight_probes_opencode_seats_outside_the_compat_route(self):
        """Claude 席位走 OpenCode Go 兼容路由时，锁定脚本拿 Go 的余额判定同范围的 OpenCode 席位：
        另一份账户的席位（GLM Coding Plan）由执行器补一次不带余额文件的定向预检，未通过时等待复查。"""
        route = {"id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                 "endpoint": "https://opencode.example", "credentialRef": "cred-opencode-compat",
                 "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
        compat = {"runnerType": "claude", "modelId": "glm-5.3", "effort": None, "routeId": "route-opencode-compat",
                  "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"}
        glm = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
               "upstreamProviderId": "zhipuai-coding-plan", "routeId": "native", "routeRevision": "1",
               "originVendor": "zhipu", "modelFamily": "glm"}
        go = {**glm, "modelId": "opencode-go/glm-5.3", "upstreamProviderId": "opencode-go"}
        levels = {"quota_level": 0, "config_level": 0, "seat_level": 0, "overall": 0}
        levels_risk = {"quota_level": 1, "config_level": 0, "seat_level": 0, "overall": 1}
        go_balance = {"level": 0, "lines": ["数据来源：OpenCode 官方 API（实时，不消耗额度)", "可用状态：✅ 可用"]}
        claude_ok = {"level": 0, "lines": ["兼容路由（OpenCode）：✅ 可用"]}
        claude_risky = {"level": 1, "lines": ["5 小时窗口：已用 82% ⚠️"]}
        probed = ["本轮 OpenCode 席位机型：zhipuai-coding-plan/glm-5.4"]
        # 锁定脚本在直接给定席位计划时不生成配置快照，“插件配置”一项恒为不可用、退出码为 2；
        # 真实配置已由主预检核对，补测只看 OpenCode 额度项。
        config_blocked = {"席位配置": {"level": 0, "lines": ["席位计划：本次运行的固定清单快照"]},
                         "插件配置": {"level": 2, "lines": ["未取得项目专用配置：席位计划未生成配置快照"]}}
        passed = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 0, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：短请求探测成功（仅验证可用性，无法得知剩余量）"]}}}}
        passed_line = "机型 zhipuai-coding-plan/glm-5.4：短请求探测成功（仅验证可用性，无法得知剩余量）"
        passed_go = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 0, "lines": [
            "本轮 OpenCode 席位机型：opencode-go/glm-5.3",
            "机型 opencode-go/glm-5.3：短请求探测成功（仅验证可用性，无法得知剩余量）"]}}}}
        quota = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1308][已达到5小时的使用上限。]"]}}}}
        risky = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 1, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：短请求探测成功，但速率接近上限"]}}}}
        expired = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：您的 GLM Coding Plan 套餐已到期，暂无法使用"]}}}}
        unsupported = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1311] 当前套餐不支持该模型"]}}}}
        overload = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1305] 该模型当前访问量过大，请您稍后再试"]}}}}
        expired_main = {"level": 2, "lines": ["机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1309] 您的 GLM Coding Plan 套餐已到期"]}
        auth_main = {"level": 2, "lines": ["机型 zhipuai-coding-plan/glm-5.4：上游认证失败或未登录：invalid api key"]}
        mixed_auth = "机型 zhipuai-coding-plan/glm-5.4：上游认证失败或未登录：invalid api key"
        mixed_quota = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            mixed_auth, "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1308][已达到5小时的使用上限。]"]}}}}
        mixed_overload = {"code": 2, "parsed": {"details": {**config_blocked, "OpenCode": {"level": 2, "lines": probed + [
            mixed_auth, "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1305] 该模型当前访问量过大，请您稍后再试"]}}}}
        balance = {"is_available": True, "balance_infos": [{"currency": "USD", "total_balance": "20.00"}]}
        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 0\n")

        def run(seat, routes, host_binding, shots, stage="r1", scoped=True, providers=("claude", "opencode"),
                main_code=0, main_levels=None, main_details=None, stop_on_wait=False, seed_merged=False):
            details = main_details or {"Claude": claude_ok, **({"OpenCode": go_balance} if "opencode" in providers else {})}
            verdict_levels = main_levels or levels
            conclusion = "可以开始" if main_code == 0 else "有风险，建议确认后再开始"
            seen, main_calls = {}, []
            with tempfile.TemporaryDirectory(dir=self.state_dir) as tmp:
                wd = Path(tmp)
                (wd / "sota").mkdir()
                if seed_merged:
                    (wd / "sota" / "preflight-merged.json").write_text('{"stage":"stale"}', encoding="utf-8")
                w = worker.Worker()
                w.model_config = {
                    "protocol": 2, "configId": "mixed", "routes": routes,
                    "bindings": {"host": host_binding, "seat": seat},
                    "host": {"bindingRef": "host"}, "finalReview": {},
                    "council": {"seats": [{"id": i, "role": r, "bindingRef": "host"} for i, r in (
                        ("primary-chair", "chair"), ("skeptic", "skeptic"), ("verifier", "verifier"), ("secondary-chair", "chair"))
                        ] + [{"id": "advisor", "role": "advisor", "bindingRef": "seat"}]}}

                def run_agent(cmd, timeout, cwd=None, cancelled=None, env=None, cleanup_timeout=None, deadline=None):
                    main_calls.append(cmd)
                    # 主脚本按实际 --providers 请求范围写判定；scoped 原生补测时主检查只请求 Claude，
                    # 不能沿用测试声明的完整 providers 列表，否则会被范围校验判为未完成。
                    requested = ([item.strip() for item in cmd[cmd.index("--providers") + 1].split(",")
                                  if item.strip()] if "--providers" in cmd else list(providers))
                    selected = {worker.PREFLIGHT_PROVIDERS[name]: details[worker.PREFLIGHT_PROVIDERS[name]]
                                for name in requested
                                if worker.PREFLIGHT_PROVIDERS.get(name) in details}
                    (wd / "sota" / "preflight.json").write_text(json.dumps(
                        {**verdict_levels, "providers": requested, "details": selected or details}))
                    return subprocess.CompletedProcess(cmd, main_code, f"结论：{conclusion}\n", "")

                def snooze(until):
                    # 主预检结构性失败或末席未完成时可能尚未更新 OpenCode 项，保留旧快照语义。
                    if w.preflight:
                        seen.update(w.preflight.get("providers", {}).get("OpenCode") or {})
                        seen["code"] = w.preflight.get("code")
                        seen["conclusion"] = w.preflight.get("conclusion")
                    if stop_on_wait:
                        raise worker.Cancelled()

                with patch.object(worker, "PREFLIGHT_SCOPED", scoped), patch.object(worker, "HOME", self.state_dir), \
                        patch.object(worker, "load_route_secret", return_value="fixture"), \
                        patch.object(worker, "fetch_opencode_balance", return_value=(balance, None)), \
                        patch.object(worker, "load_registered_routes", return_value=routes), \
                        patch.object(worker, "run_agent", side_effect=run_agent), \
                        patch.object(w, "run_interpretation_preflight", side_effect=shots) as probe, \
                        patch.object(w, "sleep_until", side_effect=snooze) as sleep, patch.object(w, "report") as report:
                    try:
                        w.run_preflight(wd, stage)
                    except worker.Cancelled:
                        if not stop_on_wait:
                            raise
                files = {}
                for name in ("preflight.txt", "preflight.json", "preflight-merged.json"):
                    path = wd / "sota" / name
                    files[name] = path.read_text(encoding="utf-8") if path.exists() else None
            return SimpleNamespace(w=w, probe=probe, sleep=sleep, report=report, seen=seen, main=main_calls, files=files)

        # 1. 智谱席位：补测通过后放行，探测明细并入 OpenCode 额度项；兼容路由仍按自己的余额检查
        r = run(glm, [route], compat, [passed])
        self.assertEqual(r.probe.call_count, 1)
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")
        self.assertTrue(callable(r.probe.call_args.kwargs["manual"]["cancelled"]))
        r.sleep.assert_not_called()
        self.assertTrue(any(a.startswith("OPENCODE_BALANCE_FILE=") for a in r.main[0]), "兼容路由的余额检查保持不变")
        entry = r.w.preflight["providers"]["OpenCode"]
        self.assertEqual((r.w.preflight["code"], r.w.preflight["stage"], entry["level"]), (0, "r1", 0))
        self.assertEqual(entry["lines"], [passed_line], "兼容路由的余额明细不得混入原生账户摘要")

        # 2. 额度不足等待复查，等待原因只含探测明细
        r = run(glm, [route], compat, [quota, passed])
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
        self.assertEqual(r.seen["level"], 2)
        self.assertTrue(any("使用上限" in line for line in r.seen["lines"]))
        self.assertFalse(any("官方 API" in line for line in r.seen["lines"]), "不把兼容路由账户的余额混进等待原因")
        reason = next(call.kwargs["progress"]["waiting"]["reason"] for call in r.report.call_args_list if call.args[0] == "wait")
        self.assertIn("额度不可用", reason)

        # 2a. 预检未完成（code 5）：等待复查且不覆盖上次有效快照
        r = run(glm, [route], compat, [{"code": 5, "incomplete": True, "parsed": None}, passed])
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
        self.assertEqual(r.seen, {})
        reason = next(call.kwargs["progress"]["waiting"]["reason"] for call in r.report.call_args_list if call.args[0] == "wait")
        self.assertIn("未完成", reason)

        # 2b. 认证失效、套餐到期、1311 套餐不含该模型与结构性错误属于环境维护，不能伪装成额度等待
        for name, first, expected in (("auth", RuntimeError("OpenCode 定向预检失败：上游认证失败或未登录：invalid api key"), "上游认证失败"),
                                      ("expired", expired, "套餐已到期"),
                                      ("unsupported", unsupported, "不支持该模型"),
                                      ("mixed-quota", mixed_quota, "上游认证失败"),
                                      ("mixed-overload", mixed_overload, "上游认证失败")):
            with self.subTest(name=name):
                r = run(glm, [route], compat, [first, passed])
                self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
                self.assertEqual(r.seen["level"], 2)
                self.assertEqual(r.seen["code"], 3, "环境错误快照不能记成额度等待")
                self.assertNotEqual(r.seen["conclusion"], "可以开始")
                self.assertTrue(any(expected in line for line in r.seen["lines"]))
                errors = [call.args[1] for call in r.report.call_args_list if call.args[0] == "error"]
                self.assertTrue(any("环境检查未通过" in msg and expected in msg for msg in errors), errors)
                wait = next(call.kwargs["progress"]["waiting"] for call in r.report.call_args_list if call.args[0] == "wait")
                self.assertEqual(wait.get("kind"), "env")

        # 2g. 1305 平台过载与未匹配的探针失败按暂态复查，不谎报额度耗尽
        r = run(glm, [route], compat, [overload, passed])
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
        self.assertEqual(r.seen["code"], 2)
        wait = next(call.kwargs["progress"]["waiting"] for call in r.report.call_args_list if call.args[0] == "wait")
        self.assertEqual(wait.get("kind"), "transient")
        self.assertIn("访问量过大", wait["reason"])
        wait_messages = [call.args[1] for call in r.report.call_args_list if call.args[0] == "wait"]
        self.assertTrue(any("暂未通过" in msg for msg in wait_messages), wait_messages)
        self.assertFalse(any("额度恢复" in msg for msg in wait_messages), wait_messages)

        # 2h. 主预检自身是配置/席位结构故障时保持原样阻断，不用原生查询冒充可用
        native_host = {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "effort": "high",
                       "routeId": "native", "routeRevision": "1", "originVendor": "anthropic", "modelFamily": "claude"}
        structural_levels = {"quota_level": 0, "config_level": 2, "seat_level": 0, "overall": 2}
        for name, detail in (("expired-main", expired_main), ("auth-main", auth_main),
                             ("mixed-main", {"level": 2, "lines": [
                                 mixed_auth,
                                 "机型 zhipuai-coding-plan/glm-5.4：探测执行失败：[1308][已达到5小时的使用上限。]"]})):
            with self.subTest(name=name):
                r = run(glm, [], native_host, [passed], main_code=2, main_levels=structural_levels,
                        main_details={"Claude": claude_ok, "OpenCode": detail}, stop_on_wait=True)
                self.assertEqual((r.probe.call_count, r.sleep.call_count), (0, 1))
                wait = next(call.kwargs["progress"]["waiting"] for call in r.report.call_args_list if call.args[0] == "wait")
                self.assertEqual(wait.get("kind"), "env")
                errors = [call.args[1] for call in r.report.call_args_list if call.args[0] == "error"]
                self.assertTrue(any("环境检查未通过" in msg for msg in errors), errors)

        # 2h2. 兼容/其他 Runner 阻塞但原生 OpenCode 正常：仍查询一次原生账户并显示结果，整体按既有阻塞等待
        other_blocked = {"level": 2, "lines": ["⛔ 5 小时窗口已用 100%，12-13 18:00 重置"]}
        r = run(glm, [route], compat, [passed], main_code=2, main_levels={
            "quota_level": 2, "config_level": 0, "seat_level": 0, "overall": 2},
            main_details={"Claude": other_blocked, "OpenCode": go_balance}, stop_on_wait=True)
        self.assertEqual(r.probe.call_count, 1)
        self.assertEqual(r.w.preflight["providers"]["OpenCode"]["level"], 0)
        self.assertEqual(r.seen.get("code"), 2)
        wait = next(call.kwargs["progress"]["waiting"] for call in r.report.call_args_list if call.args[0] == "wait")
        self.assertNotEqual(wait.get("kind"), "env")
        self.assertIn("Claude", wait["reason"])

        # 2i. 补测明细与最终合并判定写入阶段归档，原始脚本判定保持不变
        r = run(glm, [route], compat, [passed])
        merged = json.loads(r.files["preflight-merged.json"])
        self.assertEqual((merged["original_code"], merged["final_code"], merged["final_conclusion"]),
                         (0, 0, "可以开始"))
        self.assertEqual(merged["supplemental"][0]["model"], "zhipuai-coding-plan/glm-5.4")
        self.assertIn("结论：可以开始", r.files["preflight.txt"])
        self.assertIn("补充预检", r.files["preflight.txt"])
        self.assertIn("最终判定：code=0", r.files["preflight.txt"])
        self.assertNotIn("补充预检", r.files["preflight.json"], "原始脚本判定不得被改写")
        r = run(glm, [route], compat, [risky])
        merged = json.loads(r.files["preflight-merged.json"])
        self.assertEqual((merged["original_code"], merged["final_code"], merged["final_conclusion"]),
                         (0, 1, "有风险，建议确认后再开始"))
        self.assertIn("最终判定：code=1", r.files["preflight.txt"])

        # 2j. 新阶段没有补测时清理旧合并审计，避免与新的原始判定并存
        r = run(glm, [], native_host, [passed], scoped=False, seed_merged=True)
        self.assertIsNone(r.files["preflight-merged.json"])
        self.assertIsNotNone(r.files["preflight.txt"])

        # 2c. 补测为有风险时总体等级与结论同步降级，走风险提示而非静默放行
        r = run(glm, [route], compat, [risky])
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (1, 0))
        self.assertEqual((r.w.preflight["code"], r.w.preflight["providers"]["OpenCode"]["level"]), (1, 1))
        self.assertEqual(r.w.preflight["conclusion"], "有风险，建议确认后再开始")
        infos = [call.args[1] for call in r.report.call_args_list if call.args[0] == "info"]
        self.assertTrue(any("有风险" in msg for msg in infos), infos)

        # 2d. 主预检本身为风险等级时，补测通过也不能丢掉风险提示
        risk_details = {"Claude": claude_risky, "OpenCode": go_balance}
        r = run(glm, [route], compat, [passed], main_code=1, main_levels=levels_risk, main_details=risk_details)
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (1, 0))
        self.assertEqual(r.w.preflight["code"], 1)
        self.assertEqual(r.w.preflight["conclusion"], "有风险，建议确认后再开始")
        infos = [call.args[1] for call in r.report.call_args_list if call.args[0] == "info"]
        self.assertTrue(any("有风险" in msg and "Claude" in msg for msg in infos), infos)

        # 2e/2f. 主预检风险叠加补测额度不足或环境错误时，分别进入额度等待与环境维护
        for name, first, seen_code, wait_kind in (("quota", quota, 2, None), ("env", expired, 3, "env")):
            with self.subTest(name=name):
                r = run(glm, [route], compat, [first, passed], main_code=1,
                        main_levels=levels_risk, main_details=risk_details)
                self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
                self.assertEqual(r.seen["code"], seen_code)
                wait = next(call.kwargs["progress"]["waiting"] for call in r.report.call_args_list if call.args[0] == "wait")
                self.assertEqual(wait.get("kind"), wait_kind)

        # 3. opencode-go Provider 不能证明与兼容路由同账户：同样补测，额度不足时不得放行
        r = run(go, [route], compat, [passed_go])
        self.assertEqual(r.probe.call_count, 1)
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "opencode-go/glm-5.3")
        r.sleep.assert_not_called()
        self.assertEqual(r.w.preflight["providers"]["OpenCode"]["lines"],
                         ["机型 opencode-go/glm-5.3：短请求探测成功（仅验证可用性，无法得知剩余量）"])
        r = run(go, [route], compat, [quota, passed])
        self.assertEqual((r.probe.call_count, r.sleep.call_count), (2, 1))
        self.assertEqual(r.seen["level"], 2)
        reason = next(call.kwargs["progress"]["waiting"]["reason"] for call in r.report.call_args_list if call.args[0] == "wait")
        self.assertIn("OpenCode 额度不可用", reason)

        # 4. Claude 席位走 DeepSeek 兼容路由：原生 OpenCode 仍按自己的账户查询并短请求
        ds_route = copy.deepcopy(next(x for x in worker.load_registered_routes() if x.get("id") == "route-deepseek-compat"))
        ds_host = {"runnerType": "claude", "modelId": "deepseek-flash", "effort": "high", "routeId": "route-deepseek-compat",
                   "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}
        r = run(glm, [ds_route], ds_host, [passed])
        self.assertEqual(r.probe.call_count, 1)
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")
        r.sleep.assert_not_called()

        # 5. 未按范围检查，或本阶段不调用 OpenCode 席位：维持原状
        for scoped, stage, providers in ((False, "r1", ("claude", "opencode")), (True, "draft", ("claude",))):
            with self.subTest(scoped=scoped, stage=stage):
                r = run(glm, [route], compat, [passed], stage=stage, scoped=scoped, providers=providers)
                r.probe.assert_not_called()
                r.sleep.assert_not_called()

        # 6. 旧快照的分栏写法：补测时补齐命名空间
        r = run({**glm, "modelId": "glm-5.4"}, [route], compat, [passed])
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")

    def test_manual_preflight_separates_opencode_seats_from_the_compat_route_balance(self):
        # 手工额度检查：Claude 席位走 OpenCode Go 兼容路由且本阶段有 OpenCode 席位时分两段执行，
        # 兼容路由按自己的余额、OpenCode 席位逐个探测，席位耗尽不再被 Go 的余额掩盖。
        route = {"id": "route-opencode-compat", "version": "2", "originVendor": "opencode", "modelFamily": "opencode",
                 "endpoint": "https://opencode.example", "credentialRef": "cred-opencode-compat",
                 "models": {"glm-5.3": {"upstreamModel": "glm-5.3", "originVendor": "zhipu", "modelFamily": "glm"}}}
        compat = {"runnerType": "claude", "modelId": "glm-5.3", "effort": None, "routeId": "route-opencode-compat",
                  "routeRevision": "2", "originVendor": "zhipu", "modelFamily": "glm"}
        glm = {"runnerType": "opencode", "modelId": "zhipuai-coding-plan/glm-5.4", "effort": None,
               "upstreamProviderId": "zhipuai-coding-plan", "routeId": "native", "routeRevision": "1",
               "originVendor": "zhipu", "modelFamily": "glm"}
        go = {**glm, "modelId": "opencode-go/glm-5.3", "upstreamProviderId": "opencode-go"}
        ds_route = copy.deepcopy(next(x for x in worker.load_registered_routes() if x.get("id") == "route-deepseek-compat"))
        ds_host = {"runnerType": "claude", "modelId": "deepseek-flash", "effort": "high", "routeId": "route-deepseek-compat",
                   "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}
        levels = {"quota_level": 0, "config_level": 0, "seat_level": 0, "overall": 0}
        go_balance = {"level": 0, "lines": ["数据来源：OpenCode 官方 API"]}
        details = {"Claude": {"level": 0, "lines": ["兼容路由（OpenCode）：可用"]}, "Codex": {"level": 0, "lines": ["ok"]},
                   "OpenCode": go_balance}
        balance = {"currency": "USD", "total_balance": "20.00"}
        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 0\n")
        roles = {"primary-chair": "chair", "skeptic": "skeptic", "advisor": "advisor", "verifier": "verifier",
                 "secondary-chair": "chair"}

        def shot(spec, verdict, level):
            return {"code": level, "parsed": {"details": {"OpenCode": {"level": level, "lines": [
                f"本轮 OpenCode 席位机型：{spec}", f"机型 {spec}：{verdict}"]}}}}

        ok = lambda spec: shot(spec, "短请求探测成功", 0)  # noqa: E731
        exhausted = lambda spec: shot(spec, "探测执行失败：[1308][已达到5小时的使用上限。]", 2)  # noqa: E731

        def run(seats, probes, providers=("claude", "opencode"), main_code=0, via="opencode",
                main_levels=None, main_details=None):
            routes, host = {"opencode": ([route], compat), "deepseek": ([ds_route], ds_host)}[via]
            with tempfile.TemporaryDirectory(dir=self.state_dir) as tmp:
                wd = Path(tmp)
                (wd / "sota").mkdir()
                w = worker.Worker()
                refs = {role: f"seat{i}" for i, role in enumerate(seats)}
                w.model_config = {
                    "protocol": 2, "configId": "mixed", "routes": routes,
                    "bindings": {"host": host, **{refs[role]: b for role, b in seats.items()}},
                    "host": {"bindingRef": "host"}, "finalReview": {},
                    "council": {"seats": [{"id": role, "role": kind, "bindingRef": refs.get(role, "host")}
                                          for role, kind in roles.items()]}}

                def run_agent(cmd, timeout, cwd=None, cancelled=None, env=None, cleanup_timeout=None, deadline=None):
                    requested = cmd[cmd.index("--providers") + 1].split(",") if "--providers" in cmd else []
                    if main_code != 5:
                        target = Path(next(a.split("=", 1)[1] for a in cmd if a.startswith("QUOTA_RESULT_FILE=")))
                        target.write_text(json.dumps({**(main_levels or levels), "providers": requested, "details": {
                            worker.PREFLIGHT_PROVIDERS[k]: (main_details or details)[worker.PREFLIGHT_PROVIDERS[k]]
                            for k in requested}}))
                    return subprocess.CompletedProcess(cmd, main_code, "", "")

                manual = {"providers": list(providers), "cancelled": lambda: False,
                          "deadline": time.monotonic() + 60, "tmpdir": str(wd)}
                with patch.object(worker, "HOME", self.state_dir), \
                        patch.object(worker, "load_route_secret", return_value="fixture"), \
                        patch.object(worker, "fetch_opencode_balance", return_value=(balance, None)) as fetch, \
                        patch.object(worker, "fetch_deepseek_balance", return_value=(
                            {"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "100.00"}]}, None)), \
                        patch.object(worker, "load_registered_routes", return_value=routes), \
                        patch.object(worker, "run_agent", side_effect=run_agent) as main, \
                        patch.object(w, "run_interpretation_preflight", side_effect=probes) as probe, \
                        patch.object(w, "report"):
                    result = w.run_preflight(wd, "r1", manual=manual)
            return SimpleNamespace(result=result, probe=probe, main=main, fetch=fetch)

        # 1. 分两段：主预检只查 Claude 并带兼容路由的余额，智谱席位单独探测后放行
        r = run({"advisor": glm}, [ok("zhipuai-coding-plan/glm-5.4")])
        cmd = r.main.call_args.args[0]
        self.assertEqual(cmd[cmd.index("--providers") + 1], "claude")
        self.assertTrue(any(a.startswith("OPENCODE_BALANCE_FILE=") for a in cmd), "兼容路由仍按自己的余额检查")
        self.assertEqual(r.fetch.call_count, 1)
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")
        self.assertEqual((r.result["code"], r.result["checked"]), (0, ["Claude", "OpenCode"]))
        self.assertEqual(set(r.result["parsed"]["providers"]), {"Claude", "OpenCode"})
        self.assertEqual(r.result["parsed"]["providers"]["OpenCode"]["level"], 0)

        # 2. 智谱席位耗尽：OpenCode 额度项不可用，Claude 的 Go 余额可用不再掩盖它
        r = run({"advisor": glm}, [exhausted("zhipuai-coding-plan/glm-5.4")])
        self.assertEqual(r.result["code"], 2)
        self.assertEqual(r.result["parsed"]["providers"]["Claude"]["level"], 0)
        self.assertEqual(r.result["parsed"]["providers"]["OpenCode"]["level"], 2)
        self.assertIn("使用上限", "\n".join(r.result["parsed"]["providers"]["OpenCode"]["lines"]))

        # 3. 多个 OpenCode 席位逐个探测，取最高等级
        r = run({"advisor": glm, "skeptic": go},
                [exhausted("opencode-go/glm-5.3"), ok("zhipuai-coding-plan/glm-5.4")])
        self.assertEqual([c.args[1]["modelId"] for c in r.probe.call_args_list],
                         ["opencode-go/glm-5.3", "zhipuai-coding-plan/glm-5.4"])
        entry = r.result["parsed"]["providers"]["OpenCode"]
        self.assertEqual(entry["level"], 2)
        self.assertIn("使用上限", entry["lines"][0])
        self.assertTrue(any("可用席位" in line and "zhipuai-coding-plan/glm-5.4" in line for line in entry["lines"]))

        # 席位定向预检取原始结果：认证失效这类错误由执行器分类，不让定向预检自己抛出
        self.assertTrue(r.probe.call_args.kwargs["manual"]["return_raw"])
        # 席位有风险（等级 1）：OpenCode 额度项与结果退出码随之升为 1
        r = run({"advisor": glm}, [shot("zhipuai-coding-plan/glm-5.4", "限流，稍后可能不可用", 1)])
        self.assertEqual((r.result["code"], r.result["parsed"]["providers"]["OpenCode"]["level"]), (1, 1))

        # 4. 已完成的认证失败和套餐到期保留原因；任一席未完成则放弃整轮结果。
        for name, first, expected in (
                ("auth-raw", shot("zhipuai-coding-plan/glm-5.4", "探测执行失败：上游认证失败或未登录：invalid api key", 2), "上游认证失败"),
                ("auth-raised", RuntimeError("OpenCode 定向预检失败：上游认证失败或未登录：invalid api key"), "上游认证失败"),
                ("expired", shot("zhipuai-coding-plan/glm-5.4", "探测返回错误：[1309][套餐已到期。]", 2), "套餐已到期")):
            with self.subTest(name=name):
                r = run({"advisor": glm}, [first])
                entry = r.result["parsed"]["providers"]["OpenCode"]
                self.assertEqual(entry["level"], 2)
                self.assertTrue(any(expected in line for line in entry["lines"]))

        r = run({"advisor": glm}, [{"code": 5, "incomplete": True, "parsed": None}])
        r.main.assert_called_once()
        self.assertEqual(r.result, {"code": 5, "incomplete": True})

        # 5. 只查 OpenCode：不跑主预检，也不取兼容路由的余额
        r = run({"advisor": glm}, [ok("zhipuai-coding-plan/glm-5.4")], providers=("opencode",))
        r.main.assert_not_called()
        r.fetch.assert_not_called()
        self.assertEqual((r.result["code"], r.result["checked"]), (0, ["OpenCode"]))
        self.assertEqual(set(r.result["parsed"]["providers"]), {"OpenCode"})

        # 6. 主预检未完成：原样返回，不再探测
        r = run({"advisor": glm}, [], main_code=5)
        r.probe.assert_not_called()
        self.assertTrue(r.result["incomplete"])

        # 6b. 主预检已判定环境维护：最终结果整体失败，不再为会被丢弃的判定消耗席位探测
        r = run({"advisor": glm}, [], main_code=2,
                main_levels={"quota_level": 0, "config_level": 2, "seat_level": 0, "overall": 2},
                main_details={"Claude": {"level": 2, "lines": ["插件配置错误"]}})
        r.probe.assert_not_called()
        self.assertEqual(r.result.get("environment_failure"), "讨论组环境检查未通过，保留既有额度快照")

        # 6c. 多席位末尾失败：失败明细排在成功明细前，站点只保留前 4 行时仍能看到真实原因
        five = {"primary-chair": glm, "skeptic": go, "advisor": glm, "verifier": go,
                "secondary-chair": {**glm, "modelId": "zhipuai-coding-plan/glm-5.3"}}
        r = run(five, [ok("zhipuai-coding-plan/glm-5.4"), ok("opencode-go/glm-5.3"),
                       exhausted("zhipuai-coding-plan/glm-5.3")])
        entry = r.result["parsed"]["providers"]["OpenCode"]
        self.assertEqual(entry["level"], 2)
        self.assertIn("机型 zhipuai-coding-plan/glm-5.3", entry["lines"][0])
        self.assertIn("使用上限", "\n".join(entry["lines"][:4]), "站点裁剪到 4 行后仍须保留失败原因")
        self.assertFalse(any(line.startswith("本轮 OpenCode 席位机型：") for line in entry["lines"]),
                         "重复的机型总览标题不占用明细预算")
        self.assertEqual(sum(line.startswith("可用席位：") for line in entry["lines"]), 1)

        # 7. 本阶段没有 OpenCode 席位时不拆分；有原生席位时即使 Claude 走 DeepSeek 兼容路由也拆分
        r = run({}, [], via="opencode")
        cmd = r.main.call_args.args[0]
        self.assertEqual(cmd[cmd.index("--providers") + 1], "claude,opencode")
        r.probe.assert_not_called()
        entry = r.result["parsed"]["providers"]["OpenCode"]
        self.assertEqual((entry["level"], entry["lines"]), (0, go_balance["lines"]))
        r = run({"advisor": glm}, [ok("zhipuai-coding-plan/glm-5.4")], via="deepseek")
        cmd = r.main.call_args.args[0]
        self.assertEqual(cmd[cmd.index("--providers") + 1], "claude")
        self.assertEqual(r.probe.call_count, 1)
        self.assertEqual(r.probe.call_args.args[1]["modelId"], "zhipuai-coding-plan/glm-5.4")
        entry = r.result["parsed"]["providers"]["OpenCode"]
        self.assertLess(entry["level"], 2)
        self.assertIn("短请求探测成功", "\n".join(entry["lines"]))

        # 8. 探测途中取消：原样抛出
        with self.assertRaises(worker.Cancelled):
            run({"advisor": glm}, [worker.Cancelled()])

    def test_run_claude_injects_deepseek_balance_file(self):
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        w = worker.Worker()
        w.generation = 1
        w.lease_token = "lease"
        w.proxy = unittest.mock.MagicMock()
        w.proxy.issue_token.return_value = "token"
        w.model_config = {
            "protocol": 2, "bindings": {
                "b-ds": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}
            },
            "routes": [ds_route],
            "host": {"bindingRef": "b-ds"},
            "council": {"seats": []},
            "finalReview": {}
        }
        wd = self.state_dir / "workdir"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        ds_file = wd / "sota" / "deepseek-balance.json"
        ds_file.write_text(json.dumps({"status": "ok"}))

        captured_settings = {}
        def fake_stage_settings(seats_file, extra_settings_env, api_key_helper=None):
            captured_settings.clear()
            captured_settings.update(extra_settings_env or {})
            return "settings"

        def fake_popen(cmd, *args, **kwargs):
            p = unittest.mock.MagicMock()
            p.communicate.return_value = (b"", b"")
            p.returncode = 0
            p.poll.return_value = 0
            return p

        # 1. 当 active_balance_file 为 None 时，即使磁盘残留固定文件，也绝不注入
        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass
        self.assertNotIn("DEEPSEEK_BALANCE_FILE", captured_settings)

        # 2. 当 active_balance_file 存在时，注入该临时快照，并在 run_claude 结束后清理
        round_ds = wd / "sota" / "deepseek-balance-round1.json"
        round_ds.write_text(json.dumps({"status": "ok", "balance": {"is_available": True}}))
        w.active_balance_file = round_ds

        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass

        self.assertIn("DEEPSEEK_BALANCE_FILE", captured_settings)
        self.assertEqual(captured_settings["DEEPSEEK_BALANCE_FILE"], str(round_ds))
        self.assertFalse(round_ds.exists(), "run_claude 执行完毕后应回收本轮临时快照")
        self.assertIsNone(w.active_balance_file)

    def test_fetch_opencode_balance_success_and_error(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_GET(self):
                if self.path.startswith("/redirect-probe"):
                    self.send_response(302)
                    self.send_header("Location", "http://attacker.example.com/steal")
                    self.end_headers()
                elif self.path == "/zen/go/v1/usage" and self.headers.get("Authorization") == "Bearer sk-oc-test":
                    payload = json.dumps({
                        "success": True,
                        "data": {
                            "rolling_5h": {"used_percent": 12.5, "limit_reached": False, "reset_at": "2026-11-14T18:00:00Z"},
                            "weekly": {"used_percent": 45.0, "limit_reached": False, "reset_at": "2026-11-16T00:00:00Z"},
                            "monthly": {"used_percent": 30.0, "limit_reached": False, "reset_at": "2026-12-01T00:00:00Z"}
                        }
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path == "/zen/go/v1/usage" and self.headers.get("Authorization") == "Bearer sk-oc-402":
                    self.send_response(402)
                    self.end_headers()
                elif self.path == "/zen/go/v1/usage" and self.headers.get("Authorization") == "Bearer sk-oc-429":
                    self.send_response(429)
                    self.end_headers()
                else:
                    self.send_response(401)
                    self.end_headers()

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # 1. 成功获取使用量
            data, err = worker.fetch_opencode_balance("sk-oc-test", endpoint=f"http://127.0.0.1:{port}/inference/go")
            self.assertIsNone(err)
            self.assertTrue(data["success"])
            self.assertEqual(data["data"]["rolling_5h"]["used_percent"], 12.5)

            # 2. 错误凭据 401
            data, err = worker.fetch_opencode_balance("sk-wrong", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("HTTP 401", err)

            # 3. 欠费 402
            data, err = worker.fetch_opencode_balance("sk-oc-402", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("HTTP 402", err)

            # 4. 限额 429
            data, err = worker.fetch_opencode_balance("sk-oc-429", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("HTTP 429", err)

            # 5. 未传凭据
            data, err = worker.fetch_opencode_balance("", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIn("未提供 API Key", err)

            # 6. 拒绝 302 重定向防止 Token 泄露
            data, err = worker.fetch_opencode_balance("sk-oc-test", endpoint=f"http://127.0.0.1:{port}/redirect-probe")
            self.assertIsNone(data)
        finally:
            server.shutdown()
            server.server_close()

    def test_parse_opencode_balance(self):
        # 1. Go 使用量结构
        usage_json = json.dumps({
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": 15.0, "limit_reached": False},
                "weekly": {"used_percent": 60.5, "limit_reached": False},
                "monthly": {"used_percent": 30.0, "limit_reached": False}
            }
        })
        parsed = worker.parse_opencode_balance(usage_json)
        self.assertIsNotNone(parsed)
        self.assertTrue(parsed["is_available"])
        self.assertFalse(parsed["limit_reached"])
        self.assertEqual(parsed["max_used_percent"], 60.5)
        self.assertEqual(parsed["status"], "ok")
        self.assertEqual(parsed["type"], "usage_limits")

        # 2. 已达限额
        usage_limit_json = json.dumps({
            "rolling_5h": {"used_percent": 100.0, "limit_reached": True}
        })
        parsed_limit = worker.parse_opencode_balance(usage_limit_json)
        self.assertFalse(parsed_limit["is_available"])
        self.assertTrue(parsed_limit["limit_reached"])
        self.assertEqual(parsed_limit["max_used_percent"], 100.0)
        self.assertEqual(parsed_limit["status"], "blocked")

        # 3. 钱包余额结构
        wallet_json = json.dumps({
            "is_available": True,
            "total_balance": "50.00",
            "currency": "USD"
        })
        parsed_wallet = worker.parse_opencode_balance(wallet_json)
        self.assertTrue(parsed_wallet["is_available"])
        self.assertEqual(parsed_wallet["total_balance"], 50.0)
        self.assertEqual(parsed_wallet["currency"], "USD")
        self.assertEqual(parsed_wallet["type"], "wallet_balance")

        # 4. 包装结构
        wrapped = json.dumps({"provider": "opencode", "balance": json.loads(usage_json)})
        parsed_wrapped = worker.parse_opencode_balance(wrapped)
        self.assertEqual(parsed_wrapped["max_used_percent"], 60.5)

        # 5. 空数据或无周期对象字段（空/未知结构不输出 ok，返回 None）
        empty_data = json.dumps({"success": True, "data": {}})
        self.assertIsNone(worker.parse_opencode_balance(empty_data))
        no_periods = json.dumps({"success": True, "data": {"other_field": 123}})
        self.assertIsNone(worker.parse_opencode_balance(no_periods))

        # 6. is_available: "false"（非布尔字符串）严格判定为 False
        unavail_str = json.dumps({
            "success": True,
            "data": {
                "is_available": "false",
                "rolling_5h": {"used_percent": 10.0, "limit_reached": False}
            }
        })
        parsed_unavail = worker.parse_opencode_balance(unavail_str)
        self.assertIsNotNone(parsed_unavail)
        self.assertFalse(parsed_unavail["is_available"])
        self.assertFalse(parsed_unavail["limit_reached"])
        self.assertEqual(parsed_unavail["max_used_percent"], 10.0)
        self.assertEqual(parsed_unavail["status"], "blocked")

        # 7. used_percent 带 % 解析，非法/仅 reset_at 判 None，limit_reached: "false" 不误阻断
        percent_str = json.dumps({
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": "88%", "limit_reached": False}
            }
        })
        parsed_pct = worker.parse_opencode_balance(percent_str)
        self.assertIsNotNone(parsed_pct)
        self.assertEqual(parsed_pct["max_used_percent"], 88.0)
        self.assertEqual(parsed_pct["status"], "ok")

        unparseable_str = json.dumps({
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": "abc", "limit_reached": False}
            }
        })
        self.assertIsNone(worker.parse_opencode_balance(unparseable_str))
        for invalid_percent in ("NaN", "Infinity", -5):
            invalid_str = json.dumps({
                "usage": {"rolling": {"status": "ok", "percent": invalid_percent}}
            })
            self.assertIsNone(worker.parse_opencode_balance(invalid_str))

        reset_only_str = json.dumps({
            "success": True,
            "data": {
                "rolling_5h": {"reset_at": "2026-11-14T18:00:00Z"}
            }
        })
        self.assertIsNone(worker.parse_opencode_balance(reset_only_str))

        lr_false_str = json.dumps({
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": 15.0, "limit_reached": "false"}
            }
        })
        parsed_lr_false = worker.parse_opencode_balance(lr_false_str)
        self.assertIsNotNone(parsed_lr_false)
        self.assertFalse(parsed_lr_false["limit_reached"])
        self.assertTrue(parsed_lr_false["is_available"])

        # 8. 官方真实 usage 结构（包含 rolling, weekly, monthly, percent, status: "ok", resetsAt）
        real_usage_json = json.dumps({
            "usage": {
                "rolling": {
                    "status": "ok",
                    "percent": 2,
                    "resetsAt": "2026-11-15T12:23:54.000Z"
                },
                "weekly": {
                    "status": "ok",
                    "percent": 18,
                    "resetsAt": "2026-11-16T00:00:00.000Z"
                },
                "monthly": {
                    "status": "ok",
                    "percent": 9,
                    "resetsAt": "2026-12-14T05:26:27.000Z"
                }
            }
        })
        parsed_real = worker.parse_opencode_balance(real_usage_json)
        self.assertIsNotNone(parsed_real)
        self.assertTrue(parsed_real["is_available"])
        self.assertFalse(parsed_real["limit_reached"])
        self.assertEqual(parsed_real["max_used_percent"], 18.0)
        self.assertEqual(parsed_real["status"], "ok")
        self.assertEqual(parsed_real["type"], "usage_limits")

        # 9. 官方结构状态异常（非 ok）触发限额阻断
        real_limited_json = json.dumps({
            "usage": {
                "rolling": {
                    "status": "limited",
                    "percent": 100,
                    "resetsAt": "2026-11-15T12:23:54.000Z"
                }
            }
        })
        parsed_real_limited = worker.parse_opencode_balance(real_limited_json)
        self.assertIsNotNone(parsed_real_limited)
        self.assertFalse(parsed_real_limited["is_available"])
        self.assertTrue(parsed_real_limited["limit_reached"])
        self.assertEqual(parsed_real_limited["max_used_percent"], 100.0)
        self.assertEqual(parsed_real_limited["status"], "blocked")

        # 10. 官方结构缺 percent 仅带 status: "limited" 同样准确锁定阻断
        status_only_limited_json = json.dumps({
            "usage": {
                "rolling": {
                    "status": "limited"
                }
            }
        })
        parsed_status_only_limited = worker.parse_opencode_balance(status_only_limited_json)
        self.assertIsNotNone(parsed_status_only_limited)
        self.assertFalse(parsed_status_only_limited["is_available"])
        self.assertTrue(parsed_status_only_limited["limit_reached"])
        self.assertIsNone(parsed_status_only_limited["max_used_percent"])
        self.assertEqual(parsed_status_only_limited["status"], "blocked")

        # 12. warning / near_limit 只记录告警，不冒充限额
        for status_value in ("warning", "near_limit"):
            warning_json = json.dumps({
                "usage": {"rolling": {"status": status_value, "percent": 85}}
            })
            parsed_warning = worker.parse_opencode_balance(warning_json)
            self.assertIsNotNone(parsed_warning)
            self.assertTrue(parsed_warning["is_available"])
            self.assertFalse(parsed_warning["limit_reached"])
            self.assertEqual(parsed_warning["max_used_percent"], 85.0)
            self.assertEqual(parsed_warning["status"], "warning")

        # 13. 未知状态保留 unknown，不冒充限额
        unknown_json = json.dumps({
            "usage": {"rolling": {"status": "mystery", "percent": 10}}
        })
        parsed_unknown = worker.parse_opencode_balance(unknown_json)
        self.assertIsNotNone(parsed_unknown)
        self.assertTrue(parsed_unknown["is_available"])
        self.assertFalse(parsed_unknown["limit_reached"])
        self.assertEqual(parsed_unknown["max_used_percent"], 10.0)
        self.assertEqual(parsed_unknown["status"], "unknown")

        # 14. 空或无效格式
        self.assertIsNone(worker.parse_opencode_balance(""))
        self.assertIsNone(worker.parse_opencode_balance("{}"))

    def test_account_change_opencode_balance(self):
        # 钱包余额模式
        pre = json.dumps({"is_available": True, "total_balance": "50.00", "currency": "USD"})
        post = json.dumps({"is_available": True, "total_balance": "48.50", "currency": "USD"})
        change = worker.account_change(pre, post, False, is_compat=True)
        self.assertEqual(change["provider"], "opencode")
        self.assertEqual(change["currency"], "USD")
        self.assertEqual(change["pre"], 50.00)
        self.assertEqual(change["post"], 48.50)
        self.assertEqual(change["net"], 1.50)
        self.assertEqual(change["status"], "ok")

        # 使用量模式
        pre_usage = json.dumps({"rolling_5h": {"used_percent": 20.0, "limit_reached": False}})
        post_usage = json.dumps({"rolling_5h": {"used_percent": 25.0, "limit_reached": False}})
        change_u = worker.account_change(pre_usage, post_usage, False, is_compat=True)
        self.assertEqual(change_u["provider"], "opencode")
        self.assertEqual(change_u["pre"], 20.0)
        self.assertEqual(change_u["post"], 25.0)
        self.assertEqual(change_u["net"], 5.0)
        self.assertEqual(change_u["status"], "ok")

    def test_run_preflight_and_stage_usage_with_opencode_balance(self):
        oc_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-opencode-compat"))
        v2_cfg = {
            "protocol": 2, "configId": "test-oc-cfg",
            "routes": [oc_route],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "claude-haiku-5-5", "effort": "high", "routeId": "route-opencode-compat", "routeRevision": str(oc_route.get("version", "1")), "originVendor": "anthropic", "modelFamily": "claude"},
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": []},
            "finalReview": {}
        }
        w = worker.Worker()
        w.model_config = v2_cfg
        wd = self.state_dir / "workdir-oc"
        (wd / "sota").mkdir(parents=True)

        bal_resp = {
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": 10.0, "limit_reached": False},
                "weekly": {"used_percent": 25.0, "limit_reached": False},
                "monthly": {"used_percent": 15.0, "limit_reached": False}
            }
        }
        with patch.object(worker, "load_route_secret", return_value="sk-oc-fake"), \
             patch.object(worker, "fetch_opencode_balance", return_value=(bal_resp, None)), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_proc = unittest.mock.MagicMock()
            mock_proc.returncode = 0
            mock_proc.stdout = "讨论组额度检查\n结论：可以开始\n"
            mock_proc.stderr = ""
            mock_agent.return_value = mock_proc

            fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
            fake_script.parent.mkdir(parents=True, exist_ok=True)
            fake_script.write_text("#!/bin/bash\nexit 0\n")
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")

            # 验证生成了 opencode-balance.json 并作为环境变量传入
            bal_file = wd / "sota" / "opencode-balance.json"
            self.assertTrue(bal_file.exists())
            written_bal = json.loads(bal_file.read_text())
            self.assertEqual(written_bal["status"], "ok")
            self.assertEqual(written_bal["balance"]["data"]["rolling_5h"]["used_percent"], 10.0)

            call_args = mock_agent.call_args[0][0]
            self.assertTrue(any(a.startswith("OPENCODE_BALANCE_FILE=") for a in call_args))

        # 验证 record_stage_usage
        pre_bal = json.dumps({"provider": "opencode", "balance": bal_resp})
        post_resp = {
            "success": True,
            "data": {
                "rolling_5h": {"used_percent": 15.0, "limit_reached": False},
                "weekly": {"used_percent": 28.0, "limit_reached": False},
                "monthly": {"used_percent": 18.0, "limit_reached": False}
            }
        }
        post_bal = json.dumps({"provider": "opencode", "balance": post_resp})
        reports = []
        with patch.object(w, "report", side_effect=lambda kind, msg, **k: reports.append(msg)):
            w.record_stage_usage(wd, "draft", "tag_oc", "2026-11-08T00:00:00Z", pre_bal, post_bal, {}, 0)

        host_file = wd / "sota" / "usage" / "tag_oc" / "host.json"
        self.assertTrue(host_file.exists())
        host_data = json.loads(host_file.read_text())
        self.assertEqual(host_data["claude_usage"]["status"], "ok")
        self.assertEqual(host_data["claude_usage"]["provider"], "opencode")
        self.assertEqual(host_data["claude_usage"]["usage_pct_diff"], 3.0)
        self.assertTrue(any("同期 OpenCode 用量 25.0%→28.0%（变化 +3.0%）" in r for r in reports))

    def test_run_claude_injects_opencode_balance_file(self):
        oc_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-opencode-compat"))
        w = worker.Worker()
        w.generation = 1
        w.lease_token = "lease"
        w.proxy = unittest.mock.MagicMock()
        w.proxy.issue_token.return_value = "token"
        w.model_config = {
            "protocol": 2, "bindings": {
                "b-oc": {"runnerType": "claude", "modelId": "claude-haiku-5-5", "routeId": "route-opencode-compat", "routeRevision": str(oc_route.get("version", "1")), "originVendor": "anthropic", "modelFamily": "claude"}
            },
            "routes": [oc_route],
            "host": {"bindingRef": "b-oc"},
            "council": {"seats": []},
            "finalReview": {}
        }
        wd = self.state_dir / "workdir-oc-claude"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        oc_file = wd / "sota" / "opencode-balance.json"
        oc_file.write_text(json.dumps({"status": "ok"}))

        captured_settings = {}
        def fake_stage_settings(seats_file, extra_settings_env, api_key_helper=None):
            captured_settings.clear()
            captured_settings.update(extra_settings_env or {})
            return "settings"

        def fake_popen(cmd, *args, **kwargs):
            p = unittest.mock.MagicMock()
            p.communicate.return_value = (b"", b"")
            p.returncode = 0
            p.poll.return_value = 0
            return p

        # 1. 当 active_opencode_balance_file 为 None 时，即使磁盘残留固定文件，也绝不注入
        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass
        self.assertNotIn("OPENCODE_BALANCE_FILE", captured_settings)

        # 2. 当 active_opencode_balance_file 存在时，注入该临时快照，并在 run_claude 结束后清理
        round_oc = wd / "sota" / "opencode-balance-round1.json"
        round_oc.write_text(json.dumps({"status": "ok", "balance": {"is_available": True}}))
        w.active_opencode_balance_file = round_oc

        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass

        self.assertIn("OPENCODE_BALANCE_FILE", captured_settings)
        self.assertEqual(captured_settings["OPENCODE_BALANCE_FILE"], str(round_oc))
        self.assertFalse(round_oc.exists(), "run_claude 执行完毕后应回收本轮临时快照")
        self.assertIsNone(w.active_opencode_balance_file)

    def test_r1_unrelated_deepseek_seat_does_not_block_draft(self):
        """R1: 宿主使用原生 Claude，核验席走欠费 DeepSeek，draft 不应触发余额查询和阻断"""
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        cfg = {
            "protocol": 2,
            "routes": [ds_route],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "routeId": "native"},
                "b-verifier": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek"},
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": [{"seat": "verifier", "bindingRef": "b-verifier"}]},
            "finalReview": {}
        }
        w = worker.Worker()
        w.model_config = cfg
        # draft 阶段不调用核验席，get_active_deepseek_route 应为 None
        self.assertIsNone(w.get_active_deepseek_route(stage="draft"))
        # r1 阶段调用核验席，应返回 DeepSeek 路由
        self.assertIsNotNone(w.get_active_deepseek_route(stage="r1"))

        wd = self.state_dir / "workdir-r1"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        # 残留一个欠费快照
        old_ds_file = wd / "sota" / "deepseek-balance.json"
        old_ds_file.write_text(json.dumps({"status": "ok", "balance": {"is_available": False, "total_balance": 0}}))

        with patch.object(worker, "fetch_deepseek_balance") as mock_fetch, \
             patch.object(worker, "run_agent") as mock_agent:
            mock_proc = unittest.mock.MagicMock()
            mock_proc.returncode = 0
            mock_proc.stdout = "讨论组额度检查\n结论：可以开始\n"
            mock_proc.stderr = ""
            mock_agent.return_value = mock_proc

            fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
            fake_script.parent.mkdir(parents=True, exist_ok=True)
            fake_script.write_text("#!/bin/bash\nexit 0\n")
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")

            # 验证未调用 fetch_deepseek_balance
            mock_fetch.assert_not_called()
            # 验证未传入 DEEPSEEK_BALANCE_FILE，且残留文件被删除
            call_args = mock_agent.call_args[0][0]
            self.assertFalse(any(a.startswith("DEEPSEEK_BALANCE_FILE=") for a in call_args))
            self.assertFalse(old_ds_file.exists())

    def test_r2_balance_response_decode_and_json_errors_do_not_crash(self):
        """R2: 上游返回 HTML 200、乱码或截断数据时安全返回错误，不抛异常冒泡中断议题"""
        class ErrorHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass
            def do_GET(self):
                if self.path == "/user/balance":
                    # 返回非 JSON 页面
                    payload = b"<html>temporary upstream error</html>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_response(404)
                    self.end_headers()

        server = http.server.HTTPServer(("127.0.0.1", 0), ErrorHandler)
        port = server.server_port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            data, err = worker.fetch_deepseek_balance("sk-test", endpoint=f"http://127.0.0.1:{port}")
            self.assertIsNone(data)
            self.assertIsNotNone(err)
            self.assertIn("响应解析失败", err)
        finally:
            server.shutdown()
            server.server_close()

    def test_r3_stale_balance_invalidated_on_secret_or_query_failure(self):
        """R3: 凭据缺失或更新失败时使旧余额快照失效，不沿用旧快照定级"""
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        cfg = {
            "protocol": 2, "routes": [ds_route],
            "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}},
            "host": {"bindingRef": "b-host"},
            "council": {"seats": []},
            "finalReview": {}
        }
        w = worker.Worker()
        w.model_config = cfg
        wd = self.state_dir / "workdir-r3"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        bal_file = wd / "sota" / "deepseek-balance.json"
        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 0\n")

        # 1. 旧成功 -> 缺凭据：写入 failed 状态，绝不保留旧成功
        bal_file.write_text(json.dumps({"status": "ok", "balance": {"is_available": True, "total_balance": 100}}))
        with patch.object(worker, "load_route_secret", return_value=""), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_proc = unittest.mock.MagicMock()
            mock_proc.returncode = 0
            mock_proc.stdout = "ok"
            mock_proc.stderr = ""
            mock_agent.return_value = mock_proc
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")
            self.assertTrue(bal_file.exists())
            written = json.loads(bal_file.read_text())
            self.assertEqual(written["status"], "failed")
            self.assertIn("未找到凭据", written["error"])

        # 2. 写入失败时确保旧文件不残留，且绝不传入预检参数
        bal_file.write_text(json.dumps({"status": "ok", "balance": {"is_available": True, "total_balance": 100}}))
        with patch.object(worker, "load_route_secret", return_value="sk-test"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=({"is_available": True}, None)), \
             patch.object(worker, "safe_write", side_effect=OSError("disk full")), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_agent.return_value = mock_proc
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")
            self.assertFalse(bal_file.exists())
            call_cmd = mock_agent.call_args[0][0]
            self.assertFalse(any("DEEPSEEK_BALANCE_FILE" in arg for arg in call_cmd))

        # 3. 写入失败且删除失败（注入 I/O 故障）时，旧快照仍存在磁盘，但绝不传入预检参数
        bal_file.write_text(json.dumps({"status": "ok", "balance": {"is_available": True, "total_balance": 100}}))
        with patch.object(worker, "load_route_secret", return_value="sk-test"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=({"is_available": True}, None)), \
             patch.object(worker, "safe_write", side_effect=OSError("disk full")), \
             patch.object(worker, "safe_unlink", side_effect=OSError("unlink error")), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_agent.return_value = mock_proc
            with patch.object(worker, "HOME", self.state_dir):
                w.run_preflight(wd, "draft")
            call_cmd = mock_agent.call_args[0][0]
            self.assertFalse(any("DEEPSEEK_BALANCE_FILE" in arg for arg in call_cmd))

    def test_r3_regression_permission_error_on_fixed_file_uses_active_round_snapshot(self):
        """R3 复现 A: 旧 0 -> 新 ¥100，固定文件删除/覆盖注入 PermissionError 时宿主共用已验证快照"""
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        cfg = {
            "protocol": 2, "routes": [ds_route],
            "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}},
            "host": {"bindingRef": "b-host"},
            "council": {"seats": []},
            "finalReview": {}
        }
        w = worker.Worker()
        w.generation = 1
        w.lease_token = "lease"
        w.proxy = unittest.mock.MagicMock()
        w.proxy.issue_token.return_value = "token"
        w.model_config = cfg
        wd = self.state_dir / "workdir-r3-repro-a"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        fixed_bal_file = wd / "sota" / "deepseek-balance.json"
        # 预置旧的 ¥0 耗尽快照
        stale_zero_payload = json.dumps({"status": "ok", "balance": {"is_available": False, "total_balance": 0.0}})
        fixed_bal_file.write_text(stale_zero_payload)

        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 0\n")

        # 模拟 fixed 文件写与删均发生 PermissionError，但临时快照文件正常写入
        orig_safe_write = worker.safe_write
        orig_safe_unlink = worker.safe_unlink

        def hooked_safe_write(d, *rel, data=""):
            if rel == ("sota", "deepseek-balance.json"):
                raise PermissionError("fixed file locked")
            return orig_safe_write(d, *rel, data=data)

        def hooked_safe_unlink(d, *rel):
            if rel == ("sota", "deepseek-balance.json"):
                raise PermissionError("fixed file locked")
            return orig_safe_unlink(d, *rel)

        new_balance_data = {"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "100.00"}]}

        mock_proc = unittest.mock.MagicMock()
        mock_proc.returncode = 0
        mock_proc.stdout = "讨论组额度检查\n结论：可以开始\n"
        mock_proc.stderr = ""

        with patch.object(worker, "HOME", self.state_dir), \
             patch.object(worker, "run_agent", return_value=mock_proc) as mock_agent, \
             patch.object(worker, "load_route_secret", return_value="sk-test"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=(new_balance_data, None)), \
             patch.object(worker, "safe_write", side_effect=hooked_safe_write), \
             patch.object(worker, "safe_unlink", side_effect=hooked_safe_unlink):
            w.run_preflight(wd, "draft")

        # 1. 验证外层预检判定为 0 通过
        self.assertEqual(w.preflight["code"], 0)
        # 2. 验证预检命令中传入了临时快照参数，且未传入旧固定文件
        call_args = mock_agent.call_args[0][0]
        self.assertTrue(any(a.startswith("DEEPSEEK_BALANCE_FILE=") and "deepseek-balance-" in a for a in call_args))
        self.assertFalse(any("deepseek-balance.json" in a for a in call_args))
        # 3. 验证 active_balance_file 存在，是指向临时快照而非固定文件，且内容是新 ¥100
        self.assertIsNotNone(w.active_balance_file)
        self.assertNotEqual(Path(w.active_balance_file), fixed_bal_file)
        self.assertTrue(Path(w.active_balance_file).exists())
        self.assertIn("100.00", Path(w.active_balance_file).read_text())
        # 4. 固定文件仍是旧的 ¥0（因为写/删被拦截）
        self.assertEqual(fixed_bal_file.read_text(), stale_zero_payload)

        # 5. 运行 run_claude，验证宿主拿到的是 active_balance_file（新 ¥100），而非旧固定文件
        captured_settings = {}
        def fake_stage_settings(seats_file, extra_settings_env, api_key_helper=None):
            captured_settings.update(extra_settings_env or {})
            return "settings"

        def fake_popen(cmd, *args, **kwargs):
            p = unittest.mock.MagicMock()
            p.communicate.return_value = (b"", b"")
            p.returncode = 0
            p.poll.return_value = 0
            return p

        active_snapshot_path = str(w.active_balance_file)
        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass

        self.assertIn("DEEPSEEK_BALANCE_FILE", captured_settings)
        self.assertEqual(captured_settings["DEEPSEEK_BALANCE_FILE"], active_snapshot_path)
        # 6. 验证执行后临时快照已安全回收
        self.assertFalse(Path(active_snapshot_path).exists())
        self.assertIsNone(w.active_balance_file)

    def test_r3_regression_snapshot_write_failure_falls_back_without_injecting_stale_fixed_file(self):
        """R3 复现 B: 临时快照写失败 + 旧固定文件删失败时，降为未知且宿主绝不注入旧固定文件"""
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))
        cfg = {
            "protocol": 2, "routes": [ds_route],
            "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": str(ds_route.get("version", "1")), "originVendor": "deepseek", "modelFamily": "deepseek"}},
            "host": {"bindingRef": "b-host"},
            "council": {"seats": []},
            "finalReview": {}
        }
        w = worker.Worker()
        w.generation = 1
        w.lease_token = "lease"
        w.proxy = unittest.mock.MagicMock()
        w.proxy.issue_token.return_value = "token"
        w.model_config = cfg
        wd = self.state_dir / "workdir-r3-repro-b"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        fixed_bal_file = wd / "sota" / "deepseek-balance.json"
        # 预置旧的 ¥0 耗尽快照
        stale_zero_payload = json.dumps({"status": "ok", "balance": {"is_available": False, "total_balance": 0.0}})
        fixed_bal_file.write_text(stale_zero_payload)

        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 1\n")

        mock_proc = unittest.mock.MagicMock()
        mock_proc.returncode = 1
        mock_proc.stdout = "讨论组额度检查\n结论：有风险\n"
        mock_proc.stderr = ""

        with patch.object(worker, "HOME", self.state_dir), \
             patch.object(worker, "run_agent", return_value=mock_proc) as mock_agent, \
             patch.object(worker, "load_route_secret", return_value="sk-test"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=({"is_available": True}, None)), \
             patch.object(worker, "safe_write", side_effect=OSError("write failed")), \
             patch.object(worker, "safe_unlink", side_effect=OSError("unlink failed")):
            w.run_preflight(wd, "draft")

        # 1. 外层预检降为 1（额度未知），且在无人值守下放行
        self.assertEqual(w.preflight["code"], 1)
        # 2. 验证预检参数中不含任何 DEEPSEEK_BALANCE_FILE
        call_cmd = mock_agent.call_args[0][0]
        self.assertFalse(any("DEEPSEEK_BALANCE_FILE" in arg for arg in call_cmd))
        # 3. 验证 active_balance_file 为 None
        self.assertIsNone(w.active_balance_file)
        # 4. 磁盘上旧固定文件仍存在
        self.assertTrue(fixed_bal_file.exists())

        # 5. 运行 run_claude，验证 extra_settings_env 绝不注入 DEEPSEEK_BALANCE_FILE
        captured_settings = {}
        def fake_stage_settings(seats_file, extra_settings_env, api_key_helper=None):
            captured_settings.update(extra_settings_env or {})
            return "settings"

        def fake_popen(cmd, *args, **kwargs):
            p = unittest.mock.MagicMock()
            p.communicate.return_value = (b"", b"")
            p.returncode = 0
            p.poll.return_value = 0
            return p

        with patch("subprocess.Popen", side_effect=fake_popen), \
             patch.object(worker, "build_prompt", return_value="prompt"), \
             patch.object(worker, "stage_settings", side_effect=fake_stage_settings), \
             patch.object(worker, "prune_logs"):
            try:
                w.run_claude(wd, "draft", 1)
            except Exception:
                pass

        self.assertNotIn("DEEPSEEK_BALANCE_FILE", captured_settings)

    def test_r1_reverse_and_forward_mixed_mode_stage_flags_and_extra_models(self):
        """R1: 阶段调用的 Claude 席位范围及 extra_claude_models 过滤"""
        ds_route = copy.deepcopy(next(r for r in worker.load_registered_routes() if r.get("id") == "route-deepseek-compat"))

        # 1. 反向混排：宿主 DeepSeek 兼容路由，核验席 原生 Claude
        cfg_reverse = {
            "protocol": 2, "routes": [ds_route],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek"},
                "b-verifier": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "routeId": "native", "routeRevision": "1", "originVendor": "anthropic", "modelFamily": "claude"}
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": [{"bindingRef": "b-verifier", "provider": "claude"}]},
            "finalReview": {}
        }
        w = worker.Worker()
        w.model_config = cfg_reverse
        wd = self.state_dir / "workdir-r1-reverse"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        fake_script = self.state_dir / "scripts" / "quota-preflight.sh"
        fake_script.parent.mkdir(parents=True, exist_ok=True)
        fake_script.write_text("#!/bin/bash\nexit 0\n")

        with patch.object(worker, "load_route_secret", return_value="sk-test"), \
             patch.object(worker, "fetch_deepseek_balance", return_value=({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "50.00"}]}, None)), \
             patch.object(worker, "run_agent") as mock_agent:
            mock_proc = unittest.mock.MagicMock()
            mock_proc.returncode = 0
            mock_proc.stdout = "ok"
            mock_proc.stderr = ""
            mock_agent.return_value = mock_proc

            with patch.object(worker, "HOME", self.state_dir):
                # (a) draft 阶段：仅调用宿主（DeepSeek），应注入 QUOTA_STAGE_ONLY_COMPAT_CLAUDE=1，且 extra_claude_models 不含 deepseek-flash
                w.run_preflight(wd, "draft")
                call_cmd = mock_agent.call_args[0][0]
                self.assertIn("QUOTA_STAGE_ONLY_COMPAT_CLAUDE=1", call_cmd)
                self.assertNotIn("QUOTA_STAGE_ONLY_NATIVE_CLAUDE=1", call_cmd)
                self.assertFalse(any("deepseek-flash" in arg for arg in call_cmd))
                self.assertFalse(any("QUOTA_EXTRA_CLAUDE_MODELS" in arg for arg in call_cmd))

                # (b) council (r1) 阶段：宿主为兼容 + 核验席为原生，混排模式下不应注入任一单一标记
                w.run_preflight(wd, "r1")
                call_cmd = mock_agent.call_args[0][0]
                self.assertNotIn("QUOTA_STAGE_ONLY_COMPAT_CLAUDE=1", call_cmd)
                self.assertNotIn("QUOTA_STAGE_ONLY_NATIVE_CLAUDE=1", call_cmd)

        # 2. 正向混排：宿主 原生 Claude，核验席 DeepSeek 兼容路由
        cfg_forward = {
            "protocol": 2, "routes": [ds_route],
            "bindings": {
                "b-host": {"runnerType": "claude", "modelId": "claude-sonnet-5-5", "routeId": "native", "routeRevision": "1", "originVendor": "anthropic", "modelFamily": "claude"},
                "b-verifier": {"runnerType": "claude", "modelId": "deepseek-flash", "routeId": "route-deepseek-compat", "routeRevision": "1", "originVendor": "deepseek", "modelFamily": "deepseek"}
            },
            "host": {"bindingRef": "b-host"},
            "council": {"seats": [{"bindingRef": "b-verifier", "provider": "claude"}]},
            "finalReview": {}
        }
        w.model_config = cfg_forward
        wd_forward = self.state_dir / "workdir-r1-forward"
        (wd_forward / "sota").mkdir(parents=True, exist_ok=True)

        with patch.object(worker, "run_agent") as mock_agent:
            mock_agent.return_value = mock_proc
            with patch.object(worker, "HOME", self.state_dir):
                # draft 阶段：仅调用原生 Claude 宿主，应注入 QUOTA_STAGE_ONLY_NATIVE_CLAUDE=1
                w.run_preflight(wd_forward, "draft")
                call_cmd = mock_agent.call_args[0][0]
                self.assertIn("QUOTA_STAGE_ONLY_NATIVE_CLAUDE=1", call_cmd)
                self.assertNotIn("QUOTA_STAGE_ONLY_COMPAT_CLAUDE=1", call_cmd)

    def test_r4_account_change_and_stage_usage_diagnostics(self):
        """R4: 覆盖已知/未知并发、充值增加、单边快照及币种变化，不把这些情况标为已确认的议题净消耗"""
        pre_cny = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "100.00"}]})
        post_cny_recharge = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "110.00"}]})
        post_cny_consume = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "90.00"}]})
        post_usd = json.dumps({"is_available": True, "balance_infos": [{"currency": "USD", "total_balance": "90.00"}]})

        # 1. 充值增加 (100 -> 110)：status=recharged, net=None
        ch = worker.account_change(pre_cny, post_cny_recharge, False, is_compat=True)
        self.assertEqual(ch["status"], "recharged")
        self.assertIsNone(ch["net"])

        # 2. 存在并发 (concurrent=True)：status=concurrent, net=None
        ch = worker.account_change(pre_cny, post_cny_consume, True, is_compat=True)
        self.assertEqual(ch["status"], "concurrent")
        self.assertIsNone(ch["net"])

        # 3. 无法确认并发 (concurrent=None)：status=unverified, net=None
        ch = worker.account_change(pre_cny, post_cny_consume, None, is_compat=True)
        self.assertEqual(ch["status"], "unverified")
        self.assertIsNone(ch["net"])

        # 4. 币种不一致：status=currency_mismatch, net=None
        ch = worker.account_change(pre_cny, post_usd, False, is_compat=True)
        self.assertEqual(ch["status"], "currency_mismatch")
        self.assertIsNone(ch["net"])

        # 5. 单边快照：status=missing, net=None
        ch = worker.account_change(pre_cny, None, False, is_compat=True)
        self.assertEqual(ch["status"], "missing")
        self.assertIsNone(ch["net"])

        # 6. 无并发正常消耗：status=ok, net=10.0
        ch = worker.account_change(pre_cny, post_cny_consume, False, is_compat=True)
        self.assertEqual(ch["status"], "ok")
        self.assertEqual(ch["net"], 10.0)

        # 7. record_stage_usage 文案验证：充值与减少
        w = worker.Worker()
        wd = self.state_dir / "workdir-r4"
        (wd / "sota").mkdir(parents=True, exist_ok=True)
        reports = []
        with patch.object(w, "is_compatible_route", return_value=True), \
             patch.object(w, "report", side_effect=lambda kind, msg, **k: reports.append(msg)):
            # 充值
            w.record_stage_usage(wd, "draft", "tag_recharge", "2026-11-08T00:00:00Z", pre_cny, post_cny_recharge, {}, 0)
            self.assertTrue(any("同期 DeepSeek 余额 ¥100.00→¥110.00（增加 ¥10.00）" in r for r in reports))
            reports.clear()
            # 减少
            w.record_stage_usage(wd, "draft", "tag_consume", "2026-11-08T00:00:00Z", pre_cny, post_cny_consume, {}, 0)
            self.assertTrue(any("同期 DeepSeek 余额 ¥100.00→¥90.00（减少 ¥10.00）" in r for r in reports))
            reports.clear()
            # 跨币种变化（USD 10.00 -> CNY 9.00）：不计算差值，不出现增加或减少
            pre_usd_10 = json.dumps({"is_available": True, "balance_infos": [{"currency": "USD", "total_balance": "10.00"}]})
            post_cny_9 = json.dumps({"is_available": True, "balance_infos": [{"currency": "CNY", "total_balance": "9.00"}]})
            w.record_stage_usage(wd, "draft", "tag_diff_curr", "2026-11-08T00:00:00Z", pre_usd_10, post_cny_9, {}, 0)
            self.assertTrue(any("同期 DeepSeek 余额 $10.00→¥9.00（币种变化，不计算差值）" in r for r in reports))
            self.assertFalse(any("减少" in r for r in reports))
            self.assertFalse(any("增加" in r for r in reports))


class HostModelCompatMappingTests(unittest.TestCase):
    def test_explicit_route_mapping_expected_set_and_no_fuzzy_matching(self):
        routes = {r["id"]: r for r in worker.load_registered_routes() if isinstance(r, dict)}
        deepseek = routes["route-deepseek-compat"]
        cfg = {"protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "claude-opus-5-5",
                                                       "effort": "high", "routeId": "route-deepseek-compat",
                                                       "routeRevision": str(deepseek.get("version", "1"))}},
               "host": {"bindingRef": "b-host"}, "routes": [deepseek]}
        w = worker.Worker()
        w.model_config = cfg
        with patch.object(worker, "load_registered_routes", return_value=list(routes.values())):
            spec = w.resolve_stage_host()
        self.assertEqual(spec["requested_model"], "claude-opus-5-5")
        self.assertEqual(spec["requested_model_source"], "topic_frozen")
        self.assertEqual(spec["cli_model"], "claude-opus-5-5[1m]")
        self.assertEqual(spec["expected_models"], ("claude-opus-5-5", "claude-opus-5-5[1m]", "deepseek-v4-pro"))
        for reported in ("claude-opus-5-5", "claude-opus-5-5[1m]", "deepseek-v4-pro", "deepseek-v4-pro[1m]"):
            self.assertEqual(worker.verify_host_model(spec["expected_models"], reported), "matched")
        for reported in ("deepseek-v4", "deepseek-v4-pro-lite", "claude-opus-5-5-20260101", "deepseek-flash"):
            self.assertEqual(worker.verify_host_model(spec["expected_models"], reported), "mismatch")
        self.assertEqual(worker.verify_host_model(spec["expected_models"], "   "), "unverified")

        opencode = routes["route-opencode-compat"]
        opencode_cfg = {"protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "deepseek-v4.1-flash",
                                                                "effort": "high", "routeId": "route-opencode-compat",
                                                                "routeRevision": str(opencode.get("version", "1"))}},
                        "host": {"bindingRef": "b-host"}, "routes": [opencode]}
        w.model_config = opencode_cfg
        with patch.object(worker, "load_registered_routes", return_value=list(routes.values())):
            spec = w.resolve_stage_host()
        self.assertEqual(spec["cli_model"], "deepseek-v4.1-flash")
        self.assertEqual(spec["expected_models"], ("deepseek-v4.1-flash",), "OpenCode 路由不套用 DeepSeek [1m] 预算或额外通配映射")
        self.assertEqual(worker.verify_host_model(spec["expected_models"], "deepseek-v4.1-flash"), "matched")
        self.assertEqual(worker.verify_host_model(spec["expected_models"], "deepseek-v4.1-flash[1m]"), "matched")
        self.assertEqual(worker.verify_host_model(spec["expected_models"], "deepseek-v4.1"), "mismatch")

    def test_invalid_frozen_route_still_rejected_before_launch(self):
        w = worker.Worker.__new__(worker.Worker)
        w.model_config = {"protocol": 2, "bindings": {"b-host": {"runnerType": "claude", "modelId": "m",
                                                                  "routeId": "route-missing"}},
                          "host": {"bindingRef": "b-host"}, "routes": [], "council": {"seats": []}}
        with self.assertRaisesRegex(RuntimeError, "拒绝派发"):
            w.run_claude(Path("."), "draft", 1)


if __name__ == "__main__":
    unittest.main()

"""模型设置协议、目录优先与短请求兜底；执行端全部替身，不消耗模型用量。"""
import contextlib
import http.server
import importlib.util
import io
import json
import os
import subprocess
import threading
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('model_capabilities', HERE / 'model_capabilities.py')
cap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cap)
spec = importlib.util.spec_from_file_location('model_worker', HERE / 'worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def config():
    seats = json.loads((HERE / 'council-seats.default.json').read_text())['seats']
    return {'protocol': 1, 'id': 'test-version', 'rows': [
        {k: r[k] for k in ('id', 'provider', 'model', 'effort')} for r in seats] + [
        {'id': 'final-review', 'provider': 'codex', 'model': 'gpt-6.1-sol', 'effort': 'high'}]}


def catalog(cfg):
    providers = {p: {'status': 'ok', 'catalogScope': 'account', 'models': []} for p in ('claude', 'codex', 'agy')}
    for row in cfg['rows']:
        providers[row['provider']]['models'].append({'id': row['model'], 'efforts': [row['effort']]})
    return {'providers': providers}


class CapabilityTests(unittest.TestCase):
    def test_complete_account_catalog_uses_no_inference(self):
        cfg = config()
        with patch.object(cap, 'probe') as probe:
            result = cap.validate(cfg, catalog(cfg), '/')
        probe.assert_not_called()
        self.assertEqual(len(result), 5)
        self.assertTrue(all(r['method'] == 'list' and r['status'] == 'passed' for r in result))

    def test_catalog_rejection_is_not_bypassed_and_missing_effort_probes(self):
        cfg = config(); info = catalog(cfg)
        info['providers']['agy']['models'] = []
        info['providers']['codex']['models'] = [{'id': 'gpt-6.1-sol', 'efforts': ['low']}, {'id': 'gpt-6-sol', 'efforts': []}]
        with patch.object(cap, 'probe', return_value={'status': 'passed', 'method': 'probe', 'reason': 'ok'}) as probe:
            result = {r['id']: r for r in cap.validate(cfg, info, '/')}
        self.assertEqual(result['advisor']['reason'], 'not-listed')
        self.assertEqual(result['skeptic']['reason'], 'unsupported-effort')
        self.assertEqual(result['secondary-chair']['method'], 'probe')
        self.assertEqual(probe.call_count, 1)

    def test_client_catalog_cannot_prove_entitlement_and_duplicates_share_probe(self):
        cfg = config(); info = catalog(cfg)
        for p in info['providers'].values():
            p['catalogScope'] = 'client'
        with patch.object(cap, 'probe', return_value={'status': 'passed', 'method': 'probe', 'reason': 'ok'}) as probe:
            cap.validate(cfg, info, '/')
        self.assertEqual(probe.call_count, 4)

    def test_invalid_late_row_rejected_before_any_short_request(self):
        cfg = config(); cfg['rows'][-1]['model'] = 'gpt;echo'
        with patch.object(cap, 'probe') as probe, self.assertRaises(ValueError):
            cap.validate(cfg, {}, '/')
        probe.assert_not_called()

    def test_missing_login_never_passes_client_catalog(self):
        cfg = config(); info = catalog(cfg); info['providers']['codex']['status'] = 'unauthenticated'
        with patch.object(cap, 'probe') as probe:
            values = cap.validate(cfg, info, '/')
        probe.assert_not_called()
        self.assertTrue(all(r['status'] == 'failed' for r in values if r['id'] in ('skeptic', 'secondary-chair', 'final-review')))

    def test_agy_catalog_has_explicit_ids_and_does_not_guess_stale_cloud_mode(self):
        with patch.object(cap, 'command', return_value=(0, 'gemini-3.8-flash-high\tGemini Flash\ninvalid;id\tbad\n')), patch.dict(os.environ, {}, clear=True):
            p = cap.agy_info('/')
        self.assertEqual(p['models'], [{'id': 'gemini-3.8-flash-high', 'name': 'Gemini Flash', 'efforts': ['high']}])
        self.assertEqual(p['auth'], '')
        self.assertEqual(p['account'], '')
        self.assertEqual(p['catalogScope'], 'client')
        with patch.object(cap, 'command', return_value=(0, 'gemini-4-argon\tArgon\n')), patch.dict(os.environ, {'AGY_ADC_AUTH': 'true', 'GOOGLE_CLOUD_QUOTA_PROJECT': 'project-a'}, clear=True):
            p = cap.agy_info('/')
        self.assertEqual(p['auth'], 'Google Cloud ADC'); self.assertEqual(p['project'], 'project-a')
        self.assertEqual(p['models'][0]['efforts'], [])
        self.assertEqual(p['catalogScope'], 'client')

    def test_agy_listed_model_requires_successful_probe_for_entitlement(self):
        cfg = config()
        with patch.object(cap, 'command', return_value=(0, 'gemini-3.8-flash-high\tGemini Flash\n')):
            listed = cap.agy_info('/')
        for status in ('passed', 'failed'):
            with self.subTest(status=status):
                info = catalog(cfg); info['providers']['agy'] = listed
                with patch.object(cap, 'probe', return_value={'status': status, 'method': 'probe', 'reason': 'ok' if status == 'passed' else 'unavailable'}) as probe:
                    result = next(r for r in cap.validate(cfg, info, '/') if r['id'] == 'advisor')
                probe.assert_called_once_with('agy', cfg['rows'][2]['model'], 'high', '/')
                self.assertEqual(result['status'], status)
                self.assertEqual(result['method'], 'probe')

    def test_unknown_provider_response_is_unknown_not_available(self):
        with patch.object(cap, 'claude_info', side_effect=ValueError()), \
             patch.object(cap, 'codex_info', side_effect=OSError()), \
             patch.object(cap, 'agy_info', side_effect=cap.QueryFailed('timeout')), \
             patch.object(cap, 'opencode_info', side_effect=OSError()):
            info = cap.inventory('/')
        self.assertTrue(all(p['status'] == 'unknown' for p in info['providers'].values()))

    def test_short_probe_requires_actual_model_message_and_read_only_codex(self):
        with patch.object(cap, 'command', return_value=(0, json.dumps({'type': 'item.completed', 'item': {'type': 'command_execution', 'aggregated_output': 'MODEL_OK'}}))) as command:
            result = cap.probe('codex', 'gpt-6-sol', 'medium', '/')
        self.assertEqual(result['status'], 'failed')
        args = command.call_args.args[0]
        self.assertEqual(args[args.index('--sandbox')+1], 'read-only')
        self.assertIn('model_reasoning_effort="medium"', args)
        with patch.object(cap, 'command', return_value=(0, json.dumps({'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'MODEL_OK'}}))):
            self.assertEqual(cap.probe('codex', 'gpt-6-sol', 'medium', '/')['status'], 'passed')

    def test_codex_directory_paginates_and_uses_metadata_only(self):
        class FakeChannel:
            def __init__(self, *args): self.sent = []
            def send(self, value): self.sent.append(value)
            def read(self, accept):
                r = self.sent[-1]; method = r['method']
                if method == 'initialize': result = {}
                elif method == 'account/read': result = {'account': {'type': 'chatgpt', 'email': 'account@example.com', 'planType': 'plus'}}
                else:
                    page = r['params'].get('cursor')
                    result = {'data': [{'id': 'gpt-6-sol' if page else 'gpt-6.1-sol', 'supportedReasoningEfforts': [{'reasoningEffort': 'high'}]}], 'nextCursor': None if page else 'page2'}
                response = {'id': r['id'], 'result': result}; assert accept(response); return response
            def close(self): pass
        with patch.object(cap, 'Channel', FakeChannel):
            p = cap.codex_info('/')
        self.assertEqual(len(p['models']), 2); self.assertEqual(p['plan'], 'plus')


class SnapshotTests(unittest.TestCase):
    def test_compatible_r1_prompt_distinguishes_archive_from_copy(self):
        cfg = {'protocol': 2, 'rows': [{'id': 'advisor', 'provider': 'claude', 'routeId': 'compat'}]}
        prompt = worker.build_prompt(worker.HOME / 'debates/example', 'r1', {'modelConfig': cfg})
        self.assertIn('runs/<阶段>-<序号>', prompt)
        self.assertIn('不得填写 council-r1 或 review-rN', prompt)
        self.assertRegex(prompt, r'本阶段特有字段：.*"archive_dir".*最新一次正式运行.*runs/r1-<序号>.*不得填写 council-r1')
        self.assertIn('复制到 debates/example/council-r1/', prompt)
        self.assertNotIn('归档到 debates/example/council-r1/', prompt)

    def test_r1_model_archive_requires_latest_run(self):
        w = worker.Worker.__new__(worker.Worker)
        w.model_config = config()
        expected = worker.configured_seats(w.model_config, json.loads(worker.MODEL_DEFAULTS.read_text()))
        plan = expected['seats'] + [dict(expected['seats'][0], seat='chair-synthesis')]
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp).resolve()
            for name in ('runs/r1-1', 'runs/r1-2'):
                archive = wd / name
                (archive / 'config').mkdir(parents=True)
                (archive / 'plan').mkdir()
                (archive / 'config/council-seats.json').write_text(json.dumps(expected))
                (archive / 'plan/seats.json').write_text(json.dumps(plan))
            for name, reason in [('council-r1', '不是本阶段的正式运行归档'),
                                 ('runs/r1-1', '最新一次正式运行是 runs/r1-2')]:
                with self.subTest(name=name):
                    with self.assertRaisesRegex(RuntimeError, reason) as exc:
                        w.verify_model_archive(wd, 'r1', {'archive_dir': name})
                    self.assertIn(name, str(exc.exception))
            for result in ({}, {'archive_dir': 'runs/r1-2'}):
                w.verify_model_archive(wd, 'r1', result)
            (wd / 'runs/r1-2/plan/seats.json').write_text('[]')
            for result in ({}, {'archive_dir': 'runs/r1-2'}):
                with self.assertRaisesRegex(RuntimeError, '冻结快照不一致'):
                    w.verify_model_archive(wd, 'r1', result)

    def test_archive_config_and_plan_must_match_frozen_snapshot(self):
        cfg = config(); expected = worker.configured_seats(cfg, json.loads(worker.MODEL_DEFAULTS.read_text()))
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp).resolve(); archive = wd/'runs/r2-1'
            for folder in ('config', 'plan'): (archive/folder).mkdir(parents=True)
            (archive/'config/council-seats.json').write_text(json.dumps(expected))
            plan = expected['seats'] + [dict(expected['seats'][0], seat='chair-synthesis')]
            path = archive/'plan/seats.json'; path.write_text(json.dumps(plan))
            w = worker.Worker(); w.model_config = cfg
            w.verify_model_archive(wd, 'r2', {'archive_dir': 'runs/r2-1'})
            plan[1] = dict(plan[1], effort='low'); path.write_text(json.dumps(plan))
            with self.assertRaisesRegex(RuntimeError, '冻结快照不一致'):
                w.verify_model_archive(wd, 'r2', {'archive_dir': 'runs/r2-1'})

    def test_old_topic_without_config_evidence_cannot_use_current_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp).resolve(); (wd/'runs').mkdir()
            w = worker.Worker()
            with patch.object(worker, 'api') as api, self.assertRaisesRegex(RuntimeError, '没有一致'):
                w.bind_model_config({'id': 1, 'modelConfig': None}, wd)
            api.assert_not_called()

    def test_immutable_content_snapshot_and_frozen_usage_labels(self):
        cfg = config(); defaults = json.loads(worker.MODEL_DEFAULTS.read_text())
        cfg['rows'][1]['model'] = cfg['rows'][4]['model']
        seats = worker.configured_seats(cfg, defaults)
        self.assertEqual(defaults['seats'][1]['model'], 'gpt-6.1-sol')
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, 'MODEL_CONFIG_DIR', Path(tmp).resolve()/'models'), patch.object(worker, 'AGENT_USER', ''):
            p = worker.write_model_snapshot(seats)
            self.assertEqual(p.stat().st_mode & 0o777, 0o440)
            self.assertEqual(worker.write_model_snapshot(seats), p)
            p.chmod(0o640); p.write_text('{}')
            with self.assertRaisesRegex(RuntimeError, '快照已被修改'):
                worker.write_model_snapshot(seats)
        labels = worker.load_seat_models(cfg['rows'])
        self.assertEqual(labels[('codex', 'gpt-6-sol')], ['skeptic', 'secondary-chair'])
        self.assertNotIn(('codex', 'gpt-6.1-sol'), labels, '终审不混入研讨用量')
        self.assertEqual(worker.seat_label('codex', 'gpt-6.1-sol', worker.load_seat_models(config()['rows'])), '质疑席')

    def test_frozen_primary_survives_default_upgrade_but_provider_change_is_rejected(self):
        defaults = json.loads(worker.MODEL_DEFAULTS.read_text())
        cfg = config(); cfg['rows'][0].update(model='claude-sonnet-5', effort='medium')
        expected = worker.configured_seats(cfg, defaults)
        with tempfile.TemporaryDirectory() as tmp:
            wd = Path(tmp).resolve(); source = wd/'defaults.json'
            defaults['seats'][0].update(model='claude-sonnet-future', effort='high')
            source.write_text(json.dumps(defaults))
            archive = wd/'runs/r2-1'
            for folder in ('config', 'plan'): (archive/folder).mkdir(parents=True)
            (archive/'config/council-seats.json').write_text(json.dumps(expected))
            (archive/'plan/seats.json').write_text(json.dumps(expected['seats']+[dict(expected['seats'][0], seat='chair-synthesis')]))
            with patch.object(worker, 'MODEL_DEFAULTS', source), patch.object(worker, 'MODEL_CONFIG_DIR', wd/'models'), patch.object(worker, 'AGENT_USER', ''):
                w = worker.Worker(); w.bind_model_config({'modelConfig': cfg}, wd)
                self.assertEqual(json.loads(w.seats_file.read_text())['seats'][0]['model'], 'claude-sonnet-5')
                w.verify_model_archive(wd, 'r2', {'archive_dir': 'runs/r2-1'})
        cfg = config(); cfg['rows'][1]['provider'] = 'agy'
        with self.assertRaisesRegex(RuntimeError, '提供方'): worker.configured_seats(cfg, defaults)

    def test_metadata_job_late_network_failure_does_not_mutate_config(self):
        w = worker.Worker()
        job = {'id': 'candidate', 'token': 'lease', 'config': config()}
        with patch.object(worker, 'api', side_effect=[{'job': job}, {'ok': True}]) as api, patch.object(worker, 'run_agent', side_effect=ValueError()):
            w.process_model_job()
        self.assertIsNone(w.model_config)
        self.assertEqual(api.call_args.args[2]['results'], [])
        self.assertTrue(api.call_args.args[2]['failed'])
        self.assertEqual(w.state, 'idle')

    def test_metadata_result_conflict_or_network_failure_always_resets_state(self):
        for status in (409, 500):
            with self.subTest(status=status):
                w = worker.Worker()
                with patch.object(worker, 'api', side_effect=[{'job': {'id': 'old', 'token': 'lease'}}, worker.ApiError('failed', status)]), patch.object(worker, 'run_agent', return_value=subprocess.CompletedProcess([], 0, '{"inventory": {}, "results": []}', '')):
                    if status == 409:
                        w.process_model_job()
                    else:
                        with self.assertRaises(worker.ApiError): w.process_model_job()
                self.assertEqual(w.state, 'idle')
                self.assertEqual(w.message, '空闲，等待议题')

    def test_v2_protocol_validates_all_seven_roles(self):
        v2_cfg = {
            'protocol': 2,
            'configId': 'cfg-v2-test',
            'bindings': {
                'b-host': {'runnerType': 'claude', 'modelId': 'claude-sonnet-5-5', 'effort': 'high', 'upstreamProviderId': None},
                'b-primary': {'runnerType': 'claude', 'modelId': 'claude-sonnet-5-5', 'effort': 'high', 'upstreamProviderId': None},
                'b-skeptic': {'runnerType': 'codex', 'modelId': 'gpt-6.1-sol', 'effort': 'high', 'upstreamProviderId': None},
                'b-advisor': {'runnerType': 'opencode', 'modelId': 'opencode-go/glm-5.3', 'effort': 'high', 'upstreamProviderId': None},
                'b-verifier': {'runnerType': 'claude', 'modelId': 'claude-opus-5-5', 'effort': 'high', 'upstreamProviderId': None},
                'b-secondary': {'runnerType': 'opencode', 'modelId': 'opencode-go/deepseek-v4.1-flash', 'effort': 'high', 'upstreamProviderId': 'opencode-go'},
                'b-review': {'runnerType': 'codex', 'modelId': 'gpt-6.1-sol', 'effort': 'high', 'upstreamProviderId': None},
            },
            'host': {'bindingRef': 'b-host'},
            'council': {
                'seats': [
                    {'id': 'primary-chair', 'bindingRef': 'b-primary'},
                    {'id': 'skeptic', 'bindingRef': 'b-skeptic'},
                    {'id': 'advisor', 'bindingRef': 'b-advisor'},
                    {'id': 'verifier', 'bindingRef': 'b-verifier'},
                    {'id': 'secondary-chair', 'bindingRef': 'b-secondary'},
                ]
            },
            'finalReview': {'bindingRef': 'b-review'},
        }

        info = {
            'providers': {
                'claude': {'status': 'ok', 'catalogScope': 'account', 'models': [
                    {'id': 'claude-sonnet-5-5', 'efforts': ['high']},
                    {'id': 'claude-opus-5-5', 'efforts': ['high']},
                ]},
                'codex': {'status': 'ok', 'catalogScope': 'account', 'models': [
                    {'id': 'gpt-6.1-sol', 'efforts': ['high']},
                    {'id': 'gpt-6-sol', 'efforts': ['medium']},
                ]},
                'agy': {'status': 'ok', 'catalogScope': 'account', 'models': []},
                'opencode': {'status': 'ok', 'catalogScope': 'client', 'models': [
                    {'id': 'opencode-go/glm-5.3', 'efforts': ['high']},
                    {'id': 'opencode-go/deepseek-v4.1-flash', 'efforts': ['high']},
                ]},
            }
        }

        with patch.object(cap, 'probe', return_value={'status': 'passed', 'method': 'probe', 'reason': 'ok'}) as probe:
            results = cap.validate(v2_cfg, info, '/')

        self.assertEqual(len(results), 7)
        self.assertEqual({r['id'] for r in results}, set(cap.ROLES_V2))
        res_by_id = {r['id']: r for r in results}
        # claude 和 codex 从 account catalog 命中
        self.assertEqual(res_by_id['host']['status'], 'passed')
        self.assertEqual(res_by_id['host']['method'], 'list')
        self.assertEqual(res_by_id['skeptic']['status'], 'passed')
        # opencode 是 client 目录，需走 probe 探测
        self.assertEqual(res_by_id['advisor']['status'], 'passed')
        self.assertEqual(res_by_id['advisor']['method'], 'probe')
        self.assertEqual(res_by_id['secondary-chair']['method'], 'probe')
        self.assertEqual(probe.call_count, 2)
        probe.assert_any_call('opencode', 'opencode-go/glm-5.3', 'high', '/', upstream_provider=None)
        probe.assert_any_call('opencode', 'opencode-go/deepseek-v4.1-flash', 'high', '/', upstream_provider='opencode-go')
        frozen = worker.configured_seats(v2_cfg, json.loads(worker.MODEL_DEFAULTS.read_text()))
        expected = {'advisor': 'opencode-go/glm-5.3', 'secondary-chair': 'opencode-go/deepseek-v4.1-flash'}
        self.assertEqual({s['id']: s['model'] for s in frozen['seats'] if s['id'] in expected}, expected)
        self.assertTrue(all('upstream' not in s for s in frozen['seats'] if s['id'] in expected))

    def test_opencode_go_probe_preserves_namespace_for_both_cli_versions(self):
        result_event = '{"type":"text","part":{"type":"text","text":"MODEL_OK"}}\n'
        for version, model, upstream, args in (
            ('2.0.31', 'opencode-go/glm-5.3', None, ['--model', 'opencode-go/glm-5.3#high']),
            ('1.2.0', 'opencode-go/deepseek-v4.1-flash', 'opencode-go',
             ['--variant', 'high', '--model', 'opencode-go/deepseek-v4.1-flash']),
        ):
            with self.subTest(version=version, model=model), patch.object(
                cap, 'command', side_effect=[(0, f'opencode v{version}'), (0, result_event)],
            ) as cmd:
                self.assertEqual(cap.probe('opencode', model, 'high', '/', upstream_provider=upstream)['status'], 'passed')
                actual = cmd.call_args_list[1].args[0]
                if version.startswith('2.'):
                    self.assertIn('--standalone', actual)
                    self.assertEqual(actual[5:-1], args)
                else:
                    self.assertNotIn('--standalone', actual)
                    self.assertEqual(actual[4:-1], args)

    def test_opencode_probe_and_info(self):
        # 1. opencode_info 解析真实 CLI 逐行纯文本与版本核验 (Comment 12)
        auth_json = json.dumps([
            {'id': 'opencode-go', 'name': 'OpenCode Go',
             'connections': [{'type': 'credential', 'id': 'cred_1', 'label': 'OpenCode Go', 'method': 'key'}]},
            {'id': 'github-copilot', 'name': 'GitHub Copilot', 'connections': [{'type': 'env', 'name': 'GITHUB_TOKEN'}]},
            {'id': 'google', 'name': 'Google', 'connections': []},
        ])
        with patch.object(cap, 'command', side_effect=[(0, 'opencode v2.0.31\n'), (0, 'google/gemini-2.5-pro\ngithub-copilot/gpt-6.1-sol\n'), (0, auth_json)]):
            p = cap.opencode_info('/')
            self.assertEqual(p['status'], 'ok')
            self.assertEqual(len(p['models']), 2)
            self.assertEqual(p['models'][0]['id'], 'google/gemini-2.5-pro')
            self.assertEqual(p['models'][1]['id'], 'github-copilot/gpt-6.1-sol')
            self.assertEqual(p['account'], 'OpenCode Go、GitHub Copilot')
            self.assertEqual(p['auth'], 'API Key（已保存）、环境变量 GITHUB_TOKEN')
            self.assertEqual(p['plan'], 'OpenCode Go 订阅（等级未提供）')

        # 不支持的版本返回错误
        with patch.object(cap, 'command', return_value=(0, 'opencode v0.9.0\n')):
            p = cap.opencode_info('/')
            self.assertIn('不支持', p.get('error', ''))

        # 2. opencode probe 参数构造：v2 使用 model#variant，v1 使用 --variant variant (Comment 1, Comment 12)
        real_jsonl = '{"type":"text","part":{"type":"text","text":"MODEL_OK"}}\n'
        # v2 分支测试
        with patch.object(cap, 'command', side_effect=[(0, 'opencode v2.0.31\n'), (0, real_jsonl)]) as cmd_v2:
            res = cap.probe('opencode', 'claude-3-5-sonnet', 'high', '/', upstream_provider='anthropic')
            self.assertEqual(res['status'], 'passed', '真实 text/part.text 事件流解析成功')
            args = cmd_v2.call_args_list[1].args[0]
            self.assertIn('--standalone', args)
            self.assertIn('anthropic/claude-3-5-sonnet#high', args)

        # v1 分支测试
        with patch.object(cap, 'command', side_effect=[(0, 'opencode v1.2.0\n'), (0, real_jsonl)]) as cmd_v1:
            res = cap.probe('opencode', 'claude-3-5-sonnet', 'high', '/', upstream_provider='anthropic')
            self.assertEqual(res['status'], 'passed', 'v1 真实事件流解析成功')
            args = cmd_v1.call_args_list[1].args[0]
            self.assertNotIn('--standalone', args)
            self.assertIn('--variant', args)
            self.assertIn('high', args)
            self.assertIn('anthropic/claude-3-5-sonnet', args)
            self.assertNotIn('anthropic/claude-3-5-sonnet#high', args, 'v1 分支严禁拼接 #variant 语法')

    def test_opencode_defaults_reads_model_state_without_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = root / 'opencode'
            state.mkdir()
            (state / 'model.json').write_text(json.dumps({
                'recent': [{'providerID': 'opencode-go', 'modelID': 'deepseek-v4.1-flash'}],
                'variant': {'opencode-go/deepseek-v4.1-flash': 'max', 'zhipuai-coding-plan/glm-5.4': 'high'},
            }), encoding='utf-8')
            empty_config = (0, '[]')

            # 无显式配置：回退状态文件最近选择
            with patch.object(cap, 'command', return_value=empty_config):
                self.assertEqual(cap.opencode_defaults('/', major=2, state_home=root),
                                 ('opencode-go/deepseek-v4.1-flash', 'max'))

            # 显式配置优先于最近选择；CLI 自身处理 JSONC/父目录/.opencode 与管理配置
            explicit = json.dumps([
                {'type': 'document', 'info': {'model': {'providerID': 'global', 'model': 'a'}}},
                {'type': 'document', 'info': {'model': {'providerID': 'zhipuai-coding-plan', 'model': 'glm-5.4'}}},
            ])
            with patch.object(cap, 'command', return_value=(0, explicit)) as cmd:
                self.assertEqual(cap.opencode_defaults('/', major=2, state_home=root),
                                 ('zhipuai-coding-plan/glm-5.4', 'high'))
                self.assertIn('--standalone', cmd.call_args.args[0])
                self.assertIn('debug', cmd.call_args.args[0])

            # 非零退出/坏 JSON/字符串形式配置
            for bad in ((1, ''), (0, 'not-json'), (0, json.dumps([{'info': {'model': 'opencode-go/deepseek-v4.1-flash'}}]))):
                with patch.object(cap, 'command', return_value=bad):
                    self.assertEqual(cap.opencode_defaults('/', major=2, state_home=root),
                                     ('opencode-go/deepseek-v4.1-flash', 'max'))

            # v1 不读取显式配置，仍用状态文件
            with patch.object(cap, 'command') as cmd:
                self.assertEqual(cap.opencode_defaults('/', major=1, state_home=root),
                                 ('opencode-go/deepseek-v4.1-flash', 'max'))
                cmd.assert_not_called()

            # 状态文件缺失或非法时不返回默认模型
            (state / 'model.json').write_text('not-json', encoding='utf-8')
            with patch.object(cap, 'command', return_value=empty_config):
                self.assertEqual(cap.opencode_defaults('/', major=2, state_home=root), ('', None))

        # opencode_info 把默认模型/档位带入盘点白名单
        auth_json = json.dumps([{'id': 'opencode-go', 'name': 'OpenCode Go',
                                 'connections': [{'type': 'credential', 'label': 'GoUser', 'method': 'key'}]}])
        with patch.object(cap, 'opencode_defaults', return_value=('opencode-go/deepseek-v4.1-flash', 'max')), \
             patch.object(cap, 'command', side_effect=[
                 (0, 'opencode v2.3.0\n'), (0, 'opencode-go/beam-contributor\n'), (0, auth_json)]):
            info = cap.opencode_info('/')
        self.assertEqual(info['defaultModel'], 'opencode-go/deepseek-v4.1-flash')
        self.assertEqual(info['defaultEffort'], 'max')

    def test_opencode_account_reads_auth_list_without_secrets(self):
        # 有连接：账号取连接标签，认证取凭据方式，OpenCode Go 推断订阅
        auth_json = json.dumps([
            {'id': 'opencode', 'name': 'OpenCode Console',
             'connections': [{'type': 'credential', 'id': 'c1', 'label': 'OpenCode Console', 'method': 'oauth'}]},
            {'id': 'opencode-go', 'name': 'OpenCode Go',
             'connections': [{'type': 'credential', 'id': 'c2', 'label': 'OpenCode Go', 'method': 'key'}]},
            {'id': 'google', 'name': 'Google', 'connections': [{'type': 'env', 'name': 'GEMINI_API_KEY'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, auth_json)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'OpenCode Console、OpenCode Go、Google')
        self.assertEqual(auth, 'OAuth（已保存）、API Key（已保存）、环境变量 GEMINI_API_KEY')
        self.assertEqual(plan, 'OpenCode Go 订阅（等级未提供）、OpenCode Console 按量计费')

        # 无连接：明确显示未登录/未配置，不猜测套餐
        with patch.object(cap, 'command', return_value=(0, '[]')):
            account, auth, plan = cap.opencode_account('/')
        self.assertIn('未登录或未配置', account)
        self.assertEqual(auth, '')
        self.assertEqual(plan, '')

        # 命令失败或返回非 JSON：字段留空，由页面显示未获取
        for result in ((1, ''), (0, 'not-json')):
            with patch.object(cap, 'command', return_value=result):
                self.assertEqual(cap.opencode_account('/'), ('', '', ''))

        # 字典映射格式（Record<string, AuthInfo> 如 auth.json 原生结构）与包装对象自适应解析
        record_json = json.dumps({
            'opencode-go': {'type': 'oauth', 'email': 'user@opencode.ai'},
            'github': {'type': 'env', 'name': 'GITHUB_TOKEN'},
        })
        with patch.object(cap, 'command', return_value=(0, record_json)):
            account, auth, plan = cap.opencode_account('/')
            self.assertIn('user@opencode.ai', account)
            self.assertIn('OAuth（已保存）', auth)
            self.assertIn('OpenCode Go 订阅', plan)

        # 包装对象格式（例如 {"data": [{"id": "opencode-go", "type": "credential", "method": "oauth", "label": "GoSub"}]}）
        wrapped_json = json.dumps({
            'data': [{'id': 'opencode-go', 'type': 'credential', 'method': 'oauth', 'label': 'GoSub'}]
        })
        with patch.object(cap, 'command', return_value=(0, wrapped_json)):
            account, auth, plan = cap.opencode_account('/')
            self.assertEqual(account, 'GoSub')
            self.assertEqual(auth, 'OAuth（已保存）')
            self.assertIn('OpenCode Go 订阅', plan)

        # 空 connections 的 opencode-go 不得推断订阅（其他集成有连接时仍正常展示）
        empty_go = json.dumps([
            {'id': 'opencode-go', 'name': 'OpenCode Go', 'connections': []},
            {'id': 'github-copilot', 'name': 'GitHub Copilot',
             'connections': [{'type': 'env', 'name': 'GITHUB_TOKEN'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, empty_go)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'GitHub Copilot')
        self.assertEqual(auth, '环境变量 GITHUB_TOKEN')
        self.assertEqual(plan, '', '空 connections 不得推断 OpenCode Go 订阅')

        # 仅精确匹配 opencode / opencode-console，避免自定义 opencode-* 名称误判按量计费
        compat_json = json.dumps([
            {'id': 'opencode-compat', 'name': 'Compat',
             'connections': [{'type': 'credential', 'label': 'Custom', 'method': 'key'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, compat_json)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'Custom')
        self.assertEqual(plan, '', 'opencode-compat 不得推断 Console 按量计费')

        # OpenCode 内置的 Zhipu AI Coding Plan 集成显示 GLM Coding Plan 订阅；按量计费的 zhipuai 不算订阅
        zhipu_json = json.dumps([
            {'id': 'zhipuai-coding-plan', 'name': 'Zhipu AI Coding Plan',
             'connections': [{'type': 'credential', 'label': 'default', 'method': 'key'}]},
            {'id': 'zhipuai', 'name': 'Zhipu AI',
             'connections': [{'type': 'credential', 'label': 'default', 'method': 'key'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, zhipu_json)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'Zhipu AI Coding Plan、Zhipu AI')
        self.assertEqual(auth, 'API Key（已保存）')
        self.assertEqual(plan, 'GLM Coding Plan 订阅（等级未提供）')

        # auth.json 原生字典映射同样识别；空 connections 不推断订阅
        with patch.object(cap, 'command', return_value=(0, json.dumps({'zhipuai-coding-plan': {'type': 'api'}}))):
            self.assertEqual(cap.opencode_account('/')[2], 'GLM Coding Plan 订阅（等级未提供）')
        zhipu_empty = json.dumps([{'id': 'zhipuai-coding-plan', 'connections': []}])
        with patch.object(cap, 'command', return_value=(0, zhipu_empty)):
            self.assertEqual(cap.opencode_account('/'), ('未登录或未配置（opencode auth list 无连接）', '', ''))

        # OpenCode 可同时登录多个提供方：OpenCode Go 订阅与智谱订阅并存时两个订阅都显示，互不覆盖
        both_json = json.dumps([
            {'id': 'opencode-go', 'name': 'OpenCode Go',
             'connections': [{'type': 'credential', 'label': 'API Key', 'method': 'key'}]},
            {'id': 'zhipuai-coding-plan', 'name': 'Zhipu AI Coding Plan',
             'connections': [{'type': 'credential', 'label': 'API Key', 'method': 'key'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, both_json)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'OpenCode Go、Zhipu AI Coding Plan')
        self.assertEqual(auth, 'API Key（已保存）')
        self.assertEqual(plan, 'OpenCode Go 订阅（等级未提供）、GLM Coding Plan 订阅（等级未提供）')

        # 显式账号字段优先于通用 label（default/api key 等）
        explicit_json = json.dumps([
            {'id': 'opencode-go', 'name': 'OpenCode Go',
             'connections': [{'type': 'credential', 'label': 'default', 'email': 'user@example.com', 'method': 'key'}]},
        ])
        with patch.object(cap, 'command', return_value=(0, explicit_json)):
            account, auth, plan = cap.opencode_account('/')
        self.assertEqual(account, 'user@example.com')
        self.assertIn('OpenCode Go 订阅', plan)

        # 超时抛出 QueryFailed 时优雅捕获，绝不向外冒泡
        with patch.object(cap, 'command', side_effect=cap.QueryFailed('timeout')):
            self.assertEqual(cap.opencode_account('/'), ('', '', ''))

    def test_opencode_info_decoupled_from_models_failure(self):
        # 即使 opencode models 失败或超时，账号与认证信息依然正常返回且 status 为 ok
        auth_json = json.dumps([
            {'id': 'opencode-go', 'name': 'OpenCode Go',
             'connections': [{'type': 'credential', 'label': 'GoUser', 'method': 'key'}]}
        ])
        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),                # version
            cap.QueryFailed('timeout'),              # models timeout
            (0, auth_json),                          # auth list
        ]):
            info = cap.opencode_info('/')
            self.assertEqual(info['status'], 'ok')
            self.assertEqual(info['account'], 'GoUser')
            self.assertEqual(info['auth'], 'API Key（已保存）')
            self.assertEqual(info['plan'], 'OpenCode Go 订阅（等级未提供）')
            self.assertEqual(info['models'], [])

        # 账号采集失败（非 0/超时/无效 JSON）时状态必须为 unknown，不能误报 ok
        for bad_auth in ((1, ''), (0, 'not-json')):
            with patch.object(cap, 'command', side_effect=[
                (0, 'opencode v2.3.0\n'),
                (0, 'google/gemini-2.5-pro\n'),
                bad_auth,
            ]):
                info = cap.opencode_info('/')
                self.assertEqual(info['status'], 'unknown', 'auth list 失败时不得报 ok')
                self.assertEqual(info['account'], '')

        # 目录与账号同时失败也必须为 unknown
        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),
            (1, ''),
            (1, ''),
        ]):
            info = cap.opencode_info('/')
            self.assertEqual(info['status'], 'unknown')
            self.assertEqual(info['models'], [])

        # 未登录（无连接）仍为 unauthenticated
        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),
            (0, ''),
            (0, '[]'),
        ]):
            info = cap.opencode_info('/')
            self.assertEqual(info['status'], 'unauthenticated')

        # ANSI 颜色字符逐行过滤与提取
        colored_models = "\x1b[32mopenai/gpt-4o\x1b[0m\n\x1b[34mgoogle/gemini-2.5-pro\x1b[0m\n"
        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),
            (0, colored_models),
            (0, auth_json),
        ]):
            info = cap.opencode_info('/')
            self.assertEqual(info['status'], 'ok')
            self.assertEqual(len(info['models']), 2)
            self.assertEqual(info['models'][0]['id'], 'openai/gpt-4o')
            self.assertEqual(info['models'][1]['id'], 'google/gemini-2.5-pro')

    def test_opencode_v2_uses_standalone_private_server(self):
        # 账号、模型目录与短请求探测使用 --standalone 私有服务，避免共享后台服务在不可访问的 cwd 下返回 500/404。
        # 执行器以 PrivateTmp 运行，常驻服务看不到校验临时目录，v2 探测缺 --standalone 会稳定 Location not found。
        with patch.object(cap, 'command', return_value=(0, '[]')) as cmd:
            cap.opencode_account('/')
        self.assertIn('--standalone', cmd.call_args.args[0])

        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),
            (0, 'google/gemini-2.5-pro\n'),
            (0, '[]'),
        ]) as cmd2:
            cap.opencode_info('/')
        self.assertIn('--standalone', cmd2.call_args_list[1].args[0])

        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v2.3.0\n'),
            (0, '{"type":"text","part":{"type":"text","text":"MODEL_OK"}}\n'),
        ]) as cmd_probe:
            result = cap.probe('opencode', 'zhipuai-coding-plan/glm-5.4', 'max', '/')
        self.assertEqual(result['status'], 'passed')
        self.assertIn('--standalone', cmd_probe.call_args_list[1].args[0])

        # v1 的 models 命令不使用 --standalone（旧 CLI 不支持该 flag）
        with patch.object(cap, 'command', side_effect=[
            (0, 'opencode v1.19.5\n'),
            (0, '[{"id":"google/gemini-2.5-pro"}]'),
            (0, '[]'),
        ]) as cmd3:
            cap.opencode_info('/')
        self.assertNotIn('--standalone', cmd3.call_args_list[1].args[0])
        self.assertNotIn('--standalone', cmd3.call_args_list[2].args[0], 'v1 的 auth list 不得带 --standalone')

    def test_claude_compat_route_probe_credentials_and_fail_closed(self):
        # 1. 兼容路由缺失或无凭据时必须 fail-closed（不得回退探测原生 Claude）
        with patch.dict('os.environ', {}, clear=False):
            res_missing = cap.probe('claude', 'deepseek-r1', 'high', '/', route_id='route-nonexistent')
            self.assertEqual(res_missing, {'status': 'failed', 'method': 'probe', 'reason': 'unauthenticated'})

        # 模型进程即使能看到凭据，也不得绕过调度器的回环代理。
        for proxy in (None, {"baseUrl": "http://127.0.0.1:1234", "tokens": {}},
                      {"baseUrl": "https://other.invalid", "tokens": {"route-zhipu-compat": "synthetic"}}):
            with patch.dict(os.environ, {"ROUTE_SECRET_CRED_ZHIPU_COMPAT": "synthetic"}), \
                    patch.object(cap, "command") as command, patch.object(cap, "load_route_secret") as read:
                result = cap.probe("claude", "glm-test", "high", "/", route_id="route-zhipu-compat", probe_proxy=proxy)
                self.assertEqual(result["status"], "failed")
                read.assert_not_called()
                command.assert_not_called()

        # 3. 不同 UID 下无长期密钥读取权限时，无代理凭据则 fail-closed；通过 _probeProxy 短效代理令牌探测则成功且不污染全局环境
        with tempfile.TemporaryDirectory() as tmp:
            secret_file = Path(tmp) / 'routes.secrets.json'
            secret_file.write_text(json.dumps({'route-custom-gw': 'sk-worker-owned-secret'}))
            secret_file.chmod(0o600)
            custom_route = {
                'id': 'route-custom-gw',
                'version': '1',
                'endpoint': 'https://gateway.example.com/anthropic',
                'credentialRef': 'cred-custom-gw',
                'originVendor': 'deepseek',
                'modelFamily': 'deepseek',
                'models': {
                    'claude-sonnet-5-5': {'upstreamModel': 'deepseek-chat'},
                    'claude-opus-5-5': {'upstreamModel': 'deepseek-reasoner'},
                },
            }
            v2_cfg = {
                'protocol': 2,
                'configId': 'cfg-v2-proxy-probe',
                'routes': [custom_route],
                'bindings': {
                    'b-host': {'runnerType': 'claude', 'modelId': 'claude-sonnet-5-5', 'effort': 'high', 'routeId': 'route-custom-gw'},
                    'b-primary': {'runnerType': 'claude', 'modelId': 'claude-sonnet-5-5', 'effort': 'high', 'routeId': 'route-custom-gw'},
                    'b-skeptic': {'runnerType': 'codex', 'modelId': 'gpt-6.1-sol', 'effort': 'high'},
                    'b-advisor': {'runnerType': 'agy', 'modelId': 'gemini-3.8-flash-high', 'effort': 'high'},
                    'b-verifier': {'runnerType': 'claude', 'modelId': 'claude-opus-5-5', 'effort': 'high', 'routeId': 'route-custom-gw'},
                    'b-secondary': {'runnerType': 'codex', 'modelId': 'gpt-6-sol', 'effort': 'medium'},
                    'b-review': {'runnerType': 'codex', 'modelId': 'gpt-6.1-sol', 'effort': 'high'},
                },
                'host': {'bindingRef': 'b-host'},
                'council': {
                    'seats': [
                        {'id': 'primary-chair', 'bindingRef': 'b-primary'},
                        {'id': 'skeptic', 'bindingRef': 'b-skeptic'},
                        {'id': 'advisor', 'bindingRef': 'b-advisor'},
                        {'id': 'verifier', 'bindingRef': 'b-verifier'},
                        {'id': 'secondary-chair', 'bindingRef': 'b-secondary'},
                    ]
                },
                'finalReview': {'bindingRef': 'b-review'},
            }
            info = {
                'providers': {
                    'claude': {'status': 'ok', 'catalogScope': 'account', 'models': []},
                    'codex': {'status': 'ok', 'catalogScope': 'account', 'models': [
                        {'id': 'gpt-6.1-sol', 'efforts': ['high']},
                        {'id': 'gpt-6-sol', 'efforts': ['medium']},
                    ]},
                    'agy': {'status': 'ok', 'catalogScope': 'account', 'models': [
                        {'id': 'gemini-3.8-flash-high', 'efforts': ['high']},
                    ]},
                }
            }
            # 模拟模型用户 UID 与 worker 密钥文件 owner 不同，且无 _probeProxy：直接 fail-closed 为 unauthenticated
            with patch.dict('os.environ', {'CLAUDE_ROUTES_SECRETS_FILE': str(secret_file)}, clear=False), \
                 patch('os.geteuid', return_value=99999):
                res_no_proxy = {r['id']: r for r in cap.validate(v2_cfg, info, '/')}
                self.assertEqual(res_no_proxy['verifier']['status'], 'failed')
                self.assertEqual(res_no_proxy['host']['reason'], 'unauthenticated')
                self.assertEqual(res_no_proxy['verifier']['reason'], 'seat-isolation-unavailable')

            # 注入 worker 签发的 _probeProxy 短效代理令牌：不读取 0600 长期密钥文件，走回环代理完成真实请求模型名探测
            v2_cfg_with_proxy = dict(v2_cfg, _probeProxy={
                'baseUrl': 'http://127.0.0.1:43210',
                'tokens': {'route-custom-gw': 'short-lived-proxy-token-xyz'},
            })
            with patch.dict('os.environ', {'CLAUDE_ROUTES_SECRETS_FILE': str(secret_file),
                                           'ANTHROPIC_AUTH_TOKEN': 'sentinel', 'CLAUDE_ROUTES_JSON': 'sentinel'}), \
                 patch('os.geteuid', return_value=99999), \
                 patch.object(cap, 'command', return_value=(0, '{"type":"result","is_error":false,"result":"MODEL_OK"}')) as cmd_proxy:
                res_with_proxy = {r['id']: r for r in cap.validate(v2_cfg_with_proxy, info, '/')}
                self.assertEqual(res_with_proxy['host']['status'], 'passed')
                self.assertEqual(res_with_proxy['host']['method'], 'probe')
                self.assertEqual(res_with_proxy['verifier']['status'], 'failed')
                self.assertEqual(res_with_proxy['verifier']['reason'], 'seat-isolation-unavailable')
                self.assertEqual(res_with_proxy['verifier']['method'], 'probe')
                called_args = cmd_proxy.call_args.args[0]
                called_env = cmd_proxy.call_args.kwargs.get('env') or {}
                self.assertNotIn('ANTHROPIC_AUTH_TOKEN', called_env)
                self.assertNotIn('CLAUDE_ROUTES_JSON', called_env)
                self.assertEqual(called_env.get('ANTHROPIC_BASE_URL'), 'http://127.0.0.1:43210')
                self.assertEqual(called_env.get('ANTHROPIC_API_KEY'), 'short-lived-proxy-token-xyz')
                # 经回环代理探测时保持绑定请求模型名（由代理侧负责改写为 upstreamModel 并注入长期密钥）
                self.assertIn('claude-sonnet-5-5', called_args)

    def test_claude_compat_route_wildcard_probe(self):
        # 通配符模型探测：未显式在 models 中声明的模型通过 '*' 透传
        with patch.dict('os.environ', {'ROUTE_SECRET_CRED_DEEPSEEK_COMPAT': 'sk-deepseek-test'}, clear=False), \
             patch.object(cap, 'command', return_value=(0, '{"type":"result","is_error":false,"result":"MODEL_OK"}')) as cmd_mock:
            res_ok = cap.probe('claude', 'deepseek-v5-preview', 'high', '/', route_id='route-deepseek-compat',
                               probe_proxy={'baseUrl': 'http://127.0.0.1:1234', 'tokens': {'route-deepseek-compat': 'temporary'}})
            self.assertEqual(res_ok['status'], 'passed')
            called_args = cmd_mock.call_args.args[0]
            self.assertIn('deepseek-v5-preview', called_args)

    def test_claude_routes_json_env_probe_and_fail_closed(self):
        # 1. 即使登记中含凭据，仍须经回环令牌探测。
        env_routes = {
            'routes': [{
                'id': 'route-env-test',
                'endpoint': 'https://api.env-test.com/anthropic',
                'secret': 'sk-env-test',
                'models': {
                    '*': {'upstreamModel': '*'}
                }
            }]
        }
        with patch.dict('os.environ', {'CLAUDE_ROUTES_JSON': json.dumps(env_routes)}, clear=False), \
             patch.object(cap, 'command', return_value=(0, '{"type":"result","is_error":false,"result":"MODEL_OK"}')) as cmd_mock:
            res_ok = cap.probe('claude', 'custom-model', 'high', '/', route_id='route-env-test')
            self.assertEqual(res_ok['status'], 'failed')
            cmd_mock.assert_not_called()

        with patch.dict('os.environ', {'CLAUDE_ROUTES_JSON': 'invalid-json'}, clear=False):
            res_err = cap.probe('claude', 'deepseek-flash', 'high', '/', route_id='route-deepseek-compat')
            self.assertEqual(res_err, {'status': 'failed', 'method': 'probe', 'reason': 'unauthenticated'})

        with patch.dict('os.environ', {'CLAUDE_ROUTES_JSON': json.dumps([{'id': 'not-dict'}])}, clear=False):
            res_err2 = cap.probe('claude', 'deepseek-flash', 'high', '/', route_id='route-deepseek-compat')
            self.assertEqual(res_err2, {'status': 'failed', 'method': 'probe', 'reason': 'unauthenticated'})


class ProviderUsageTest(unittest.TestCase):
    def test_active_credential_selection_uses_key_or_oauth_access_only(self):
        data = {'connections': [
            {'id': 'env', 'type': 'env', 'active': False, 'name': 'OPENCODE_API_KEY'},
            {'id': 'old', 'type': 'credential', 'active': False, 'value': {'key': 'OLD_SENTINEL'}},
            {'id': 'go', 'type': 'credential', 'active': True, 'value': {'key': 'GO_SENTINEL'}},
        ]}
        self.assertEqual(cap._usage_active_token(data), 'GO_SENTINEL')
        self.assertEqual(cap._usage_active_token({'active': 'oauth', 'connections': [
            {'id': 'oauth', 'value': {'access': 'OAUTH_SENTINEL'}}]}), 'OAUTH_SENTINEL')
        self.assertEqual(cap._usage_active_token({'active': 'go', 'go': {'value': {'key': 'MAP_SENTINEL'}}}),
                         'MAP_SENTINEL')
        self.assertEqual(cap._usage_active_token({'connections': []}), '')
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'a', 'active': True, 'value': {'key': 'A'}},
            {'id': 'b', 'active': True, 'value': {'key': 'B'}}]}), '')
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'a', 'active': True, 'value': {'key': 'BAD KEY'}}]}), '')

    def test_active_credential_rejects_ambiguous_env_and_oversized_exports(self):
        # 顶层 active=true 与唯一连接的显式 active=false 冲突：不得把该连接当作活动凭据。
        self.assertEqual(cap._usage_active_token({'active': True, 'connections': [
            {'id': 'only', 'type': 'credential', 'active': False, 'value': {'key': 'SENTINEL'}}]}), '')
        # 活动 env 连接（dict 或字符串 value）不得发用量请求。
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'env', 'type': 'env', 'active': True, 'value': {'key': 'SENTINEL'}}]}), '')
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'env', 'type': 'env', 'active': True, 'value': 'OPENCODE_API_KEY'}]}), '')
        self.assertEqual(cap._usage_active_token({'active': 'env', 'connections': [
            {'id': 'env', 'type': 'env', 'value': 'OPENCODE_API_KEY'}]}), '')
        # 超过上限的连接列表和第二个活动候选都在发请求前拒绝。
        too_many = [{'id': f'c{i}', 'value': {'key': f'K{i}'}} for i in range(51)]
        self.assertEqual(cap._usage_active_token({'connections': too_many}), '')
        hidden_second = [{'id': f'c{i}', 'type': 'credential', 'value': {'key': f'K{i}'}} for i in range(51)]
        hidden_second[-1]['active'] = True
        self.assertEqual(cap._usage_active_token({'connections': hidden_second}), '')
        # 多个无标记连接、未知类型和字符串 value 同样视为格式不明。
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'a', 'value': {'key': 'A'}}, {'id': 'b', 'value': {'key': 'B'}}]}), '')
        # 单个存储连接但连接与信封都没有 active 证据：无法证明活动账户，不得查询。
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'only', 'type': 'credential', 'value': {'key': 'SENTINEL'}}]}), '')
        self.assertEqual(cap._usage_active_token({'active': True, 'connections': [
            {'id': 'only', 'type': 'credential', 'value': {'key': 'SENTINEL'}}]}), '')
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'a', 'type': 'mystery', 'active': True, 'value': {'key': 'A'}}]}), '')
        self.assertEqual(cap._usage_active_token({'connections': [
            {'id': 'a', 'type': 'credential', 'active': True, 'value': 'A'}]}), '')

    def test_export_command_uses_standalone_only_for_v2_and_never_reads_env(self):
        export = json.dumps({'connections': [{'id': 'go', 'active': True, 'value': {'key': 'K'}}]})
        with patch.object(cap, 'command', side_effect=[(0, 'opencode v2.0.31'), (0, export)]) as command, \
             patch.dict(os.environ, {'OPENCODE_API_KEY': 'ENV_SENTINEL', 'ZHIPU_API_KEY': 'ENV_SENTINEL'}, clear=False):
            self.assertEqual(cap.opencode_usage_token('opencode-go', '/', time.monotonic() + 5), 'K')
        auth_args = command.call_args_list[1].args[0]
        self.assertEqual(auth_args[:2], ['opencode', '--standalone'])
        self.assertEqual(auth_args[-3:], ['auth', 'export', 'opencode-go'])
        with patch.object(cap, 'command', side_effect=[(0, 'opencode v1.2.0'), (0, export)]) as old_command:
            self.assertEqual(cap.opencode_usage_token('opencode-go', '/', time.monotonic() + 5), 'K')
        self.assertNotIn('--standalone', old_command.call_args_list[1].args[0])
        for bad in ((1, ''), (0, 'not-json')):
            with patch.object(cap, 'command', side_effect=[(0, 'opencode v2.0.31'), bad]):
                self.assertEqual(cap.opencode_usage_token('opencode-go', '/', time.monotonic() + 5), '')

    def test_go_usage_parses_three_windows_and_ignores_invalid_percentages(self):
        payload = {'usage': {
            'rolling': {'percent': 12.5, 'resetsAt': '2026-12-13T10:00:00Z'},
            'weekly': {'percent': '99', 'resetsAt': '2026-12-14T00:00:00Z'},
            'monthly': {'percent': True, 'resetsAt': 1767225600000},
        }}
        with patch.object(cap, 'opencode_usage_token', return_value='K'), \
             patch.object(cap, '_usage_http_json', return_value={'status': 'ok', 'data': payload}) as http:
            result = cap.provider_usage({'provider': 'opencode-go'}, '/')
        self.assertEqual(result['status'], 'ok')
        self.assertEqual([w['id'] for w in result['windows']], ['rolling'])
        self.assertEqual(result['windows'][0]['usedPercent'], 12.5)
        self.assertTrue(result['windows'][0]['resetsAt'] > 1765000000)
        self.assertEqual(http.call_args.args[0], 'https://opencode.ai/zen/go/v1/usage')
        self.assertEqual(http.call_args.args[1], 'K')
        # 缺少有效窗口时判未知，不把空结构当可用。
        with patch.object(cap, 'opencode_usage_token', return_value='K'), \
             patch.object(cap, '_usage_http_json', return_value={'status': 'ok', 'data': {'usage': {}}}):
            self.assertEqual(cap.provider_usage({'provider': 'opencode-go'}, '/')['status'], 'unknown')

    def test_go_usage_explicit_limit_and_http_status_mapping(self):
        payload = {'usage': {'rolling': {'percent': 100, 'limit_reached': True,
                                         'resetsAt': '2026-12-13T12:00:00Z'}}}
        with patch.object(cap, 'opencode_usage_token', return_value='K'), \
             patch.object(cap, '_usage_http_json', return_value={'status': 'ok', 'data': payload}):
            result = cap.provider_usage({'provider': 'opencode-go'}, '/')
        self.assertEqual(result['status'], 'rate_limited')
        self.assertTrue(result['windows'][0]['limited'])
        for http_status, expected in ((401, 'auth'), (403, 'auth'), (402, 'rate_limited'), (429, 'rate_limited'), (500, 'unknown')):
            with self.subTest(status=http_status), patch.object(cap, 'opencode_usage_token', return_value='K'), \
                 patch.object(cap, '_usage_http_json', return_value={'status': expected, 'reason': f'http_{http_status}'}):
                self.assertEqual(cap.provider_usage({'provider': 'opencode-go'}, '/')['status'], expected)

    def test_go_top_level_limit_keeps_same_object_reset(self):
        result = cap._go_usage({'limit_reached': True, 'resetsAt': '2026-12-13T12:00:00Z',
                                'usage': {'rolling': {'percent': 20}}})
        self.assertEqual(result['status'], 'rate_limited')
        self.assertTrue(result['limitResets'][0] > 1765000000)
        missing = cap._go_usage({'usage': {'limit_reached': True, 'rolling': {'percent': 20}}})
        self.assertEqual(missing['limitResets'], [None])

    def test_go_usage_reads_top_level_limit_and_keeps_limited_reset_without_percent(self):
        # 明确限流信号在 data 顶层，窗口在 data.usage；限流窗口缺百分比但保留重置时间。
        payload = {'status': 'rate-limited', 'usage': {
            'rolling': {'resetsAt': '2026-12-13T12:00:00Z', 'limit_reached': True},
            'monthly': {'percent': 100, 'resetsAt': '2026-12-20T12:00:00Z'}}}
        result = cap._go_usage(payload)
        self.assertEqual(result['status'], 'rate_limited')
        limited = [w for w in result['windows'] if w['limited']]
        self.assertEqual([w['id'] for w in limited], ['rolling'])
        self.assertIsNone(limited[0]['usedPercent'])
        self.assertTrue(limited[0]['resetsAt'] > 1765000000)
        # 仅顶层 limit_reached=true 也必须判为明确限流。
        self.assertEqual(cap._go_usage({'limit_reached': True, 'usage': {'rolling': {'percent': 20}}})['status'],
                         'rate_limited')
        # 顶部 status 为 rate-limited 而窗口全部正常时仍以明确限流为准。
        self.assertEqual(cap._go_usage({'status': 'rate-limited', 'usage': {
            'rolling': {'percent': 20}}})['status'], 'rate_limited')

    def test_unsupported_provider_and_no_active_credential_make_no_http_call(self):
        with patch.object(cap, '_usage_http_json') as http:
            result = cap.provider_usage({'provider': 'zhipuai-coding-plan'}, '/')
        self.assertEqual(result['status'], 'unsupported')
        http.assert_not_called()
        with patch.object(cap, 'opencode_usage_token', return_value=''), \
             patch.object(cap, '_usage_http_json') as http:
            result = cap.provider_usage({'provider': 'opencode-go'}, '/')
        self.assertEqual(result['status'], 'unknown')
        self.assertEqual(result['reason'], 'no_active_credential')
        http.assert_not_called()
        exports = (
            {'active': True, 'connections': [
                {'id': 'only', 'type': 'credential', 'active': False, 'value': {'key': 'SENTINEL'}}]},
            {'connections': [{'id': 'env', 'type': 'env', 'active': True, 'value': {'key': 'SENTINEL'}}]},
            {'connections': [{'id': 'env', 'type': 'env', 'active': True, 'value': 'OPENCODE_API_KEY'}]},
            # 只有单连接但没有任何 active 标记；以及顶层 active=true 配唯一无标记连接。
            {'connections': [{'id': 'only', 'type': 'credential', 'value': {'key': 'SENTINEL'}}]},
            {'active': True, 'connections': [{'id': 'only', 'type': 'credential', 'value': {'key': 'SENTINEL'}}]},
        )
        for export in exports:
            with self.subTest(export=export), patch.object(
                    cap, 'command', side_effect=[(0, 'opencode v2.0.31'), (0, json.dumps(export))]), \
                    patch.object(cap, '_usage_http_json') as http:
                result = cap.provider_usage({'provider': 'opencode-go'}, '/')
                self.assertEqual(result['reason'], 'no_active_credential')
                http.assert_not_called()

    def test_usage_http_errors_do_not_echo_response_bodies(self):
        sentinel = 'HTTP-LEAK-SENTINEL-0123456789'

        class Unauthorized(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(401)
                self.send_header('Content-Type', 'text/plain')
                self.end_headers()
                self.wfile.write(sentinel.encode())

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(('127.0.0.1', 0), Unauthorized)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/usage'
            result = cap._usage_http_json(url, 'K', time.monotonic() + 2)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(result, {'status': 'auth', 'reason': 'http_401'})
        self.assertNotIn(sentinel, json.dumps(result))
        with patch.object(cap, 'opencode_usage_token', return_value='K'), \
             patch.object(cap, '_usage_http_json', side_effect=RuntimeError(sentinel)):
            result = cap.provider_usage({'provider': 'opencode-go'}, '/')
        self.assertEqual(result['status'], 'unknown')
        self.assertEqual(result['reason'], 'exception')
        self.assertNotIn(sentinel, json.dumps(result, ensure_ascii=False))

    def test_usage_dispatch_runs_before_inventory(self):
        request = json.dumps({'usage': {'provider': 'opencode-go'}})
        fake = type('FakeStdin', (), {'buffer': io.BytesIO(request.encode())})()
        out = io.StringIO()
        with patch.object(cap.sys, 'stdin', fake), patch.object(cap, 'inventory') as inventory, \
             patch.object(cap, 'provider_usage', return_value={'provider': 'opencode-go', 'status': 'ok', 'windows': []}), \
             contextlib.redirect_stdout(out):
            cap.main()
        inventory.assert_not_called()
        self.assertEqual(json.loads(out.getvalue())['usage']['provider'], 'opencode-go')

    def test_usage_http_rejects_redirects_and_slow_bodies(self):
        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header('Location', 'http://127.0.0.1/elsewhere')
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(('127.0.0.1', 0), Redirect)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/usage'
            result = cap._usage_http_json(url, 'K', time.monotonic() + 2)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(result['status'], 'unknown')
        self.assertEqual(result['reason'], 'http_302')

        class Slow(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                for _ in range(20):
                    try:
                        self.wfile.write(b'{')
                        self.wfile.flush()
                    except OSError:
                        return
                    time.sleep(0.1)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Slow)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f'http://127.0.0.1:{server.server_port}/usage'
            started = time.monotonic()
            try:
                result = cap._usage_http_json(url, 'K', started + 0.3)
            except cap.QueryFailed:
                result = {'status': 'unknown'}
            self.assertEqual(result['status'], 'unknown')
            self.assertLess(time.monotonic() - started, 2.0, "慢响应体不得突破绝对截止")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()

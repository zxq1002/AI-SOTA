"""模型设置协议、目录优先与短请求兜底；执行端全部替身，不消耗模型用量。"""
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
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
        with patch.object(cap, 'claude_info', side_effect=ValueError()), patch.object(cap, 'codex_info', side_effect=OSError()), patch.object(cap, 'agy_info', side_effect=cap.QueryFailed('timeout')):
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


if __name__ == '__main__':
    unittest.main()

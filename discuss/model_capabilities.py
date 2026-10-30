#!/usr/bin/env python3
"""以模型用户读取目录与账号；只有目录不足时才发有界短请求。标准输出只含白名单 JSON。"""
import contextlib
import json
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import sys
import tempfile
import time

EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')
PROVIDERS = {'skeptic': 'codex', 'advisor': 'agy', 'verifier': 'claude',
             'secondary-chair': 'codex', 'final-review': 'codex'}
MODEL_RE = re.compile(r'[a-z0-9][a-z0-9._-]{0,79}\Z')
LIMIT = 1024 * 1024


class QueryFailed(Exception):
    pass


class Channel:
    def __init__(self, args, cwd, timeout=35):
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
        self.deadline = time.monotonic() + timeout
        self.buffer = b''
        self.size = 0
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.proc.stdout, selectors.EVENT_READ)

    def send(self, value):
        self.proc.stdin.write((json.dumps(value) + '\n').encode())
        self.proc.stdin.flush()

    def read(self, accept):
        while True:
            while b'\n' in self.buffer:
                line, self.buffer = self.buffer.split(b'\n', 1)
                try:
                    value = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(value, dict) and accept(value):
                    return value
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not self.selector.select(remaining):
                raise QueryFailed('timeout')
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                raise QueryFailed('unavailable')
            self.size += len(chunk)
            if self.size > LIMIT:
                raise QueryFailed('unavailable')
            self.buffer += chunk

    def close(self):
        self.selector.close()
        # 先关闭输入使元数据服务正常退出；已退出的进程先回收，避免对僵尸进程组发送信号。
        with contextlib.suppress(OSError):
            self.proc.stdin.close()
        try:
            self.proc.wait(timeout=.5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            except PermissionError:
                self.proc.terminate()
        try:
            self.proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.proc.pid, signal.SIGKILL)
            self.proc.wait()
        for f in (self.proc.stdin, self.proc.stdout):
            with contextlib.suppress(OSError):
                f.close()


def command(args, cwd, timeout=35):
    channel = Channel(args, cwd, timeout)
    try:
        channel.proc.stdin.close()
        data = b''
        while True:
            remain = channel.deadline - time.monotonic()
            if remain <= 0 or not channel.selector.select(remain):
                raise QueryFailed('timeout')
            chunk = os.read(channel.proc.stdout.fileno(), 65536)
            if not chunk:
                break
            data += chunk
            if len(data) > LIMIT:
                raise QueryFailed('unavailable')
        code = channel.proc.wait(timeout=max(.1, channel.deadline-time.monotonic()))
        return code, data.decode('utf-8', errors='replace')
    finally:
        channel.close()


def clean(value, limit=160):
    return re.sub(r'[\x00-\x1f\x7f]', '', value)[:limit] if isinstance(value, str) else ''


def model_id(value):
    return isinstance(value, str) and MODEL_RE.fullmatch(value) and value not in ('auto', 'default', 'sonnet', 'opus', 'haiku')


def codex_info(cwd):
    channel = Channel(['codex', 'app-server'], cwd)
    def rpc(n, method, params):
        channel.send({'id': n, 'method': method, 'params': params})
        response = channel.read(lambda v: v.get('id') == n)
        if 'error' in response or not isinstance(response.get('result'), dict):
            raise QueryFailed('catalog')
        return response['result']
    try:
        rpc(1, 'initialize', {'clientInfo': {'name': 'ai-sota-model-settings', 'version': '1'}})
        channel.send({'method': 'initialized', 'params': {}})
        account = rpc(2, 'account/read', {'refreshToken': False}).get('account') or {}
        models, cursor = [], None
        for page in range(10):
            result = rpc(3 + page, 'model/list', {'limit': 100, 'includeHidden': True, **({'cursor': cursor} if cursor else {})})
            for m in result.get('data', []):
                if not isinstance(m, dict) or not model_id(m.get('model') or m.get('id')):
                    continue
                models.append({'id': m.get('model') or m['id'], 'name': clean(m.get('displayName')),
                               'efforts': [e['reasoningEffort'] for e in m.get('supportedReasoningEfforts', [])
                                           if isinstance(e, dict) and e.get('reasoningEffort') in EFFORTS]})
            cursor = result.get('nextCursor')
            if not cursor:
                break
        else:
            raise QueryFailed('catalog')  # 不能把截断目录当成完整列表。
        kind = account.get('type')
        return {'status': 'ok' if kind else 'unauthenticated', 'account': clean(account.get('email')),
                'auth': clean(kind), 'plan': clean(account.get('planType')) or ('API 用量计费' if kind == 'apiKey' else ''),
                'catalogScope': 'account' if kind == 'chatgpt' else 'client', 'models': models}
    finally:
        channel.close()


def claude_info(cwd):
    channel = Channel(['claude', '--safe-mode', '--print', '--input-format', 'stream-json',
                       '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], cwd)
    try:
        channel.send({'type': 'control_request', 'request_id': 'model-settings',
                      'request': {'subtype': 'initialize', 'hooks': None}})
        answer = channel.read(lambda v: v.get('type') == 'control_response'
                              and v.get('response', {}).get('request_id') == 'model-settings')
        response = answer.get('response', {})
        if response.get('subtype') != 'success':
            raise QueryFailed('catalog')
        result = response.get('response', {})
        account = result.get('account') or {}
        models = {}
        for m in result.get('models', []):
            mid = m.get('resolvedModel') or m.get('value')
            if model_id(mid):
                models[mid] = {'id': mid, 'name': clean(m.get('displayName')),
                               'efforts': [e for e in m.get('supportedEffortLevels', []) if e in EFFORTS]}
        auth = {}
        try:
            _, raw = command(['claude', 'auth', 'status', '--json'], cwd, timeout=10)
            parsed = json.loads(raw)
            auth = parsed if isinstance(parsed, dict) else {}
        except (OSError, ValueError, QueryFailed, subprocess.SubprocessError):
            pass
        status = 'unauthenticated' if auth.get('loggedIn') is False else 'ok' if auth.get('loggedIn') is True else 'unknown'
        return {'status': status, 'account': clean(auth.get('email') or account.get('email')),
                'auth': clean(auth.get('authMethod')), 'plan': clean(auth.get('subscriptionType') or account.get('subscriptionType')),
                'catalogScope': 'client', 'models': list(models.values())}
    finally:
        channel.close()


def agy_info(cwd):
    code, output = command(['agy', 'models'], cwd)
    if code:
        raise QueryFailed('catalog')
    models = []
    for line in output.splitlines():
        values = line.split('\t', 1)
        if not model_id(values[0]):
            continue
        suffix = re.search(r'-(low|medium|high)$', values[0])
        models.append({'id': values[0], 'name': clean(values[1]) if len(values) > 1 else values[0],
                       'efforts': [suffix.group(1)] if suffix else []})
    if not models:
        raise QueryFailed('catalog')
    auth, plan, project, location = '', '', '', ''
    # 只展示明确生效的环境认证方式，不能把遗留 settings.gcp 项目当作当前登录证明。
    if os.environ.get('AGY_ADC_AUTH', '').lower() == 'true':
        auth, plan = 'Google Cloud ADC', 'API 用量计费'
        project = clean(os.environ.get('GOOGLE_CLOUD_QUOTA_PROJECT') or os.environ.get('GOOGLE_CLOUD_PROJECT'))
        location = clean(os.environ.get('GOOGLE_CLOUD_LOCATION'))
    # 尚无证据证明目录按套餐权限过滤；即使有登录和 Cloud 环境信息，也须短请求核实。
    return {'status': 'ok', 'account': '', 'auth': auth, 'plan': plan, 'project': project, 'location': location,
            'catalogScope': 'client', 'models': models}


def inventory(cwd):
    providers = {}
    for provider, read in [('claude', claude_info), ('codex', codex_info), ('agy', agy_info)]:
        try:
            providers[provider] = read(cwd)
        except (OSError, ValueError, TypeError, KeyError, QueryFailed, subprocess.SubprocessError):
            providers[provider] = {'status': 'unknown', 'catalogScope': 'unknown', 'models': []}
    return {'providers': providers}


def probe(provider, model, effort, cwd):
    prompt = 'Reply with exactly MODEL_OK. Do not use tools or read or write files.'
    if provider == 'claude':
        args = ['claude', '--safe-mode', '--print', prompt, '--model', model, '--effort', effort,
                '--tools', '', '--output-format', 'json', '--no-session-persistence']
    elif provider == 'codex':
        args = ['codex', 'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
                '--model', model, '-c', 'model_reasoning_effort="' + effort + '"', '-c', 'web_search="disabled"', prompt]
    else:
        args = ['agy', '--sandbox', '--mode', 'plan', '--disable-slash-commands', '--print-timeout', '60s',
                '--model', model, '--effort', effort, '--output-format', 'json', '--print', prompt]
    try:
        code, output = command(args, cwd, timeout=75)
    except QueryFailed as e:
        return {'status': 'unknown', 'method': 'probe', 'reason': str(e)}
    except (OSError, subprocess.SubprocessError):
        return {'status': 'unknown', 'method': 'probe', 'reason': 'unavailable'}
    if code:
        return {'status': 'failed', 'method': 'probe', 'reason': 'unavailable'}
    # 只认可模型正文，不把日志、回显提示词或工具输出中的 MODEL_OK 当作成功。
    messages = []
    for line in output.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if provider == 'claude' and event.get('is_error') is not True:
            messages.append(event.get('result'))
        elif provider == 'agy' and event.get('status') == 'SUCCESS':
            messages.append(event.get('response'))
        elif provider == 'codex' and event.get('type') == 'item.completed':
            item = event.get('item') or {}
            if item.get('type') == 'agent_message':
                messages.append(item.get('text'))
    passed = bool(messages) and isinstance(messages[-1], str) and messages[-1].strip() == 'MODEL_OK'
    return {'status': 'passed' if passed else 'failed', 'method': 'probe', 'reason': 'ok' if passed else 'unavailable'}


def validate(config, info, cwd):
    rows = config.get('rows') if isinstance(config, dict) else None
    if not isinstance(rows, list) or len(rows) != 6 or config.get('protocol') != 1:
        raise ValueError('配置结构无效')
    if not all(isinstance(r, dict) for r in rows) or [r.get('id') for r in rows] != [
            'primary-chair', 'skeptic', 'advisor', 'verifier', 'secondary-chair', 'final-review']:
        raise ValueError('席位缺失或重复')
    for row in rows[1:]:
        if PROVIDERS.get(row.get('id')) != row.get('provider') or not model_id(row.get('model')) or row.get('effort') not in EFFORTS:
            raise ValueError('席位或模型无效')
    results, cache = [], {}
    for row in rows:
        if row.get('id') == 'primary-chair':
            continue
        rid, provider, model, effort = (row.get(k) for k in ('id', 'provider', 'model', 'effort'))
        if PROVIDERS.get(rid) != provider or not model_id(model) or effort not in EFFORTS:
            raise ValueError('席位或模型无效')
        p = info.get('providers', {}).get(provider, {})
        match = next((m for m in p.get('models', []) if m.get('id') == model), None)
        if p.get('status') == 'unauthenticated':
            result = {'status': 'failed', 'method': 'list', 'reason': 'unauthenticated'}
        elif p.get('catalogScope') == 'account' and p.get('status') == 'ok' and not match:
            result = {'status': 'failed', 'method': 'list', 'reason': 'not-listed'}
        elif match and match.get('efforts') and effort not in match['efforts']:
            result = {'status': 'failed', 'method': 'list', 'reason': 'unsupported-effort'}
        elif match and effort in match.get('efforts', []) and p.get('status') == 'ok' and p.get('catalogScope') == 'account':
            result = {'status': 'passed', 'method': 'list', 'reason': 'ok'}
        else:
            key = (provider, model, effort)
            if key not in cache:
                cache[key] = probe(provider, model, effort, cwd)
            result = cache[key]
        results.append({'id': rid, **result})
    if {r['id'] for r in results} != set(PROVIDERS) or len(results) != len(PROVIDERS):
        raise ValueError('席位缺失或重复')
    return results


def main():
    # 仅控制消息，不在命令行暴露配置或凭据。
    raw = sys.stdin.buffer.read(32 * 1024 + 1)
    if len(raw) > 32 * 1024:
        raise ValueError('配置过大')
    request = json.loads(raw)
    with tempfile.TemporaryDirectory(prefix='sota-model-check-') as cwd:
        info = inventory(cwd)
        results = validate(request['config'], info, cwd) if request.get('config') else []
        print(json.dumps({'inventory': info, 'results': results}, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, TypeError, KeyError, AttributeError):
        print(json.dumps({'error': '模型查询或配置无效'}))
        sys.exit(2)

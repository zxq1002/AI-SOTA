#!/usr/bin/env python3
"""只读查询三家订阅 CLI 当前可用模型目录，标准输出仅包含白名单 JSON。

用法：
  python3 runner-model-catalog.py [all|codex|antigravity|opencode]

环境变量（可选，默认指向 install-runner.sh 管理的专用目录）：
  RUNNER_CODEX_BIN
  RUNNER_AGY_BIN
  RUNNER_OPENCODE_BIN
  RUNNER_CATALOG_TIMEOUT（单家超时秒数，默认 25）

退出码：
  0：至少有一家目录查询成功
  1：请求的全部目录均查询失败（stdout 仍输出结构化 JSON 错误详情）
  2：参数错误
"""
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

PROVIDERS = ('codex', 'antigravity', 'opencode')
GENERIC_MODEL_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$')
CODEX_EFFORT_RE = re.compile(r'^[a-z][a-z0-9_-]{0,31}$')
OPENCODE_GO_RE = re.compile(r'^opencode-go/[A-Za-z0-9][A-Za-z0-9_.-]*(#[A-Za-z0-9][A-Za-z0-9_.-]*)?$')
ANSI_RE = re.compile(r'\x1b\[[0-9;]*[a-zA-Z]')
CTRL_RE = re.compile(r'[\x00-\x1f\x7f]')
OUTPUT_LIMIT = 1024 * 1024

STRIP_ENV_KEYS = (
    'OPENAI_API_KEY',
    'OPENAI_API_BASE',
    'OPENAI_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'OPENROUTER_API_KEY',
    'GITHUB_TOKEN',
    'GH_TOKEN',
)


class QueryError(Exception):
    pass


def clean_text(value, limit=120):
    if not isinstance(value, str):
        return ''
    return CTRL_RE.sub('', ANSI_RE.sub('', value)).strip()[:limit]


def valid_generic_model(value):
    return (
        isinstance(value, str)
        and bool(GENERIC_MODEL_RE.fullmatch(value))
        and value not in ('default', 'auto')
    )


def valid_opencode_go_model(value):
    return isinstance(value, str) and len(value) <= 128 and bool(OPENCODE_GO_RE.fullmatch(value))


def clean_env():
    env = dict(os.environ)
    for key in STRIP_ENV_KEYS:
        env.pop(key, None)
    env.setdefault('NO_COLOR', '1')
    env.setdefault('TERM', 'dumb')
    return env


class Channel:
    def __init__(self, args, cwd, timeout, env):
        self.proc = subprocess.Popen(
            args,
            cwd=cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            env=env,
        )
        self.deadline = time.monotonic() + timeout
        self.buffer = b''
        self.size = 0
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.proc.stdout, selectors.EVENT_READ)

    def send(self, payload):
        self.proc.stdin.write((json.dumps(payload) + '\n').encode('utf-8'))
        self.proc.stdin.flush()

    def read_json(self, accept):
        while True:
            while b'\n' in self.buffer:
                line, self.buffer = self.buffer.split(b'\n', 1)
                try:
                    item = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(item, dict) and accept(item):
                    return item
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not self.selector.select(remaining):
                raise QueryError('查询超时')
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                raise QueryError('CLI 提前退出，未返回目录')
            self.size += len(chunk)
            if self.size > OUTPUT_LIMIT:
                raise QueryError('CLI 输出超过大小上限')
            self.buffer += chunk

    def close(self):
        self.selector.close()
        with contextlib.suppress(OSError):
            self.proc.stdin.close()
        try:
            self.proc.wait(timeout=0.5)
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
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.proc.wait(timeout=2)
        for stream in (self.proc.stdin, self.proc.stdout):
            with contextlib.suppress(OSError):
                stream.close()


def run_command(args, cwd, timeout, env):
    channel = Channel(args, cwd, timeout, env)
    try:
        channel.proc.stdin.close()
        chunks = []
        total = 0
        while True:
            remaining = channel.deadline - time.monotonic()
            if remaining <= 0 or not channel.selector.select(remaining):
                raise QueryError('查询超时')
            chunk = os.read(channel.proc.stdout.fileno(), 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > OUTPUT_LIMIT:
                raise QueryError('CLI 输出超过大小上限')
            chunks.append(chunk)
        code = channel.proc.wait(timeout=max(0.1, channel.deadline - time.monotonic()))
        return code, b''.join(chunks).decode('utf-8', errors='replace')
    finally:
        channel.close()


def resolve_bin(env_key, default_rel):
    configured = os.environ.get(env_key, '').strip()
    if configured:
        return configured
    return str(Path.home() / default_rel)


def pick_codex_model_id(item):
    for key in ('id', 'model'):
        candidate = item.get(key)
        if valid_generic_model(candidate):
            return candidate
    return None


def codex_effort(value):
    if isinstance(value, str) and CODEX_EFFORT_RE.fullmatch(value) and value != 'default':
        return value
    return ''


def query_codex(cwd, timeout, env):
    binary = resolve_bin('RUNNER_CODEX_BIN', '.local/tri-agent/agents/node_modules/.bin/codex')
    if not os.path.isfile(binary) or not os.access(binary, os.X_OK):
        raise QueryError(f'未找到专用 Codex CLI：{binary}')
    channel = Channel([binary, 'app-server'], cwd, timeout, env)

    def rpc(req_id, method, params):
        channel.send({'id': req_id, 'method': method, 'params': params})
        resp = channel.read_json(lambda v: v.get('id') == req_id)
        if 'error' in resp or not isinstance(resp.get('result'), dict):
            raise QueryError(f'Codex {method} 返回错误')
        return resp['result']

    try:
        rpc(1, 'initialize', {'clientInfo': {'name': 'ai-sota-runner-models', 'version': '1'}})
        channel.send({'method': 'initialized', 'params': {}})
        models = []
        seen = set()
        cursor = None
        for page in range(10):
            params = {'limit': 100, 'includeHidden': False}
            if cursor:
                params['cursor'] = cursor
            result = rpc(2 + page, 'model/list', params)
            for item in result.get('data', []):
                if not isinstance(item, dict) or item.get('hidden') is True:
                    continue
                mid = pick_codex_model_id(item)
                if not mid or mid in seen:
                    continue
                seen.add(mid)
                name = clean_text(item.get('displayName')) or mid
                options = item.get('supportedReasoningEfforts')
                efforts = (
                    [codex_effort(option.get('reasoningEffort')) for option in options if isinstance(option, dict)]
                    if isinstance(options, list) else []
                )
                models.append({
                    'id': mid,
                    'name': name,
                    'is_default': item.get('isDefault') is True,
                    'default_effort': codex_effort(item.get('defaultReasoningEffort')),
                    'supported_efforts': list(dict.fromkeys(filter(None, efforts))),
                })
            cursor = result.get('nextCursor')
            if not cursor:
                break
        else:
            raise QueryError('Codex 模型分页超出上限')
        if not models:
            raise QueryError('未解析到可用 Codex 模型')
        return models
    finally:
        channel.close()


def query_antigravity(cwd, timeout, env):
    binary = resolve_bin('RUNNER_AGY_BIN', '.local/bin/agy')
    if not os.path.isfile(binary) or not os.access(binary, os.X_OK):
        raise QueryError(f'未找到专用 Antigravity CLI：{binary}')
    code, output = run_command([binary, 'models'], cwd, timeout, env)
    if code != 0:
        raise QueryError(f'agy models 退出码 {code}')
    models = []
    seen = set()
    for line in output.splitlines():
        parts = line.split('\t', 1)
        mid = clean_text(parts[0], 128)
        if not valid_generic_model(mid) or mid in seen:
            continue
        seen.add(mid)
        name = clean_text(parts[1]) if len(parts) > 1 and clean_text(parts[1]) else mid
        models.append({'id': mid, 'name': name})
    if not models:
        raise QueryError('未解析到可用 Antigravity 模型')
    return models


def query_opencode(cwd, timeout, env):
    binary = resolve_bin('RUNNER_OPENCODE_BIN', '.local/tri-agent/agents/node_modules/.bin/opencode')
    if not os.path.isfile(binary) or not os.access(binary, os.X_OK):
        raise QueryError(f'未找到专用 OpenCode CLI：{binary}')
    code, output = run_command([binary, '--standalone', 'models'], cwd, timeout, env)
    if code != 0:
        raise QueryError(f'opencode models 退出码 {code}')
    models = []
    seen = set()
    trimmed = output.strip()
    if trimmed.startswith('{') or trimmed.startswith('['):
        try:
            parsed = json.loads(trimmed)
            items = parsed if isinstance(parsed, list) else parsed.get('models', [])
            for item in items:
                if not isinstance(item, dict):
                    continue
                mid = item.get('id') or item.get('name')
                if not valid_opencode_go_model(mid) or mid in seen:
                    continue
                seen.add(mid)
                name = clean_text(item.get('name')) or mid
                models.append({'id': mid, 'name': name})
        except ValueError:
            pass
    if not models:
        for raw_line in output.splitlines():
            mid = clean_text(raw_line, 256)
            if not mid or mid.startswith('#'):
                continue
            if not valid_opencode_go_model(mid) or mid in seen:
                continue
            seen.add(mid)
            models.append({'id': mid, 'name': mid})
    if not models:
        raise QueryError('未解析到可用的 opencode-go/ 模型')
    return models


QUERY_MAP = {
    'codex': query_codex,
    'antigravity': query_antigravity,
    'opencode': query_opencode,
}


def main(argv):
    target = argv[1] if len(argv) > 1 else 'all'
    if target == 'all':
        targets = list(PROVIDERS)
    elif target in QUERY_MAP:
        targets = [target]
    else:
        sys.stderr.write(f'未知查询目标：{target}（可选 all/codex/antigravity/opencode）\n')
        return 2

    try:
        timeout = float(os.environ.get('RUNNER_CATALOG_TIMEOUT', '25'))
        if timeout <= 0:
            timeout = 25.0
    except ValueError:
        timeout = 25.0

    env = clean_env()
    providers = {}
    with tempfile.TemporaryDirectory(prefix='ai-sota-model-catalog-') as cwd:
        for name in targets:
            try:
                models = QUERY_MAP[name](cwd, timeout, env)
                providers[name] = {'status': 'ok', 'models': models, 'error': ''}
            except (OSError, ValueError, QueryError, subprocess.SubprocessError) as exc:
                providers[name] = {'status': 'error', 'models': [], 'error': clean_text(str(exc), 160) or '查询失败'}

    sys.stdout.write(json.dumps({'providers': providers}, ensure_ascii=False) + '\n')
    return 0 if any(info['status'] == 'ok' for info in providers.values()) else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))

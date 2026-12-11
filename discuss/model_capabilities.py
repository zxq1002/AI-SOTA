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
RUNNER_TYPES = ('claude', 'codex', 'agy', 'opencode')
ROLES_V2 = ('host', 'primary-chair', 'skeptic', 'advisor', 'verifier', 'secondary-chair', 'final-review')
PROVIDERS = {'skeptic': 'codex', 'advisor': 'agy', 'verifier': 'claude',
             'secondary-chair': 'codex', 'final-review': 'codex'}
MODEL_RE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}\Z')
LIMIT = 1024 * 1024


class QueryFailed(Exception):
    pass


class Channel:
    def __init__(self, args, cwd, timeout=35, env=None):
        self.proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, start_new_session=True, env=env)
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


def command(args, cwd, timeout=35, env=None):
    channel = Channel(args, cwd, timeout, env=env)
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


def opencode_account(cwd, major=2):
    """读取 OpenCode CLI 已配置的集成与凭据方式（不读取凭据内容），用于账号/认证/计费面板。
    --standalone 仅用于 v2；v1 不支持该 flag，传入会直接失败。"""
    cmd = ['opencode'] + (['--standalone'] if major >= 2 else []) + ['auth', 'list', '--format', 'json']
    try:
        code, raw = command(cmd, cwd, timeout=30)
        if code != 0:
            return '', '', ''
        data = json.loads(raw)
    except Exception:
        return '', '', ''

    # 自适应解析：数组或字典（Record<string, AuthInfo> / 包装对象）
    items = []
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        for key in ('connections', 'providers', 'integrations', 'auth', 'data', 'items'):
            if isinstance(data.get(key), list):
                items = data[key]
                break
        else:
            # 兼容 Record<string, AuthInfo> 字典映射，如 {"opencode-go": {...}, "opencode": {...}}
            items = [{'id': k, **v} for k, v in data.items() if isinstance(v, dict)]

    names, methods, plans = [], [], []
    has_go = has_console = has_zhipu = False

    for item in items:
        if not isinstance(item, dict):
            continue
        iid = str(item.get('id') or item.get('provider') or item.get('name') or '')
        iid_low = iid.lower()

        # 若显式包含 connections 列表（包括空列表），依其判定；仅在无 connections 键时视作扁平单项
        if 'connections' in item and isinstance(item['connections'], list):
            conns = item['connections']
        else:
            conns = [item]

        for conn in conns:
            if not isinstance(conn, dict):
                continue
            # 仅当存在有效连接时才计入套餐，避免空 connections 的集成误报
            if iid_low == 'opencode-go':
                has_go = True
            elif iid_low in ('opencode', 'opencode-console'):
                has_console = True
            elif iid_low == 'zhipuai-coding-plan':
                # OpenCode 内置的 Zhipu AI Coding Plan 集成；按量计费的 zhipuai 不算订阅。
                has_zhipu = True

            # 显式账号字段优先；仅在其为空时才对通用 label 做集成名回退
            explicit = clean(conn.get('account') or conn.get('email') or conn.get('username'))
            raw_label = clean(conn.get('label'))
            item_name = clean(item.get('name') or iid)
            if explicit:
                label = explicit
            elif raw_label and raw_label.lower() in ('api key', 'key', 'token', 'credential', 'default') and item_name:
                label = item_name
            else:
                label = clean(raw_label or item_name or conn.get('name') or iid)
            if label:
                names.append(label)
            ctype = str(conn.get('type') or '').lower()
            cmethod = str(conn.get('method') or conn.get('authMethod') or '').lower()
            if ctype in ('credential', 'oauth') or cmethod == 'oauth':
                methods.append('OAuth（已保存）' if cmethod == 'oauth' or ctype == 'oauth' else 'API Key（已保存）')
            elif ctype in ('api', 'key') or cmethod in ('key', 'api', 'token'):
                methods.append('API Key（已保存）')
            elif ctype == 'env':
                env_name = clean(conn.get('name') or conn.get('env') or '')
                methods.append(f'环境变量 {env_name}' if env_name else '环境变量凭据')
            elif cmethod:
                methods.append(f'{clean(cmethod)}（已保存）')

    if not names:
        return '未登录或未配置（opencode auth list 无连接）', '', ''
    if has_go:
        plans.append('OpenCode Go 订阅（等级未提供）')
    if has_console:
        plans.append('OpenCode Console 按量计费')
    if has_zhipu:
        plans.append('GLM Coding Plan 订阅（等级未提供）')
    return (clean('、'.join(dict.fromkeys(names))), clean('、'.join(dict.fromkeys(methods))),
            clean('、'.join(plans)))


def _load_jsonc(path):
    """读取 OpenCode JSON/JSONC 配置；仅用于提取模型，忽略注释与尾逗号。"""
    try:
        text = path.read_text(encoding='utf-8')
    except (OSError, UnicodeError):
        return None
    out, i, quoted, escaped = [], 0, False, False
    while i < len(text):
        ch = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ''
        if quoted:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                quoted = False
            i += 1
            continue
        if ch == '"':
            quoted = True
            out.append(ch)
            i += 1
        elif ch == '/' and nxt == '/':
            while i < len(text) and text[i] != '\n':
                i += 1
        elif ch == '/' and nxt == '*':
            i += 2
            while i + 1 < len(text) and text[i:i + 2] != '*/':
                i += 1
            i = min(i + 2, len(text))
        else:
            out.append(ch)
            i += 1
    try:
        return json.loads(re.sub(r',\s*([}\]])', r'\1', ''.join(out)))
    except ValueError:
        return None


def _config_model(path):
    data = _load_jsonc(path)
    model = data.get('model') if isinstance(data, dict) else None
    if isinstance(model, str):
        spec = clean(model, 160)
        return spec if model_id(spec) else ''
    if isinstance(model, dict):
        provider = clean(model.get('providerID'), 80)
        mid = clean(model.get('model'), 80)
        if provider and model_id(mid):
            spec = mid if mid.startswith(provider + '/') else f'{provider}/{mid}'
            return spec if model_id(spec) else ''
    return ''


def opencode_config_model(cwd='', config_home=None):
    """显式配置的默认模型优先于状态文件最近选择；项目配置覆盖全局配置。"""
    base = Path(config_home) if config_home else (
        Path(os.environ['XDG_CONFIG_HOME']) if os.environ.get('XDG_CONFIG_HOME')
        else Path.home() / '.config')
    spec = ''
    for directory in (base / 'opencode', Path(cwd or '.') if cwd else None):
        if directory is None:
            continue
        for name in ('opencode.json', 'opencode.jsonc'):
            found = _config_model(directory / name)
            if found:
                spec = found
    env_path = os.environ.get('OPENCODE_CONFIG')
    if env_path:
        found = _config_model(Path(env_path))
        if found:
            spec = found
    return spec


def opencode_defaults(cwd='', major=2, state_home=None, config_home=None):
    """优先读取 OpenCode 显式默认模型，其次状态文件最近选择；只读模型标识，不读取凭据。"""
    spec = opencode_config_model(cwd, config_home) if major >= 2 else ''
    base = Path(state_home) if state_home else (
        Path(os.environ['XDG_STATE_HOME']) if os.environ.get('XDG_STATE_HOME')
        else Path.home() / '.local' / 'state')
    try:
        data = json.loads((base / 'opencode' / 'model.json').read_text(encoding='utf-8'))
    except (OSError, ValueError, UnicodeError):
        data = {}
    if not spec:
        recent = data.get('recent') if isinstance(data, dict) else None
        item = recent[0] if isinstance(recent, list) and recent else None
        if isinstance(item, dict):
            provider = clean(item.get('providerID'), 80)
            model = clean(item.get('modelID'), 80)
            if provider and model_id(model):
                spec = model if model.startswith(provider + '/') else f'{provider}/{model}'
                if not model_id(spec):
                    spec = ''
    if not spec:
        return '', None
    variants = data.get('variant') if isinstance(data, dict) else None
    effort = variants.get(spec) if isinstance(variants, dict) else None
    return spec, effort if effort in EFFORTS else None


def opencode_info(cwd):
    try:
        vcode, vraw = command(['opencode', '--version'], cwd, timeout=10)
        if vcode != 0:
            return {'status': 'unknown', 'catalogScope': 'unknown', 'models': []}
        # 核验已支持的 CLI 版本（v1.x 与 v2.x）
        m = re.search(r"(\d+)\.(\d+)(?:\.\d+)?", vraw)
        if not m or int(m.group(1)) not in (1, 2):
            return {'status': 'unknown', 'catalogScope': 'unknown', 'models': [], 'error': f'不支持的 OpenCode CLI 版本：{vraw.strip()}'}
        major = int(m.group(1))
    except Exception:
        return {'status': 'unknown', 'catalogScope': 'unknown', 'models': []}

    # 1. 独立采集模型目录（超时或非零退出绝不阻断后续账号采集）
    models = []
    try:
        cmd = ['opencode', '--standalone', 'models'] if major >= 2 else ['opencode', 'models', '--format', 'json']
        code, raw = command(cmd, cwd, timeout=30)
        if code != 0 and major == 1:
            code, raw = command(['opencode', 'models'], cwd, timeout=30)
        if code == 0:
            trimmed = raw.strip()
            if trimmed.startswith('{') or trimmed.startswith('['):
                try:
                    parsed = json.loads(trimmed)
                    items = parsed if isinstance(parsed, list) else parsed.get('models', [])
                    for item in items:
                        if isinstance(item, dict):
                            mid = item.get('id') or item.get('name')
                            if model_id(mid):
                                efforts = [e for e in item.get('variants', item.get('efforts', [])) if e in EFFORTS]
                                models.append({'id': mid, 'name': clean(item.get('name') or mid), 'efforts': efforts})
                except ValueError:
                    pass
            if not models:
                # 逐行文本格式解析（过滤 ANSI 颜色字符，支持真实 CLI v2 接口）
                for raw_line in raw.splitlines():
                    mid = re.sub(r'\x1b\[[0-9;]*[a-zA-Z]', '', raw_line).strip()
                    if mid and not mid.startswith('#') and model_id(mid):
                        models.append({'id': mid, 'name': clean(mid), 'efforts': []})
    except Exception:
        models = []

    # 2. 独立采集账号与认证信息（解耦，绝不因模型目录失败而短路跳过）
    account, auth, plan = opencode_account(cwd, major=major)

    if not account:
        # 账号采集失败（超时/非 0 退出/JSON 无效）：认证状态未知，不能报 ok
        status = 'unknown'
    elif '未登录' in account:
        status = 'unauthenticated'
    else:
        status = 'ok'
    default_model, default_effort = opencode_defaults(cwd, major=major)
    return {'status': status, 'account': account, 'auth': auth, 'plan': plan,
            'catalogScope': 'client', 'models': models,
            'defaultModel': default_model, 'defaultEffort': default_effort}


def inventory(cwd):
    providers = {}
    readers = [('claude', claude_info), ('codex', codex_info), ('agy', agy_info), ('opencode', opencode_info)]
    for provider, read in readers:
        try:
            providers[provider] = read(cwd)
        except (OSError, ValueError, TypeError, KeyError, QueryFailed, subprocess.SubprocessError):
            providers[provider] = {'status': 'unknown', 'catalogScope': 'unknown', 'models': []}
    return {'providers': providers}


def load_route_secret(credential_ref, route_id=""):
    """从 0600 凭据文件、CREDENTIALS_DIRECTORY 或 ROUTE_SECRET_<REF> 环境变量读取路由长期凭据。"""
    refs = [r for r in (credential_ref, route_id) if r]
    if not refs:
        return ""
    cred_dir = os.environ.get("CREDENTIALS_DIRECTORY")
    if cred_dir:
        for r in refs:
            f = Path(cred_dir) / r
            if f.is_file():
                return f.read_text(encoding="utf-8").strip()
    for env_name in ("CLAUDE_ROUTES_SECRETS_FILE", "WORKER_ROUTE_CREDENTIALS_FILE"):
        secret_file = os.environ.get(env_name, "/etc/ai-sota-routes.secrets.json" if env_name == "CLAUDE_ROUTES_SECRETS_FILE" else "")
        if not secret_file:
            continue
        sp = Path(secret_file)
        if sp.is_file():
            try:
                st = sp.stat()
                if st.st_uid == os.geteuid() and (st.st_mode & 0o077 == 0):
                    secrets_data = json.loads(sp.read_text(encoding="utf-8"))
                    if isinstance(secrets_data, dict):
                        for r in refs:
                            if r in secrets_data:
                                val = secrets_data[r]
                                if isinstance(val, dict):
                                    s = val.get("secret") or val.get("apiKey") or ""
                                    if s:
                                        return str(s).strip()
                                elif val:
                                    return str(val).strip()
            except Exception:
                pass
    for r in refs:
        env_key = f"ROUTE_SECRET_{re.sub(r'[^A-Za-z0-9_]', '_', r.upper())}"
        if os.environ.get(env_key):
            return os.environ[env_key].strip()
    if "cred-anthropic-direct" in refs and os.environ.get("ANTHROPIC_API_KEY"):
        return os.environ["ANTHROPIC_API_KEY"].strip()
    if ("cred-opencode-compat" in refs or "route-opencode-compat" in refs) and os.environ.get("OPENCODE_API_KEY"):
        return os.environ["OPENCODE_API_KEY"].strip()
    if ("cred-deepseek-compat" in refs or "route-deepseek-compat" in refs) and os.environ.get("DEEPSEEK_API_KEY"):
        return os.environ["DEEPSEEK_API_KEY"].strip()
    return ""


_ACTIVE_PROBE_CONTEXT = {"probe_proxy": None, "extra_routes": None}


def load_route_credentials(route_id=None, extra_routes=None):
    """读取受控路由配置及长期凭据：优先读取 WORKER_ROUTE_CREDENTIALS_FILE / CLAUDE_ROUTES_FILE 与系统/默认路径，并补齐密钥。"""
    candidates = []
    for env_var in ("WORKER_ROUTE_CREDENTIALS_FILE", "CLAUDE_ROUTES_FILE"):
        val = os.environ.get(env_var)
        if val and os.path.isfile(val):
            candidates.append(Path(val))
    candidates.extend([
        Path("/etc/ai-sota-routes.json"),
        Path(__file__).resolve().parent / "claude-routes.default.json",
    ])
    routes = []
    if "CLAUDE_ROUTES_JSON" in os.environ:
        raw_val = os.environ["CLAUDE_ROUTES_JSON"]
        valid_schema = False
        try:
            raw_data = json.loads(raw_val)
            if isinstance(raw_data, dict) and isinstance(raw_data.get("routes"), list):
                valid_schema = True
                for r in raw_data["routes"]:
                    if isinstance(r, dict) and r.get("id") and not any(x.get("id") == r.get("id") for x in routes):
                        item = dict(r)
                        if not item.get("secret") and not item.get("apiKey"):
                            sec = load_route_secret(item.get("credentialRef", ""), item.get("id", ""))
                            if sec:
                                item["secret"] = sec
                        routes.append(item)
        except Exception:
            pass
        if not valid_schema:
            sys.stderr.write("警告：环境变量 CLAUDE_ROUTES_JSON 格式错误，必须为包含 routes 列表的 JSON 对象\n")
            return None if route_id else []
        if route_id:
            return next((r for r in routes if r.get("id") == route_id), None)
        return routes
    extra_list = extra_routes if isinstance(extra_routes, list) else (_ACTIVE_PROBE_CONTEXT.get("extra_routes") or [])
    for r in extra_list:
        if isinstance(r, dict) and r.get("id") and not any(x.get("id") == r.get("id") for x in routes):
            item = dict(r)
            if not item.get("secret") and not item.get("apiKey"):
                sec = load_route_secret(item.get("credentialRef", ""), item.get("id", ""))
                if sec:
                    item["secret"] = sec
            routes.append(item)
    for p in candidates:
        if p.is_file():
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
                r_list = data.get("routes", []) if isinstance(data, dict) else data if isinstance(data, list) else []
                for r in r_list:
                    if isinstance(r, dict) and r.get("id") and not any(x.get("id") == r.get("id") for x in routes):
                        item = dict(r)
                        if not item.get("secret") and not item.get("apiKey"):
                            sec = load_route_secret(item.get("credentialRef", ""), item.get("id", ""))
                            if sec:
                                item["secret"] = sec
                        routes.append(item)
            except Exception:
                pass
    if route_id:
        return next((r for r in routes if r.get("id") == route_id), None)
    return routes


def probe(provider, model, effort, cwd, upstream_provider=None, route_id=None, probe_proxy=None, extra_routes=None):
    prompt = 'Reply with exactly MODEL_OK. Do not use tools or read or write files.'
    probe_env = None
    if provider == 'claude':
        target_model = model
        if route_id and route_id not in ('native', 'route-anthropic-native'):
            eff_proxy = probe_proxy if isinstance(probe_proxy, dict) else _ACTIVE_PROBE_CONTEXT.get("probe_proxy")
            proxy_base = eff_proxy.get("baseUrl") if isinstance(eff_proxy, dict) else None
            proxy_tokens = (eff_proxy.get("routeTokens") or eff_proxy.get("tokens")) if isinstance(eff_proxy, dict) else None
            proxy_token = proxy_tokens.get(route_id) if isinstance(proxy_tokens, dict) else None
            if proxy_base and proxy_token:
                probe_env = os.environ.copy()
                probe_env["ANTHROPIC_BASE_URL"] = str(proxy_base).strip()
                probe_env["ANTHROPIC_API_KEY"] = str(proxy_token).strip()
            else:
                route = load_route_credentials(route_id, extra_routes=extra_routes)
                if not route or not route.get("endpoint"):
                    return {'status': 'failed', 'method': 'probe', 'reason': 'unauthenticated'}
                api_key = route.get("secret") or route.get("apiKey") or load_route_secret(route.get("credentialRef", ""), route.get("id", ""))
                if not api_key:
                    return {'status': 'failed', 'method': 'probe', 'reason': 'unauthenticated'}
                probe_env = os.environ.copy()
                probe_env["ANTHROPIC_BASE_URL"] = route["endpoint"]
                probe_env["ANTHROPIC_API_KEY"] = api_key
                probe_env["ANTHROPIC_AUTH_TOKEN"] = api_key
                models_map = route.get("models") or {}
                if model in models_map and isinstance(models_map[model], dict):
                    target_model = models_map[model].get("upstreamModel") or model
                elif "*" in models_map and isinstance(models_map["*"], dict):
                    target_model = models_map["*"].get("upstreamModel") or model
                    if target_model == "*":
                        target_model = model
        args = ['claude', '--safe-mode', '--print', prompt, '--model', target_model]
        if effort:
            args.extend(['--effort', effort])
        args.extend(['--tools', '', '--output-format', 'json', '--no-session-persistence'])
    elif provider == 'codex':
        args = ['codex', 'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
                '--model', model]
        if effort:
            args.extend(['-c', f'model_reasoning_effort="{effort}"'])
        args.extend(['-c', 'web_search="disabled"', prompt])
    elif provider == 'agy':
        args = ['agy', '--sandbox', '--mode', 'plan', '--disable-slash-commands', '--print-timeout', '60s',
                '--model', model]
        if effort:
            args.extend(['--effort', effort])
        args.extend(['--output-format', 'json', '--print', prompt])
    elif provider == 'opencode':
        if upstream_provider and not model.startswith(f"{upstream_provider}/"):
            model_spec = f"{upstream_provider}/{model}"
        else:
            model_spec = model

        # 检查 OpenCode 主版本（支持 v1 与 v2 分支）：
        # v1 语法：opencode run --format json --variant <effort> --model <spec> <prompt>
        # v2 语法：opencode run --format json --model <spec>#<effort> <prompt>
        major = 2
        try:
            vcode, vraw = command(['opencode', '--version'], cwd, timeout=5)
            if vcode == 0:
                m = re.search(r"(\d+)\.(\d+)(?:\.\d+)?", vraw)
                if m:
                    major = int(m.group(1))
        except Exception:
            pass

        args = ['opencode', 'run', '--format', 'json']
        if major == 1:
            if effort:
                args.extend(['--variant', effort])
            args.extend(['--model', model_spec, prompt])
        else:
            if effort:
                model_spec = f"{model_spec}#{effort}"
            args.extend(['--model', model_spec, prompt])
    else:
        return {'status': 'failed', 'method': 'probe', 'reason': 'unavailable'}

    try:
        code, output = command(args, cwd, timeout=75, env=probe_env)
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
        elif provider == 'opencode':
            # 上游 v1.2.0 run.ts:455 标准文本事件：{type: "text", part: {type: "text", text: "MODEL_OK"}}
            if event.get('type') == 'text' and isinstance(event.get('part'), dict):
                part_text = event['part'].get('text')
                if isinstance(part_text, str):
                    messages.append(part_text)
            elif event.get('type') in ('message', 'response', 'content') and isinstance(event.get('content'), str):
                messages.append(event['content'])
            elif event.get('type') == 'item.completed' and isinstance(event.get('item', {}).get('text'), str):
                messages.append(event['item']['text'])
            elif isinstance(event.get('response'), str):
                messages.append(event['response'])
            elif isinstance(event.get('text'), str):
                messages.append(event['text'])
            elif event.get('type') == 'assistant' and isinstance(event.get('message', {}).get('content'), list):
                for part in event['message']['content']:
                    if isinstance(part, dict) and part.get('text'):
                        messages.append(part['text'])

    passed = bool(messages) and any(isinstance(m, str) and m.strip() == 'MODEL_OK' for m in messages)
    return {'status': 'passed' if passed else 'failed', 'method': 'probe', 'reason': 'ok' if passed else 'unavailable'}


def validate(config, info, cwd):
    if not isinstance(config, dict):
        raise ValueError('配置结构无效')

    proto = config.get('protocol')
    if proto == 2:
        _ACTIVE_PROBE_CONTEXT["probe_proxy"] = config.get("_probeProxy") if isinstance(config.get("_probeProxy"), dict) else None
        _ACTIVE_PROBE_CONTEXT["extra_routes"] = config.get("routes") if isinstance(config.get("routes"), list) else None
        try:
            bindings = config.get('bindings')
            if not isinstance(bindings, dict):
                raise ValueError('bindings 缺失或无效')
            council = config.get('council')
            if not isinstance(council, dict) or not isinstance(council.get('seats'), list):
                raise ValueError('council 结构无效')
            seats_by_id = {s.get('id'): s for s in council['seats'] if isinstance(s, dict)}

            results, cache = [], {}
            for role in ROLES_V2:
                if role == 'host':
                    b_ref = config.get('host', {}).get('bindingRef') if isinstance(config.get('host'), dict) else None
                elif role == 'final-review':
                    b_ref = config.get('finalReview', {}).get('bindingRef') if isinstance(config.get('finalReview'), dict) else None
                else:
                    b_ref = seats_by_id.get(role, {}).get('bindingRef')

                if not b_ref or b_ref not in bindings:
                    raise ValueError(f'角色 {role} 缺少有效绑定')
                b = bindings[b_ref]
                if not isinstance(b, dict):
                    raise ValueError(f'角色 {role} 绑定内容无效')
                runner = b.get('runnerType')
                model = b.get('modelId')
                effort = b.get('effort')
                u_vals = [str(b.get(k)).strip() for k in ('upstreamProviderId', 'upstream')
                          if b.get(k) not in (None, '') and str(b.get(k)).strip()]
                if len(set(u_vals)) > 1:
                    raise ValueError(f'角色 {role} 的 upstreamProviderId 与 upstream 冲突')
                upstream = u_vals[0] if u_vals else None

                if runner not in RUNNER_TYPES:
                    raise ValueError(f'未支持的 runnerType: {runner}')
                if not model_id(model):
                    raise ValueError(f'模型 ID 无效: {model}')
                if effort is not None and effort not in EFFORTS:
                    raise ValueError(f'思考强度无效: {effort}')

                p = info.get('providers', {}).get(runner, {})
                match = next((m for m in p.get('models', []) if m.get('id') == model), None)
                is_compat_claude = (runner == 'claude' and (
                    (b.get('routeId') and b.get('routeId') not in ('native', 'route-anthropic-native'))
                    or bool(os.environ.get('ANTHROPIC_BASE_URL'))
                ))
                if (not config.get('_seatIsolation') and role in seats_by_id and runner == 'claude'
                        and b.get('routeId') not in (None, '', 'native', 'route-anthropic-native')):
                    result = {'status': 'failed', 'method': 'probe', 'reason': 'seat-isolation-unavailable'}
                elif p.get('status') == 'unauthenticated' and not is_compat_claude:
                    result = {'status': 'failed', 'method': 'list', 'reason': 'unauthenticated'}
                elif p.get('catalogScope') == 'account' and p.get('status') == 'ok' and not match and not is_compat_claude:
                    result = {'status': 'failed', 'method': 'list', 'reason': 'not-listed'}
                elif match and match.get('efforts') and effort and effort not in match['efforts']:
                    result = {'status': 'failed', 'method': 'list', 'reason': 'unsupported-effort'}
                elif match and (not effort or effort in match.get('efforts', [])) and p.get('status') == 'ok' and p.get('catalogScope') == 'account' and not is_compat_claude:
                    result = {'status': 'passed', 'method': 'list', 'reason': 'ok'}
                else:
                    route_id = b.get('routeId') if runner == 'claude' else None
                    key = (runner, model, effort, upstream, route_id)
                    if key not in cache:
                        if route_id is not None:
                            cache[key] = probe(runner, model, effort, cwd, upstream_provider=upstream, route_id=route_id)
                        else:
                            cache[key] = probe(runner, model, effort, cwd, upstream_provider=upstream)
                    result = cache[key]
                results.append({'id': role, **result})
            return results
        finally:
            _ACTIVE_PROBE_CONTEXT["probe_proxy"] = None
            _ACTIVE_PROBE_CONTEXT["extra_routes"] = None

    if proto == 1:
        rows = config.get('rows')
        if not isinstance(rows, list) or len(rows) != 6:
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

    raise ValueError('不支持的协议版本')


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

// OAuth 多资源核心：客户端注册表、回调信任、PKCE 授权码、令牌签发/轮换/吊销、维护与元数据。
// 由简报（/mcp/briefings）与报告（/mcp/reports）两个资源实例组合；资源差异经 opts 注入：
//   resourcePath / businessScopes / grants·codes·tokens 三表 / 令牌前缀 / 审计前缀 / consent 与 identity 钩子。
// 共享面（不随资源变化）：briefing_oauth_clients 客户端注册表、可信回调与待确认回调（同一 meta 键）、
// 签发与轮换算法、限流与窗口语义。不持久化明文令牌或客户端密钥。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { clientKey } from '../lib/auth.js';

const DAY = 86400000;
const digest = (value) => createHash('sha256').update(value).digest('hex');

// 共享客户端注册表与回调信任的存储键：两个资源实例读写同一份配置
const TRUSTED_REDIRECTS_KEY = 'briefing_oauth_trusted_redirects';
const CANDIDATE_KEY = 'briefing_oauth_callback_candidates';

// 待确认回调的页面表单键：只需在最多 20 个候选地址间稳定、低碰撞，不是安全摘要。
// 使用八路 32 位 FNV-1a 拼成 64 位十六进制键（保持原 64 字符格式），避免把配置元数据误当作敏感口令做密码哈希。
export const callbackCandidateKey = (uri) => {
  const text = `callback-candidate:${uri}`;
  const lanes = [
    [0x811c9dc5, 0x01000193],
    [0x9e3779b9, 0x85ebca6b],
    [0x85ebca6b, 0xc2b2ae35],
    [0xc2b2ae35, 0x27d4eb2f],
    [0x165667b1, 0x9e3779b1],
    [0x27d4eb2f, 0x85ebca77],
    [0x7f4a7c15, 0xc2b2ae3d],
    [0x94d049bb, 0x27d4eb2d],
  ];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    for (const lane of lanes) lane[0] = Math.imul(lane[0] ^ code, lane[1]) >>> 0;
  }
  return lanes.map(([value]) => value.toString(16).padStart(8, '0')).join('');
};
const random = (prefix = '') => prefix + randomBytes(32).toString('base64url');
const equal = (a, b) => (a && b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)));

export class OAuthError extends Error {
  constructor(error, error_description, status = 400, extra = {}) {
    super(error_description);
    Object.assign(this, { error, error_description, status, ...extra });
  }
}
const fail = (error, description, status) => {
  throw new OAuthError(error, description, status);
};

function string(value, name, max = 2048) {
  if (typeof value !== 'string' || !value || value.length > max) fail('invalid_request', `Invalid ${name}`);
  return value;
}
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_request', 'Object required');
  return value;
}

/**
 * 组合一个资源实例的 OAuth 服务。
 * 资源侧必填钩子：
 *   validateGrant(grant, time) —— 授权行有效性（含共享 clients 表禁用检查）
 *   readAccess(tokenHash, time) —— 访问令牌 → { token, grant, scopes } | null
 * 资源侧可选钩子：
 *   preConsent(body) —— 同意页提交的形状校验（事务外，可 fail）
 *   consentExtras({ item, body }) —— 事务内的语义校验，返回额外授权列与审计明细
 *   identityExtras(grant) —— 身份附加字段与资源内主体校验：{ fields, check({ subject }) }
 *   listGrants —— 后台连接列表的 SQL 与行装饰（缺省为基础查询）
 */
export function createResourceOAuth(
  db,
  {
    publicUrl,
    store,
    clock = Date.now,
    notify,
    resourcePath,
    businessScopes,
    defaultBusinessScopes = null,
    validateScopeCombination = null,
    grantsTable,
    codesTable,
    tokensTable,
    tokenPrefixes = { access: 'bsa_', refresh: 'bsr_' },
    grantPrefix = 'bsg_',
    clientPrefix = 'bsc_',
    auditPrefix,
    consentPath,
    legacyRedirectPaths = [],
    maxUnauthorizedClients = 20,
    maxPending = 100,
    maxPendingPerClient = 10,
    validateGrant,
    readAccess,
    preConsent,
    consentExtras,
    identityExtras,
    listGrants,
    clientDisabledHook, // 共享客户端被停用（如撤销回调信任）时扇出到其余资源实例
  } = {},
) {
  const ALL_SCOPES = [...businessScopes, 'offline_access'];
  const DEFAULT_BUSINESS_SCOPES = Array.isArray(defaultBusinessScopes) && defaultBusinessScopes.length
    ? defaultBusinessScopes : businessScopes;
  const configuredOrigin = trustedSiteOrigin(publicUrl);
  const issuer = configuredOrigin && new URL(configuredOrigin).protocol === 'https:' ? configuredOrigin : '';
  const enabled = !!issuer;
  const resource = issuer ? `${issuer}${resourcePath}` : '';
  const metadataUrl = issuer ? `${issuer}/.well-known/oauth-protected-resource${resourcePath}` : '';
  const pending = new Map();
  const rate = new Map();
  let registrationUntil = 0; // A restart closes the registration window.
  let maintenanceRun = null;
  const now = () => Number(clock());
  // 审计动作全前缀化：简报实例传入 'briefing.oauth' 时输出与历史完全一致；报告实例为 'report.oauth.*'
  const audit = (action, target, detail = {}, actor = 'admin') =>
    store?.audit?.(actor, `${auditPrefix}.${action}`, target, detail);
  const requireEnabled = () => {
    if (!enabled) fail('temporarily_unavailable', 'OAuth requires HTTPS PUBLIC_URL', 503);
  };

  function scopes(value, { offline = true } = {}) {
    if (typeof value !== 'string' || !value || value.length > 256 || /[\x00-\x1f\x7f]/.test(value))
      fail('invalid_scope', 'Unsupported scope');
    const values = value.split(' ');
    if (
      values.some((s) => !(offline ? ALL_SCOPES : businessScopes).includes(s)) ||
      !values.some((s) => businessScopes.includes(s))
    )
      fail('invalid_scope', 'Unsupported scope');
    return ALL_SCOPES.filter((s) => values.includes(s));
  }
  function combinationError(values) {
    if (typeof validateScopeCombination !== 'function') return null;
    const result = validateScopeCombination(Array.isArray(values) ? [...values] : []);
    return typeof result === 'string' && result ? result : null;
  }
  function limit(bucket, key, max, windowMs) {
    const time = now();
    for (const [id, item] of rate) if (item.until <= time) rate.delete(id);
    const id = `${bucket}:${key}`;
    let item = rate.get(id);
    if (!item) {
      if (rate.size >= 4096) fail('temporarily_unavailable', 'Request rate exceeded', 429);
      item = { count: 0, until: time + windowMs };
      rate.set(id, item);
    }
    if (++item.count > max) fail('temporarily_unavailable', 'Request rate exceeded', 429);
  }
  function anonymousLimit(bucket, ip, perIp, global, windowMs = 60000) {
    limit(`${bucket}:global`, '*', global, windowMs);
    limit(bucket, clientKey(ip || 'unknown'), perIp, windowMs);
  }
  function target(value) {
    requireEnabled();
    if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\x7f\\]/.test(value)) {
      fail('invalid_target', `Use resource ${resource}`);
    }
    // 只规范化协议和主机大小写，不对路径和端口进行宽松归并。
    const parts = /^([A-Za-z]+):\/\/([^/?#]+)(.*)$/.exec(value);
    if (
      !parts ||
      parts[1].toLowerCase() !== 'https' ||
      parts[2].toLowerCase() !== new URL(issuer).host ||
      parts[3] !== resourcePath
    ) {
      fail('invalid_target', `Use resource ${resource}`);
    }
    return resource;
  }
  function redirect(value) {
    string(value, 'redirect_uri');
    if (/[\\\s*]/.test(value)) fail('invalid_redirect_uri', 'Unsupported redirect URI');
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      fail('invalid_redirect_uri', 'Unsupported redirect URI');
    }
    const rawParts = /^[A-Za-z]+:\/\/[^/?#]+(.*)$/.exec(value);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      rawParts?.[1] !== parsed.pathname + parsed.search ||
      ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'].some((key) => parsed.searchParams.has(key))
    ) {
      fail('invalid_redirect_uri', 'Unsupported redirect URI');
    }
    // 保留注册时的准确值，用于授权与令牌兑换的精确比较。
    return value;
  }
  // ChatGPT 在授权服务器支持 RFC 9207 iss 时使用固定回调，否则使用按连接区分的回调。
  function presetRedirect(value) {
    const url = new URL(value);
    return (
      url.hostname === 'chatgpt.com' &&
      !url.port &&
      !url.search &&
      (url.pathname === '/connector_platform_oauth_redirect' ||
        /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(url.pathname) ||
        legacyRedirectPaths.includes(url.pathname))
    );
  }
  function trustedRedirects() {
    const saved = db.getMeta(TRUSTED_REDIRECTS_KEY);
    if (saved === null) return { revision: 0, uris: [] };
    try {
      const result = JSON.parse(saved);
      if (
        !Number.isSafeInteger(result.revision) ||
        result.revision < 1 ||
        !Array.isArray(result.uris) ||
        result.uris.length > 20
      )
        throw new Error();
      result.uris.forEach(redirect);
      return result;
    } catch {
      fail('temporarily_unavailable', 'Trusted callback configuration is unavailable', 503);
    }
  }
  function requireTrustedRedirect(value) {
    redirect(value);
    if (!presetRedirect(value) && !trustedRedirects().uris.includes(value))
      fail('invalid_redirect_uri', 'Register this exact HTTPS callback with an administrator first');
    return value;
  }
  function setTrustedRedirects(uris, revision, actor = 'admin') {
    requireEnabled();
    if (!Array.isArray(uris) || uris.length > 20) fail('invalid_request', '最多登记 20 个精确 HTTPS 回调地址');
    const values = [...new Set(uris.map(redirect))];
    return db.tx(() => {
      const current = trustedRedirects();
      if (!Number.isSafeInteger(revision) || current.revision !== revision)
        fail('invalid_request', '回调配置已变更，请刷新后重试', 409);
      const removed = current.uris.filter((uri) => !values.includes(uri) && !presetRedirect(uri));
      const next = { revision: current.revision + 1, uris: values };
      db.setMeta(TRUSTED_REDIRECTS_KEY, JSON.stringify(next));
      // 撤销信任同时停用相关客户端，避免已有授权绕过新规则。
      // 共享客户端注册表：本实例只吊销自己的授权，其余资源实例经 clientDisabledHook 扇出。
      for (const row of db.all('SELECT client_id,redirect_uris FROM briefing_oauth_clients')) {
        if (JSON.parse(row.redirect_uris).some((uri) => removed.includes(uri))) {
          setClientEnabled(row.client_id, false, actor);
          clientDisabledHook?.(row.client_id, actor);
        }
      }
      audit('callbacks.update', '', { count: values.length, removed: removed.length }, actor);
      return next;
    });
  }
  // 待确认回调：注册窗口开启期间，因回调未登记被拒的地址留存 24 小时，供管理员核对后一键信任。
  // 只在管理员开启的 15 分钟窗口内记录（窗口外请求在此之前已被拒绝），条数受限，信任须经 TOTP。
  const CANDIDATE_TTL = 24 * 3600000;
  const CANDIDATE_MAX = 20;
  function readCandidates() {
    try {
      const list = JSON.parse(db.getMeta(CANDIDATE_KEY) || '[]');
      return Array.isArray(list) ? list.filter((c) => c && typeof c.uri === 'string' && Number.isFinite(c.lastSeen)) : [];
    } catch {
      return [];
    }
  }
  function callbackCandidates() {
    const trusted = trustedRedirects().uris;
    return readCandidates()
      .filter((c) => c.lastSeen > now() - CANDIDATE_TTL && !trusted.includes(c.uri))
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }
  function saveCandidates(list) {
    db.setMeta(CANDIDATE_KEY, JSON.stringify(list.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, CANDIDATE_MAX)));
  }
  function recordCandidates(uris, clientName) {
    const name = typeof clientName === 'string' ? clientName.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
    const list = callbackCandidates();
    for (const uri of uris) {
      const found = list.find((c) => c.uri === uri);
      if (found) Object.assign(found, { lastSeen: now(), count: Math.min((found.count || 1) + 1, 9999), clientName: name || found.clientName });
      else list.push({ uri, clientName: name, firstSeen: now(), lastSeen: now(), count: 1 });
    }
    saveCandidates(list);
  }
  // 一次处理多条待确认回调（如 Gemini 一次注册 6 个），信任只需一个验证码；任一条已失效则整体不处理
  function candidateList(uris) {
    const list = [...new Set(Array.isArray(uris) ? uris : [uris])];
    if (!list.length || list.length > CANDIDATE_MAX || list.some((uri) => typeof uri !== 'string'))
      fail('invalid_request', '请选择要处理的待确认回调');
    return list;
  }
  // 摘要换回地址：只认当前列出的待确认回调，任一个不认识即整体拒绝
  function candidateUris(keys) {
    const list = candidateList(keys);
    const byKey = new Map(callbackCandidates().map((c) => [callbackCandidateKey(c.uri), c.uri]));
    if (list.some((key) => !byKey.has(key))) fail('invalid_request', '待确认回调不存在或已过期，请刷新后重试', 404);
    return list.map((key) => byKey.get(key));
  }
  function trustCandidates(uris, revision, actor = 'admin') {
    requireEnabled();
    const list = candidateList(uris);
    const pendingList = callbackCandidates().map((c) => c.uri);
    if (list.some((uri) => !pendingList.includes(uri))) fail('invalid_request', '待确认回调不存在或已过期，请刷新后重试', 404);
    const next = setTrustedRedirects([...trustedRedirects().uris, ...list], revision, actor);
    saveCandidates(readCandidates().filter((c) => !list.includes(c.uri)));
    for (const uri of list) audit('callbacks.trust_candidate', '', { redirectUri: uri }, actor);
    return next;
  }
  function dismissCandidates(uris, actor = 'admin') {
    const list = candidateList(uris);
    const saved = readCandidates();
    if (list.some((uri) => !saved.some((c) => c.uri === uri))) fail('invalid_request', '待确认回调不存在或已过期，请刷新后重试', 404);
    saveCandidates(saved.filter((c) => !list.includes(c.uri)));
    for (const uri of list) audit('callbacks.dismiss_candidate', '', { redirectUri: uri }, actor);
  }
  const trustCandidate = (uri, revision, actor) => trustCandidates([uri], revision, actor);
  const dismissCandidate = (uri, actor) => dismissCandidates([uri], actor);
  function client(id) {
    string(id, 'client_id', 256);
    const row = db.get('SELECT * FROM briefing_oauth_clients WHERE client_id=:id', { id });
    if (!row || row.disabled_at !== null) fail('invalid_client', 'Unknown or disabled client', 401);
    return row;
  }
  function checkRedirect(row, value) {
    redirect(value);
    if (!JSON.parse(row.redirect_uris).includes(value)) fail('invalid_request', 'Unregistered redirect URI');
    return value;
  }
  function registrationWindow() {
    return { open: enabled && registrationUntil > now(), expiresAt: registrationUntil || null };
  }
  function openRegistration(actor = 'admin') {
    requireEnabled();
    registrationUntil = now() + 15 * 60000;
    audit('registration.open', '', { expiresAt: registrationUntil }, actor);
    return registrationWindow();
  }
  function closeRegistration(actor = 'admin') {
    registrationUntil = 0;
    audit('registration.close', '', {}, actor);
  }
  function cleanUnregistered(actor = 'system') {
    const rows = db.all(
      'SELECT client_id FROM briefing_oauth_clients WHERE first_authorized_at IS NULL AND created_at<=:cutoff',
      { cutoff: now() - 3600000 },
    );
    for (const row of rows) {
      db.run('DELETE FROM briefing_oauth_clients WHERE client_id=:id AND first_authorized_at IS NULL', {
        id: row.client_id,
      });
      for (const [id, request] of pending) if (request.clientId === row.client_id) pending.delete(id);
      audit('client.cleanup', row.client_id, { reason: 'never_authorized_one_hour' }, actor);
    }
    return rows.length;
  }
  function register(input, { ip } = {}) {
    requireEnabled();
    anonymousLimit('register', ip, 10, 100, 3600000);
    if (!registrationWindow().open) fail('temporarily_unavailable', 'Registration window is closed', 403);
    const body = object(input);
    const authMethod =
      body.token_endpoint_auth_method === undefined ? 'client_secret_basic' : body.token_endpoint_auth_method;
    if (!['none', 'client_secret_basic'].includes(authMethod) || body.client_secret !== undefined)
      fail('invalid_client_metadata', 'Use none or client_secret_basic; client secrets are server-generated');
    const clientSecret = authMethod === 'client_secret_basic' ? random('bss_') : null;
    const grants = body.grant_types ?? ['authorization_code', 'refresh_token'];
    if (
      !Array.isArray(grants) ||
      !grants.includes('authorization_code') ||
      grants.some((v) => !['authorization_code', 'refresh_token'].includes(v))
    )
      fail('invalid_client_metadata', 'Unsupported grant type');
    const responses = body.response_types ?? ['code'];
    if (!Array.isArray(responses) || responses.length !== 1 || responses[0] !== 'code')
      fail('invalid_client_metadata', 'Only code responses are supported');
    // Gemini 按 3 个回调域名 × 2 种路径一次提交 6 个回调，留出余量
    if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length || body.redirect_uris.length > 10)
      fail('invalid_client_metadata', 'Invalid redirect URIs');
    // 格式合规但未登记的回调记为待确认，再按原规则拒绝；客户端在管理员信任后重试即可
    const untrusted = body.redirect_uris.filter((uri) => {
      try {
        redirect(uri);
      } catch {
        return false;
      }
      return uri.length <= 2048 && !presetRedirect(uri) && !trustedRedirects().uris.includes(uri);
    });
    if (untrusted.length) recordCandidates([...new Set(untrusted)], body.client_name);
    const redirects = [...new Set(body.redirect_uris.map(requireTrustedRedirect))];
    const name =
      body.client_name === undefined ? '未提供名称的客户端' : string(body.client_name, 'client_name', 200).trim();
    if (!name) fail('invalid_client_metadata', 'Invalid client name');
    const id = db.tx(() => {
      redirects.forEach(requireTrustedRedirect);
      cleanUnregistered();
      if (
        db.get('SELECT COUNT(*) AS n FROM briefing_oauth_clients WHERE first_authorized_at IS NULL').n >=
        maxUnauthorizedClients
      )
        fail('temporarily_unavailable', 'Unapproved client capacity reached', 429);
      const id = random(clientPrefix);
      db.run(
        'INSERT INTO briefing_oauth_clients(client_id,client_name,redirect_uris,created_at,token_endpoint_auth_method,client_secret_hash) VALUES(:id,:name,:redirects,:time,:method,:secret)',
        {
          id,
          name,
          redirects: JSON.stringify(redirects),
          time: now(),
          method: authMethod,
          secret: clientSecret ? digest(clientSecret) : null,
        },
      );
      return id;
    });
    audit('client.register', id, { authMethod, redirectUris: redirects });
    return {
      client_id: id,
      client_id_issued_at: Math.floor(now() / 1000),
      client_name: name,
      redirect_uris: redirects,
      token_endpoint_auth_method: authMethod,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      grant_types: grants,
      response_types: ['code'],
    };
  }
  function purgePending() {
    for (const [id, request] of pending) if (request.expiresAt <= now()) pending.delete(id);
  }
  function authorize(input, { ip, queryBytes = 0 } = {}) {
    requireEnabled();
    anonymousLimit('authorize', ip, 30, 120);
    if (queryBytes > 8192) fail('invalid_request', 'Authorization query exceeds limit', 413);
    const body = object(input);
    const row = client(body.client_id);
    const redirectUri = checkRedirect(row, body.redirect_uri);
    let state;
    try {
      if (body.state !== undefined) state = string(body.state, 'state', 2048);
      if (body.response_type !== 'code') fail('unsupported_response_type', 'Only code responses are supported');
      target(body.resource);
      if (
        body.code_challenge_method !== 'S256' ||
        typeof body.code_challenge !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(body.code_challenge)
      )
        fail('invalid_request', 'PKCE S256 is required');
      const requested = scopes(body.scope ?? DEFAULT_BUSINESS_SCOPES.join(' '));
      purgePending();
      if (
        pending.size >= maxPending ||
        [...pending.values()].filter((item) => item.clientId === row.client_id).length >= maxPendingPerClient
      )
        fail('temporarily_unavailable', 'Pending authorization capacity reached', 429);
      const id = randomBytes(18).toString('base64url');
      pending.set(id, {
        id,
        clientId: row.client_id,
        clientName: row.client_name,
        redirectUri,
        challenge: body.code_challenge,
        resource,
        scopes: requested,
        state: body.state,
        expiresAt: now() + 10 * 60000,
        sessionId: null,
      });
      return { id, consentPath: `${consentPath}/${id}` };
    } catch (error) {
      if (
        error instanceof OAuthError &&
        [
          'invalid_request',
          'invalid_scope',
          'unsupported_response_type',
          'invalid_target',
          'temporarily_unavailable',
        ].includes(error.error)
      ) {
        // 只有已核实的客户端和精确回调可接收错误；不序列化 state 到异常日志。
        Object.defineProperty(error, 'authorizationRedirect', {
          value: callback({ redirectUri, state }, { error: error.error }),
        });
      }
      throw error;
    }
  }
  function requestForSession(id, sessionId) {
    requireEnabled();
    purgePending();
    const item = pending.get(id);
    if (!item) fail('invalid_request', 'Authorization request expired or already used', 410);
    string(sessionId, 'administrator session', 256);
    client(item.clientId);
    checkRedirect(client(item.clientId), item.redirectUri);
    if (item.sessionId && item.sessionId !== sessionId)
      fail('access_denied', 'Authorization belongs to another administrator session', 403);
    if (!item.sessionId) item.sessionId = sessionId;
    return { ...item, scopes: [...item.scopes] };
  }
  function callback(item, values) {
    const url = new URL(item.redirectUri);
    for (const [key, value] of Object.entries({
      ...values,
      ...(item.state !== undefined ? { state: item.state } : {}),
      iss: issuer,
    }))
      url.searchParams.set(key, value);
    return url.href;
  }
  function consent(
    id,
    {
      sessionId,
      approve,
      scopes: selectedScopes,
      offlineAccess = false,
      totpVerified = false,
      actor = 'admin',
      ...resourceFields
    } = {},
  ) {
    const item = requestForSession(id, sessionId);
    if (!approve) {
      pending.delete(id);
      audit('consent.denied', item.clientId, {}, actor);
      return { redirect: callback(item, { error: 'access_denied' }) };
    }
    if (!totpVerified) fail('access_denied', 'Configured TOTP verification is required', 403);
    const granted = scopes(Array.isArray(selectedScopes) ? selectedScopes.join(' ') : selectedScopes, {
      offline: false,
    });
    if (granted.some((s) => !item.scopes.includes(s)) || (offlineAccess && !item.scopes.includes('offline_access')))
      fail('invalid_scope', 'Selected permissions exceed the request');
    const combo = combinationError(granted);
    if (combo) fail('invalid_scope', combo);
    if (preConsent) preConsent(resourceFields);
    const result = db.tx(() => {
      // 在提交事务中再次检查资源特定授权条件。
      client(item.clientId);
      const extras = consentExtras ? consentExtras({ item, body: resourceFields }) : { columns: {}, audit: {} };
      const time = now();
      if (item.expiresAt <= time) fail('invalid_request', 'Authorization request expired', 410);
      const grantId = random(grantPrefix);
      const code = random();
      const fullScope = [...granted, ...(offlineAccess ? ['offline_access'] : [])].join(' ');
      const extraColumns = Object.keys(extras.columns || {});
      db.run(
        `INSERT INTO ${grantsTable}(grant_id,client_id,scope,offline_access,resource,authorized_at,idle_expires_at,absolute_expires_at${extraColumns.map((c) => `,${c}`).join('')})
        VALUES(:id,:client,:scope,:offline,:resource,:time,:idle,:absolute${extraColumns.map((c) => `,:${c}`).join('')})`,
        {
          id: grantId,
          client: item.clientId,
          scope: granted.join(' '),
          offline: Number(offlineAccess),
          resource,
          time,
          idle: time + 30 * DAY,
          absolute: time + 90 * DAY,
          ...(extras.columns || {}),
        },
      );
      db.run(
        `INSERT INTO ${codesTable}(code_hash,grant_id,client_id,redirect_uri,code_challenge,resource,scope,created_at,expires_at)
        VALUES(:hash,:grant,:client,:redirect,:challenge,:resource,:scope,:time,:expires)`,
        {
          hash: digest(code),
          grant: grantId,
          client: item.clientId,
          redirect: item.redirectUri,
          challenge: item.challenge,
          resource,
          scope: fullScope,
          time,
          expires: time + 60000,
        },
      );
      db.run(
        'UPDATE briefing_oauth_clients SET first_authorized_at=COALESCE(first_authorized_at,:time) WHERE client_id=:id',
        { time, id: item.clientId },
      );
      audit(
        'grant.create',
        grantId,
        { clientId: item.clientId, scope: fullScope, ...(extras.audit || {}) },
        actor,
      );
      return { grantId, code };
    });
    pending.delete(id);
    return { grantId: result.grantId, redirect: callback(item, { code: result.code }) };
  }
  function validGrant(grant, time = now()) {
    return Boolean(grant) && validateGrant(grant, time) && grant.resource === resource;
  }
  function revokeGrantInternal(id, reason, actor = 'system') {
    const time = now();
    const grant = db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id });
    if (!grant) return;
    db.run(
      `UPDATE ${grantsTable} SET revoked_at=COALESCE(revoked_at,:time),revoke_reason=COALESCE(revoke_reason,:reason) WHERE grant_id=:id`,
      { time, reason, id },
    );
    db.run(`UPDATE ${tokensTable} SET revoked_at=COALESCE(revoked_at,:time) WHERE grant_id=:id`, { time, id });
    db.run(`UPDATE ${codesTable} SET revoked_at=COALESCE(revoked_at,:time) WHERE grant_id=:id`, { time, id });
    if (grant.revoked_at === null)
      audit('grant.revoke', id, { reason, clientId: grant.client_id }, actor);
  }
  function issue(
    grant,
    parentHash = null,
    issuedScope = grant.scope + (grant.offline_access ? ' offline_access' : ''),
    { rotateRefresh = true } = {},
  ) {
    const time = now();
    const access = random(tokenPrefixes.access);
    const accessUntil = Math.min(time + 3600000, grant.idle_expires_at, grant.absolute_expires_at);
    const insert = (secret, kind, expires, scope) =>
      db.run(
        `INSERT INTO ${tokensTable}(token_hash,grant_id,kind,created_at,expires_at,parent_hash,scope)
      VALUES(:hash,:grant,:kind,:time,:expires,:parent,:scope)`,
        { hash: digest(secret), grant: grant.grant_id, kind, time, expires, parent: parentHash, scope },
      );
    insert(
      access,
      'access',
      accessUntil,
      issuedScope
        .split(' ')
        .filter((s) => businessScopes.includes(s))
        .join(' '),
    );
    const result = {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((accessUntil - time) / 1000)),
      scope: issuedScope,
    };
    if (grant.offline_access && rotateRefresh) {
      const refresh = random(tokenPrefixes.refresh);
      insert(refresh, 'refresh', Math.min(grant.idle_expires_at, grant.absolute_expires_at), grant.scope);
      result.refresh_token = refresh;
      if (parentHash)
        db.run(`UPDATE ${tokensTable} SET child_hash=:child WHERE token_hash=:parent`, {
          child: digest(refresh),
          parent: parentHash,
        });
    }
    return result;
  }
  function authenticateClient(input, authorization, ip) {
    try {
      const body = { ...object(input) };
      if (body.client_secret !== undefined) fail('invalid_client', 'Client authentication failed', 401);
      let id = body.client_id,
        secret,
        method = 'none';
      if (authorization !== undefined) {
        if (typeof authorization !== 'string' || authorization.length > 4096)
          fail('invalid_client', 'Client authentication failed', 401);
        const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
        if (!match) fail('invalid_client', 'Client authentication failed', 401);
        const bytes = Buffer.from(match[1], 'base64');
        if (bytes.toString('base64') !== match[1]) fail('invalid_client', 'Client authentication failed', 401);
        const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes),
          colon = value.indexOf(':');
        if (colon < 1) fail('invalid_client', 'Client authentication failed', 401);
        const decode = (v) => decodeURIComponent(v.replace(/\+/g, ' '));
        id = decode(value.slice(0, colon));
        secret = decode(value.slice(colon + 1));
        method = 'client_secret_basic';
        if (body.client_id !== undefined && body.client_id !== id)
          fail('invalid_client', 'Client authentication failed', 401);
      }
      if (
        typeof id !== 'string' ||
        !id ||
        id.length > 256 ||
        (method === 'client_secret_basic' && (typeof secret !== 'string' || !secret || secret.length > 256))
      )
        fail('invalid_client', 'Client authentication failed', 401);
      const row = db.get('SELECT * FROM briefing_oauth_clients WHERE client_id=:id', { id });
      if (
        !row ||
        row.disabled_at !== null ||
        row.token_endpoint_auth_method !== method ||
        (method === 'client_secret_basic' && !equal(row.client_secret_hash, digest(secret)))
      )
        fail('invalid_client', 'Client authentication failed', 401);
      return { ...body, client_id: id, authMethod: method };
    } catch (error) {
      if (!(error instanceof OAuthError) && !(error instanceof URIError) && !(error instanceof TypeError))
        throw error;
      anonymousLimit('token:invalid', ip, 60, 300);
      fail('invalid_client', 'Client authentication failed', 401);
    }
  }
  function token(input, { ip, authorization } = {}) {
    requireEnabled();
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      anonymousLimit('token:invalid', ip, 60, 300);
      fail('invalid_request', 'Object required');
    }
    const body = authenticateClient(input, authorization, ip);
    const presented = body.grant_type === 'authorization_code' ? body.code : body.refresh_token;
    const hash = typeof presented === 'string' && presented.length <= 256 ? digest(presented) : '';
    const record =
      body.grant_type === 'authorization_code'
        ? db.get(`SELECT * FROM ${codesTable} WHERE code_hash=:hash`, { hash })
        : db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash AND kind='refresh'`, { hash });
    const associated =
      record && db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id: record.grant_id });
    // 未绑定的客户端 ID 不能消耗真实授权链的额度。
    const resourceParts =
      typeof body.resource === 'string' ? /^([A-Za-z]+):\/\/([^/?#]+)(.*)$/.exec(body.resource) : null;
    const validResource =
      resourceParts &&
      resourceParts[1].toLowerCase() === 'https' &&
      resourceParts[2].toLowerCase() === new URL(issuer).host &&
      resourceParts[3] === resourcePath;
    let validBinding = body.grant_type === 'refresh_token';
    if (body.grant_type === 'authorization_code') {
      validBinding =
        typeof body.code_verifier === 'string' &&
        /^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier) &&
        record?.redirect_uri === body.redirect_uri &&
        equal(record?.code_challenge, createHash('sha256').update(body.code_verifier).digest('base64url'));
    }
    const expectedScope =
      body.grant_type === 'authorization_code'
        ? record?.scope
        : associated && associated.scope + (associated.offline_access ? ' offline_access' : '');
    const scopeParts = typeof body.scope === 'string' ? body.scope.split(' ') : [];
    const basicValidScope =
      body.scope === undefined ||
      (scopeParts.length > 0 &&
        scopeParts.every((s) => ALL_SCOPES.includes(s)) &&
        (body.grant_type === 'refresh_token'
          ? scopeParts.every((s) => expectedScope?.split(' ').includes(s))
          : ALL_SCOPES.filter((s) => scopeParts.includes(s)).join(' ') === expectedScope));
    const validScope =
      basicValidScope &&
      (body.grant_type !== 'refresh_token' ||
        !combinationError(body.scope === undefined
          ? (expectedScope ? expectedScope.split(' ') : [])
          : scopeParts));
    const boundClient =
      associated &&
      associated.client_id === body.client_id &&
      validGrant(associated) &&
      validResource &&
      validBinding &&
      validScope;
    if (boundClient) limit('token:grant', associated.grant_id, 30, 60000);
    else anonymousLimit('token:invalid', ip, 60, 300);
    client(body.client_id);
    target(body.resource);
    let outcome;
    if (body.grant_type === 'authorization_code') {
      string(body.code, 'code', 256);
      string(body.code_verifier, 'code_verifier', 128);
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier))
        fail('invalid_grant', 'Invalid authorization code binding');
      outcome = db.tx(() => {
        const row = db.get(`SELECT * FROM ${codesTable} WHERE code_hash=:hash`, { hash });
        const challenge = createHash('sha256').update(body.code_verifier).digest('base64url');
        if (
          !row ||
          row.client_id !== body.client_id ||
          row.redirect_uri !== body.redirect_uri ||
          row.resource !== resource ||
          !equal(row.code_challenge, challenge) ||
          (body.scope !== undefined && scopes(body.scope).join(' ') !== row.scope)
        )
          return { error: 'Invalid authorization code binding' };
        const grant = db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id: row.grant_id });
        if (row.consumed_at !== null) {
          revokeGrantInternal(row.grant_id, 'authorization_code_replay');
          return { error: 'Authorization code already used; authorize again' };
        }
        if (row.revoked_at !== null || row.expires_at <= now() || !validGrant(grant))
          return { error: 'Authorization code expired or revoked' };
        db.run(`UPDATE ${codesTable} SET consumed_at=:time WHERE code_hash=:hash`, { time: now(), hash });
        return { value: issue(grant) };
      });
    } else if (body.grant_type === 'refresh_token') {
      string(body.refresh_token, 'refresh_token', 256);
      outcome = db.tx(() => {
        const row = db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash AND kind='refresh'`, { hash });
        const grant = row && db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id: row.grant_id });
        if (!row || !grant || grant.client_id !== body.client_id || grant.resource !== resource)
          return { error: 'Invalid refresh token binding' };
        // 公开客户端（无密钥 + PKCE）轮换并严格检测重放；机密客户端保持同一 refresh token，
        // 只滑动过期，避免 Google Account Linking 等集群客户端在收到新 token 前复用旧 token 时被误吊销。
        const rotateRefresh = body.authMethod === 'none';
        if (row.consumed_at !== null) {
          if (rotateRefresh) {
            revokeGrantInternal(grant.grant_id, 'refresh_token_replay');
            return { error: 'Refresh token already used; authorize again' };
          }
          // 升级过渡：旧版轮换为机密客户端留下的历史令牌只拒绝本次请求；
          // 吊销会误伤已同步到当前令牌的实例，且无法恢复该授权链。
          return { error: 'Refresh token already used; use the current refresh token' };
        }
        const issuedScope =
          body.scope === undefined
            ? grant.scope + (grant.offline_access ? ' offline_access' : '')
            : scopes(body.scope).join(' ');
        const originalScope = grant.scope.split(' ').concat(grant.offline_access ? ['offline_access'] : []);
        if (issuedScope.split(' ').some((s) => !originalScope.includes(s)))
          fail('invalid_scope', 'Refresh scope exceeds the original authorization');
        const combo = combinationError(issuedScope.split(' ').filter((s) => businessScopes.includes(s)));
        if (combo) fail('invalid_scope', combo);
        if (row.revoked_at !== null || row.expires_at <= now() || !grant.offline_access || !validGrant(grant))
          return { error: 'Refresh token expired or revoked' };
        const time = now();
        grant.last_refresh_at = time;
        grant.idle_expires_at = Math.min(time + 30 * DAY, grant.absolute_expires_at);
        db.run(`UPDATE ${grantsTable} SET last_refresh_at=:time,idle_expires_at=:idle WHERE grant_id=:id`, {
          time,
          idle: grant.idle_expires_at,
          id: grant.grant_id,
        });
        const value = issue(grant, hash, issuedScope, { rotateRefresh });
        if (rotateRefresh) {
          db.run(`UPDATE ${tokensTable} SET consumed_at=:time WHERE token_hash=:hash`, { time, hash });
        } else {
          db.run(`UPDATE ${tokensTable} SET expires_at=:expires WHERE token_hash=:hash`, {
            expires: Math.min(grant.idle_expires_at, grant.absolute_expires_at),
            hash,
          });
          // 兼容只保存响应中 refresh_token 的客户端：保持原值。
          value.refresh_token = body.refresh_token;
        }
        return { value };
      });
    } else fail('unsupported_grant_type', 'Unsupported grant type');
    if (outcome.error) fail('invalid_grant', outcome.error);
    return outcome.value;
  }
  function authenticateAccess(secret, requirements = {}) {
    requireEnabled();
    const { scope, subject, transport = 'mcp' } = requirements;
    if (transport !== 'mcp') fail('invalid_token', 'OAuth access is limited to the MCP resource', 401);
    if (typeof secret !== 'string' || !new RegExp(`^${tokenPrefixes.access}[A-Za-z0-9_-]{43}$`).test(secret))
      fail('invalid_token', 'Invalid access token', 401);
    const row = db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash AND kind='access'`, {
      hash: digest(secret),
    });
    return identityFromRow(row, requirements);
  }
  function identityFromRow(row, requirements = {}) {
    const { scope, transport = 'mcp' } = requirements;
    const access = row && readAccess(row.token_hash, now());
    if (!enabled || transport !== 'mcp' || !access || access.grant.resource !== resource)
      fail('invalid_token', 'Access token expired or revoked', 401);
    const { grant } = access;
    const allowedScopes = access.scopes;
    const extras = identityExtras ? identityExtras(grant) : { fields: {}, check: () => {} };
    if (scope && (!businessScopes.includes(scope) || !allowedScopes.includes(scope)))
      fail('insufficient_scope', 'Required business permission is missing', 403);
    // 资源内主体校验（简报：系列 ID；报告：无）接收完整要求对象，续验时的资源字段可透传
    extras.check(requirements);
    const identity = {
      type: 'oauth',
      kind: 'oauth',
      grantId: grant.grant_id,
      tokenHash: row.token_hash,
      resource,
      transport,
      scopes: allowedScopes,
      connectionId: `oauth:${grant.grant_id}`,
      ...extras.fields,
    };
    identity.revalidate = (next = {}) => revalidate(identity, next);
    return identity;
  }
  function revalidate(identity, requirements = {}) {
    if (identity?.kind !== 'oauth' || identity.resource !== resource)
      fail('invalid_token', 'Invalid OAuth identity', 401);
    const row = db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash`, { hash: identity.tokenHash });
    if (row?.grant_id !== identity.grantId) fail('invalid_token', 'Invalid OAuth identity', 401);
    return identityFromRow(row, { transport: identity?.transport ?? 'mcp', ...requirements });
  }
  function revoke(input, { ip, authorization } = {}) {
    requireEnabled();
    anonymousLimit('revoke', ip, 60, 300);
    const body = authenticateClient(object(input), authorization, ip);
    string(body.token, 'token', 256);
    db.tx(() => {
      const row = db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash`, { hash: digest(body.token) });
      const grant = row && db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id: row.grant_id });
      if (grant?.client_id === body.client_id) revokeGrantInternal(grant.grant_id, 'client_revocation');
    });
  }
  function revokeGrant(id, actor = 'admin') {
    db.tx(() => revokeGrantInternal(id, 'administrator_revocation', actor));
  }
  function setClientEnabled(id, active, actor = 'admin') {
    db.tx(() => {
      if (active) {
        const row = db.get('SELECT redirect_uris FROM briefing_oauth_clients WHERE client_id=:id', { id });
        if (!row) fail('invalid_client', 'Client does not exist', 404);
        JSON.parse(row.redirect_uris).forEach(requireTrustedRedirect);
      }
      db.run('UPDATE briefing_oauth_clients SET disabled_at=:time WHERE client_id=:id', {
        time: active ? null : now(),
        id,
      });
      if (!active)
        for (const row of db.all(`SELECT grant_id FROM ${grantsTable} WHERE client_id=:id`, { id }))
          revokeGrantInternal(row.grant_id, 'client_disabled', actor);
      audit(active ? 'client.enable' : 'client.disable', id, {}, actor);
    });
  }
  function deleteClient(id, actor = 'admin') {
    db.tx(() => {
      for (const row of db.all(`SELECT grant_id FROM ${grantsTable} WHERE client_id=:id`, { id }))
        revokeGrantInternal(row.grant_id, 'client_deleted', actor);
      db.run('DELETE FROM briefing_oauth_clients WHERE client_id=:id', { id });
      audit('client.delete', id, {}, actor);
    });
    for (const [requestId, item] of pending) if (item.clientId === id) pending.delete(requestId);
  }
  function invalidateAfterRestore(actor = 'admin') {
    pending.clear();
    registrationUntil = 0;
    db.tx(() => {
      for (const row of db.all(`SELECT grant_id FROM ${grantsTable}`))
        revokeGrantInternal(row.grant_id, 'database_restore', actor);
      audit('restore.invalidate', '', {}, actor);
    });
  }
  async function runMaintenance() {
    purgePending();
    const stats = {
      clientsCleaned: db.tx(cleanUnregistered),
      securityRecordsCleaned: 0,
      notificationsSent: 0,
      notificationFailures: 0,
    };
    const time = now();
    for (const grant of db.all(`SELECT * FROM ${grantsTable}`)) {
      const reminders = JSON.parse(grant.reminders);
      const reasons = [];
      if (grant.revoke_reason === 'refresh_token_replay' || grant.revoke_reason === 'authorization_code_replay')
        reasons.push('replay');
      if (grant.offline_access && validGrant(grant)) {
        if (grant.absolute_expires_at - time <= 7 * DAY) reasons.push('expires_7_days');
        if (grant.absolute_expires_at - time <= DAY) reasons.push('expires_1_day');
      }
      for (const reason of reasons) {
        const prior = reminders[reason];
        if (prior?.sentAt || (prior?.retryAt && prior.retryAt > time)) continue;
        try {
          if (typeof notify !== 'function') throw new Error('Notification channel unavailable');
          const delivered = await notify({
            type: reason,
            grantId: grant.grant_id,
            clientId: grant.client_id,
            absoluteExpiresAt: grant.absolute_expires_at,
            resource,
          });
          if (delivered === false) throw new Error('Notification was not delivered');
          reminders[reason] = { sentAt: time };
          stats.notificationsSent++;
        } catch {
          reminders[reason] = { failedAt: time, retryAt: time + 3600000 };
          stats.notificationFailures++;
        }
      }
      db.run(`UPDATE ${grantsTable} SET reminders=:reminders WHERE grant_id=:id`, {
        reminders: JSON.stringify(reminders),
        id: grant.grant_id,
      });
      // 保留令牌消费与重放关系，直到整条授权链结束后的第 30 天。
      const ended = Math.min(grant.revoked_at ?? Infinity, grant.absolute_expires_at, grant.idle_expires_at);
      if (ended + 30 * DAY < time) {
        stats.securityRecordsCleaned += Number(
          db.run(`DELETE FROM ${tokensTable} WHERE grant_id=:id`, { id: grant.grant_id }).changes,
        );
        stats.securityRecordsCleaned += Number(
          db.run(`DELETE FROM ${codesTable} WHERE grant_id=:id`, { id: grant.grant_id }).changes,
        );
      }
    }
    return stats;
  }
  function maintain() {
    // 通知发送期间，定时维护和人工维护可能并发进入。
    if (!maintenanceRun)
      maintenanceRun = runMaintenance().finally(() => {
        maintenanceRun = null;
      });
    return maintenanceRun;
  }
  function authorizationMetadata() {
    requireEnabled();
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ALL_SCOPES,
      authorization_response_iss_parameter_supported: true,
    };
  }
  function protectedResourceMetadata() {
    requireEnabled();
    return {
      resource,
      authorization_servers: [issuer],
      // MCP 客户端在挑战头未给出 scope 时按此列表申请权限（规范“Scope Selection Strategy”）；
      // 不列出 offline_access 时 ChatGPT 不会申请离线权限，拿不到刷新令牌，访问令牌一小时后即需重新授权。
      scopes_supported: ALL_SCOPES,
      bearer_methods_supported: ['header'],
    };
  }
  /**
   * 生成 WWW-Authenticate。权限不足时只列出本次所需的业务权限；
   * 其余 401 按 MCP 规范附带建议申请的完整权限（含 offline_access），出示过令牌时按 RFC 6750 标明 invalid_token。
   */
  function challenge(scope, { invalidToken = false } = {}) {
    if (!enabled) return '';
    if (businessScopes.includes(scope))
      return `Bearer resource_metadata="${metadataUrl}", error="insufficient_scope", scope="${scope}"`;
    return `Bearer resource_metadata="${metadataUrl}", scope="${ALL_SCOPES.join(' ')}"${invalidToken ? ', error="invalid_token"' : ''}`;
  }
  function listConnections() {
    const time = now();
    const { sql, decorate } = listGrants
      ? listGrants()
      : {
          sql: `SELECT g.*,c.client_name,
            (SELECT MAX(t.expires_at) FROM ${tokensTable} t WHERE t.grant_id=g.grant_id AND t.kind='access' AND t.revoked_at IS NULL) AS access_expires_at,
            (SELECT MAX(c.expires_at) FROM ${codesTable} c WHERE c.grant_id=g.grant_id AND c.consumed_at IS NULL AND c.revoked_at IS NULL) AS code_expires_at
          FROM ${grantsTable} g JOIN briefing_oauth_clients c ON c.client_id=g.client_id`,
          decorate: (row) => row,
        };
    const grants = db
      .all(`${sql} ORDER BY g.authorized_at DESC`)
      .map((g) => {
        // 闲置或绝对期限到期不会写入 revoked_at，列表按服务时钟另行标记，便于后台与吊销记录一起折叠；
        // 未获离线权限的授权没有刷新令牌，最后一个访问令牌到期后即无法继续使用；
        // 批准后、客户端兑换前尚无访问令牌，未消费的授权码仍有效时不算过期。
        const redeemable = (g.code_expires_at ?? 0) > time;
        const expiredReason =
          g.revoked_at !== null
            ? null
            : Math.min(g.idle_expires_at, g.absolute_expires_at) <= time
              ? g.idle_expires_at < g.absolute_expires_at
                ? 'idle'
                : 'absolute'
              : !g.offline_access && !((g.access_expires_at ?? 0) > time) && !redeemable
                ? 'no_refresh'
                : null;
        return decorate({
          ...g,
          expired: expiredReason !== null,
          expired_reason: expiredReason,
          awaiting_exchange: expiredReason === null && g.revoked_at === null && g.access_expires_at === null && redeemable,
        });
      });
    // 同名客户端（例如重建连接器后的新旧 ChatGPT）靠注册时间、最近取得令牌时间与有效授权数区分
    const clients = db
      .all(
        `SELECT c.client_id,c.client_name,c.redirect_uris,c.created_at,c.first_authorized_at,c.disabled_at,c.token_endpoint_auth_method,
          (SELECT MAX(g.authorized_at) FROM ${grantsTable} g WHERE g.client_id=c.client_id) AS last_authorized_at,
          (SELECT MAX(t.created_at) FROM ${tokensTable} t JOIN ${grantsTable} g ON g.grant_id=t.grant_id WHERE g.client_id=c.client_id) AS last_token_at
        FROM briefing_oauth_clients c ORDER BY c.created_at DESC`,
      )
      .map((c) => ({
        ...c,
        active_grants: grants.filter((g) => g.client_id === c.client_id && g.revoked_at === null && !g.expired).length,
      }));
    return { trustedRedirects: trustedRedirects(), callbackCandidates: callbackCandidates(), registration: registrationWindow(), clients, grants };
  }
  return {
    enabled,
    issuer,
    resource,
    metadataUrl,
    authorizationMetadata,
    protectedResourceMetadata,
    challenge,
    register,
    authorize,
    requestForSession,
    consent,
    token,
    revoke,
    authenticateAccess,
    revalidate,
    openRegistration,
    closeRegistration,
    registrationWindow,
    trustedRedirects,
    setTrustedRedirects,
    callbackCandidates,
    trustCandidate,
    dismissCandidate,
    trustCandidates,
    dismissCandidates,
    candidateUris,
    revokeGrant,
    setClientEnabled,
    deleteClient,
    listConnections,
    cleanUnregistered,
    invalidateAfterRestore,
    maintain,
  };
}

/**
 * 授权链与访问令牌的数据库校验工厂（两个接收层共用；最终写事务仍须重新读取）。
 * 表名与业务 scopes 随资源不同；db 按调用传入（各实例与测试持有不同连接）。
 * briefing-oauth-access.js 与报告实例共用同一实现，仅表名与业务 scopes 不同。
 */
export function createGrantAccess({ grantsTable, tokensTable, businessScopes, clientsTable = 'briefing_oauth_clients' } = {}) {
  const validGrant = (db, grant, { now, resource } = {}) =>
    Boolean(
      grant &&
        grant.revoked_at === null &&
        (resource === undefined || grant.resource === resource) &&
        grant.idle_expires_at > now &&
        grant.absolute_expires_at > now &&
        db.get(`SELECT disabled_at FROM ${clientsTable} WHERE client_id=:id`, { id: grant.client_id })
          ?.disabled_at === null,
    );
  const readAccess = (db, tokenHash, now) => {
    const token = db.get(`SELECT * FROM ${tokensTable} WHERE token_hash=:hash`, { hash: tokenHash });
    if (
      !token ||
      token.kind !== 'access' ||
      token.revoked_at !== null ||
      token.consumed_at !== null ||
      !(token.expires_at > now)
    )
      return null;
    const grant = db.get(`SELECT * FROM ${grantsTable} WHERE grant_id=:id`, { id: token.grant_id });
    if (!validGrant(db, grant, { now })) return null;
    const scopes = (token.scope ?? grant.scope).split(' ');
    const allowed = grant.scope.split(' ');
    if (
      !scopes.length ||
      scopes.some((scope) => !businessScopes.includes(scope) || !allowed.includes(scope))
    )
      return null;
    return { token, grant, scopes };
  };
  return { validGrant, readAccess };
}

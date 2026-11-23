import { BriefingOAuthError } from '../services/briefing-oauth.js';
import { html } from '../lib/html.js';
import { adminLayout } from '../views/admin.js';
import { briefingOAuthConnectionsBody, briefingOAuthConsentBody } from '../views/briefing-oauth.js';
import { reportOAuthConnectionsBody, reportOAuthConsentBody } from '../views/report-oauth.js';
import { createThrottle, clientKey } from '../lib/auth.js';

const MACHINE_CONFIG = { briefingMachine: true, briefingOAuth: true };
const CONSENT_CONFIG = { briefingOAuthConsent: true };
const array = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];
const errorJson = (error) => ({ error: error.error || 'server_error', error_description: error instanceof BriefingOAuthError ? error.message : 'OAuth request could not be processed' });
// 共享 /oauth/* 端点按 RFC 8707 resource 参数分发到资源实例；未匹配的资源交给简报实例的
// target() 拒绝（invalid_target），与历史行为一致。/oauth/register 面向共享客户端注册表，不区分资源。
const instanceFor = (resource, oauth, reportOauth) =>
  reportOauth?.enabled && resource === reportOauth.resource ? reportOauth : oauth;

// 诊断日志只按白名单记录请求形状；密钥、授权码、令牌、state 与 PKCE 参数一律不记录。
const DIAGNOSTIC_FIELDS = ['client_id', 'client_name', 'redirect_uri', 'redirect_uris', 'response_type', 'response_types',
  'grant_type', 'grant_types', 'token_endpoint_auth_method', 'scope', 'resource', 'code_challenge_method', 'token_type_hint'];
const clip = (value, max = 200) => typeof value === 'string' ? value.slice(0, max) : value === undefined || value === null ? undefined : `<${Array.isArray(value) ? 'array' : typeof value}>`;
const clipList = (value) => Array.isArray(value) ? value.slice(0, 10).map((item) => clip(item)) : clip(value);
function diagnosticFields(req) {
  const source = req.method === 'GET' ? req.query : req.body;
  const input = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const params = {};
  for (const key of DIAGNOSTIC_FIELDS) if (Object.hasOwn(input, key)) params[key] = clipList(input[key]);
  const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  return {
    endpoint: req.routeOptions?.url || String(req.url || '').split('?')[0].slice(0, 200),
    method: req.method,
    host: clip(req.headers.host, 100),
    protocol: req.protocol,
    origin: clip(req.headers.origin),
    contentType: clip(req.headers['content-type'], 100),
    userAgent: clip(req.headers['user-agent'], 160),
    clientAuth: authorization ? clip(authorization.split(' ')[0], 20) : 'none',
    fields: Object.keys(input).slice(0, 30).map((key) => key.slice(0, 60)),
    params,
  };
}

// OAuth 机器入口独立于报告 API 与后台认证插件。
export function registerBriefingOAuth(app, { oauth, reportOauth, config = {} } = {}) {
  if (!oauth?.enabled) return;
  app.register(async (machine) => {
    // 解析、媒体类型与认证方法错误发生在服务校验之前。
    const malformedGlobal = createThrottle({ max: 300, maxKeys: 1 });
    const malformedIp = createThrottle({ max: 60, maxKeys: 1024 });
    const metadataGlobal = createThrottle({ max: 300, maxKeys: 1 });
    const metadataIp = createThrottle({ max: 60, maxKeys: 1024 });
    const metadataLimit = async (req, reply) => {
      if (!metadataGlobal('*') || !metadataIp(clientKey(req.ip))) {
        return reply.code(429).header('Retry-After', '60').send({ error: 'temporarily_unavailable', error_description: 'Metadata request rate exceeded' });
      }
    };
    // 诊断日志自身有全局上限，避免异常流量刷屏。
    const diagnosticBudget = createThrottle({ max: 120, maxKeys: 1 });
    const logRejection = (req, status, error, description) => {
      if (!diagnosticBudget('*')) return;
      req.log.warn({ oauthRejected: { status, error, description: clip(description), ...diagnosticFields(req) } }, 'Briefing OAuth request rejected');
    };
    const malformedReply = (req, reply, error, status, detail = error.error_description) => {
      if (!malformedGlobal('*') || !malformedIp(clientKey(req.ip))) {
        logRejection(req, 429, 'temporarily_unavailable', 'Request rate exceeded');
        return reply.code(429).header('Retry-After', '60').send({ error: 'temporarily_unavailable', error_description: 'Request rate exceeded' });
      }
      logRejection(req, status, error.error, detail);
      return reply.code(status).send(error);
    };
    machine.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
      reply.header('Referrer-Policy', 'no-referrer');
      const canonical = new URL(oauth.issuer);
      if (String(req.headers.host || '').toLowerCase() !== canonical.host || req.protocol !== 'https') {
        logRejection(req, 403, 'access_denied', 'Use the configured HTTPS OAuth origin');
        return reply.code(403).send({ error: 'access_denied', error_description: 'Use the configured HTTPS OAuth origin' });
      }
      if (req.headers.origin) {
        const allowed = [oauth.issuer, ...(config.briefingsAllowedOrigins || [])];
        if (!allowed.includes(req.headers.origin)) {
          logRejection(req, 403, 'access_denied', 'Origin is not allowed');
          return reply.code(403).send({ error: 'access_denied', error_description: 'Origin is not allowed' });
        }
      }
    });
    machine.setErrorHandler((error, req, reply) => {
      const status = error.status || error.statusCode || 500;
      if (!(error instanceof BriefingOAuthError) && status < 500 && req.method === 'POST') {
        // 解析器报错可能含请求片段，日志只记录错误代码。
        return malformedReply(req, reply, status === 413 ? { error: 'invalid_request', error_description: 'Request exceeds OAuth limit' } : { error: 'invalid_request', error_description: 'Malformed OAuth request' }, status, error.code || 'Malformed OAuth request');
      }
      if (status >= 500 && !(error instanceof BriefingOAuthError)) req.log.error({ err: error, endpoint: req.routeOptions?.url }, 'Briefing OAuth request failed');
      else logRejection(req, status, error.error || 'invalid_request', error instanceof BriefingOAuthError ? error.message : error.code);
      if (status === 429) reply.header('Retry-After', '60');
      if (status === 401 && error instanceof BriefingOAuthError && error.error === 'invalid_client') reply.header('WWW-Authenticate', 'Basic realm="briefing-oauth", charset="UTF-8"');
      if (status === 413) return reply.code(413).send({ error: 'invalid_request', error_description: 'Request exceeds OAuth limit' });
      if (req.routeOptions?.url === '/oauth/authorize') {
        if (error instanceof BriefingOAuthError && error.authorizationRedirect) return reply.code(303).redirect(error.authorizationRedirect);
        return reply.code(status).type('text/html; charset=utf-8').send(String(html`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>授权请求失败</title><p>${error instanceof BriefingOAuthError ? error.message : '授权请求无法处理'}</p></html>`));
      }
      return reply.code(status).send(errorJson(error));
    });
    machine.get('/.well-known/oauth-protected-resource/mcp/briefings', { config: MACHINE_CONFIG, preHandler: metadataLimit }, () => oauth.protectedResourceMetadata());
    // 报告资源的受保护资源元数据：scopes 与简报资源互不混用（RFC 8707 严格隔离）
    if (reportOauth?.enabled)
      machine.get('/.well-known/oauth-protected-resource/mcp/reports', { config: MACHINE_CONFIG, preHandler: metadataLimit }, () => reportOauth.protectedResourceMetadata());
    // 授权服务器元数据描述共享端点；报告资源启用时 scopes_supported 取两资源并集，
    // 避免严格按 RFC 8414 交叉校验的客户端拒绝 reports:*（各资源的 PRM 仍严格隔离）。
    // 仅简报资源时输出与历史完全一致。
    const authorizationServerMetadata = () => {
      const metadata = oauth.authorizationMetadata();
      if (reportOauth?.enabled)
        metadata.scopes_supported = [...new Set([...metadata.scopes_supported, ...reportOauth.protectedResourceMetadata().scopes_supported])];
      return metadata;
    };
    machine.get('/.well-known/oauth-authorization-server', { config: MACHINE_CONFIG, preHandler: metadataLimit }, () => authorizationServerMetadata());
    machine.post('/oauth/register', { bodyLimit: 32768, config: MACHINE_CONFIG }, (req, reply) => {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return malformedReply(req, reply, { error: 'invalid_request', error_description: 'Registration requires application/json' }, 415);
      return reply.code(201).send(oauth.register(req.body, { ip: req.ip }));
    });
    machine.get('/oauth/authorize', { config: MACHINE_CONFIG }, (req, reply) => {
      const result = instanceFor(req.query?.resource, oauth, reportOauth).authorize(req.query, { ip: req.ip, queryBytes: Buffer.byteLength(req.url.split('?')[1] || '') });
      return reply.code(303).redirect(result.consentPath);
    });
    for (const endpoint of ['token', 'revoke']) {
      machine.post(`/oauth/${endpoint}`, { bodyLimit: 32768, config: MACHINE_CONFIG }, (req, reply) => {
        if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')) return malformedReply(req, reply, { error: 'invalid_request', error_description: 'Token requests require form-urlencoded data' }, 415);
        // RFC 7009 吊销请求通常不带 resource：按令牌前缀路由到所属资源实例（rsa_/rsr_ → 报告），
        // 前缀不属于任何已启用实例时按简报实例处理（未匹配令牌按规范返回 200，不泄露存在性）
        const target = endpoint === 'token' || req.body?.resource !== undefined
          ? instanceFor(req.body?.resource, oauth, reportOauth)
          : (reportOauth?.enabled && typeof req.body?.token === 'string' && /^(rsa_|rsr_)/.test(req.body.token) ? reportOauth : oauth);
        const value = target[endpoint](req.body, { ip: req.ip, authorization: req.headers.authorization });
        return endpoint === 'revoke' ? reply.code(200).send('') : value;
      });
    }
  });
}

export function validateCallbackLines(rawText) {
  if (typeof rawText !== 'string') {
    throw new BriefingOAuthError('invalid_request', '回调配置格式无效，请刷新后重试');
  }
  const lines = rawText.split(/\r?\n/);
  const uris = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const lineNum = i + 1;
    if (/[\\\s*]/.test(raw)) {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：不能包含空白字符、反斜杠或通配符`);
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：URL 格式不合法`);
    }
    if (parsed.protocol !== 'https:') {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：必须使用 https 协议`);
    }
    if (parsed.username || parsed.password) {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：不支持用户名或密码`);
    }
    if (parsed.hash) {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：不支持片段（#）`);
    }
    const rawParts = /^[A-Za-z]+:\/\/[^/?#]+(.*)$/.exec(raw);
    if (rawParts?.[1] !== parsed.pathname + parsed.search) {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：不支持路径归并或非常规路径`);
    }
    const badParam = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri'].find((key) => parsed.searchParams.has(key));
    if (badParam) {
      throw new BriefingOAuthError('invalid_request', `第 ${lineNum} 行（${raw}）：不能包含 OAuth 响应参数（${badParam}）`);
    }
    uris.push(raw);
  }
  if (uris.length > 20) {
    throw new BriefingOAuthError('invalid_request', `当前共 ${uris.length} 个回调地址，最多登记 20 个精确 HTTPS 回调地址`);
  }
  return uris;
}

// 必须注册在已有的后台认证和 CSRF 插件内。
export function registerBriefingOAuthAdmin(admin, {
  oauth, reportOauth, briefings, store, ctx = () => ({}), sendHtml = (reply, value, status = 200) => reply.code(status).type('text/html; charset=utf-8').send(String(value)),
  totpSecret = () => '', checkTotp = () => false,
} = {}) {
  if (!oauth) return;
  // 客户端注册表共享：停用/删除/恢复须同时作用于两个资源实例的授权，避免只吊销一侧
  const eachInstance = (fn) => { const out = []; out.push(fn(oauth)); if (reportOauth) out.push(fn(reportOauth)); return out; };
  // 后台 OAuth 页面不向其他站点发送 Referer，同时保留表单提交的真实 Origin。
  const headers = (reply) => reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'same-origin');
  const page = (req, reply, title, body, status = 200) => {
    headers(reply);
    return sendHtml(reply, adminLayout({ ...ctx(req, reply), title, nav: 'briefings', csrf: req.admin.csrf,
      body: html`<div class="page-head"><div><h1>${title}</h1><p>管理 MCP 客户端的简报连接、回调地址与授权范围。</p></div><a class="btn" href="/admin/briefings">返回简报管理</a></div><div class="oauth-admin">${body}</div>` }), status);
  };
  function consentPage(req, reply, item, message = '', status = 200) {
    const available = (briefings?.listFeeds?.() || []).filter((feed) => feed.enabled && feed.transports.includes('mcp'));
    return page(req, reply, 'MCP 简报授权确认', briefingOAuthConsentBody({
      item, available, message, totpEnabled: Boolean(totpSecret()), csrf: req.admin.csrf,
    }), status);
  }
  admin.get('/admin/oauth/consent/:id', { config: CONSENT_CONFIG }, (req, reply) => {
    try { return consentPage(req, reply, oauth.requestForSession(req.params.id, req.admin.sid)); }
    catch (error) { return page(req, reply, '授权请求无效', html`<section class="panel"><p class="flash error" role="alert">${error instanceof BriefingOAuthError ? error.message : '授权请求无法处理'}</p></section>`, error.status || 500); }
  });
  admin.post('/admin/oauth/consent/:id', { bodyLimit: 16384, config: CONSENT_CONFIG }, (req, reply) => {
    headers(reply);
    let item;
    try {
      item = oauth.requestForSession(req.params.id, req.admin.sid);
      const approve = req.body?.decision === 'approve';
      if (!approve && req.body?.decision !== 'deny') throw new BriefingOAuthError('invalid_request', '请选择批准或拒绝');
      if (approve && !totpSecret()) throw new BriefingOAuthError('access_denied', '请先在后台安全设置中配置TOTP两步验证，再批准授权。', 403);
      if (approve && !checkTotp(req.body.code)) throw new BriefingOAuthError('access_denied', '验证码无效或已使用，请等待下一验证码。', 403);
      const result = oauth.consent(req.params.id, { sessionId: req.admin.sid, approve, channelKey: req.body.channel_key, feedIds: array(req.body.feed_ids), scopes: array(req.body.scopes), offlineAccess: req.body.offline_access === '1', totpVerified: approve, actor: req.admin.user });
      return reply.code(303).redirect(result.redirect);
    } catch (error) {
      const message = error instanceof BriefingOAuthError ? error.message : '授权请求无法处理';
      return item ? consentPage(req, reply, item, message, error.status || 500) : page(req, reply, '授权请求无效', html`<section class="panel"><p class="flash error" role="alert">${message}</p></section>`, error.status || 500);
    }
  });
  const connections = (req, reply, message = '', status = 200) => page(req, reply, 'OAuth 授权管理', briefingOAuthConnectionsBody({
    enabled: oauth.enabled, resource: oauth.resource, issuer: oauth.issuer, state: oauth.listConnections(),
    totpEnabled: Boolean(totpSecret()), csrf: req.admin.csrf, message,
  }), status);
  admin.get('/admin/oauth', (req, reply) => connections(req, reply));
  admin.post('/admin/oauth/callbacks', { bodyLimit: 131072 }, (req, reply) => {
    try {
      if (!totpSecret() || !checkTotp(req.body?.code)) throw new BriefingOAuthError('access_denied', '请使用已配置验证器中的新 TOTP 验证码确认回调配置。', 403);
      const b = req.body || {};
      if (typeof b.trusted_redirects !== 'string' || typeof b.revision !== 'string' || !/^\d{1,10}$/.test(b.revision)) throw new BriefingOAuthError('invalid_request', '回调配置格式无效，请刷新后重试');
      const uris = validateCallbackLines(b.trusted_redirects);
      oauth.setTrustedRedirects(uris, Number(b.revision), req.admin.user);
      headers(reply);
      return reply.code(303).redirect('/admin/oauth');
    } catch (error) {
      return connections(req, reply, error instanceof BriefingOAuthError ? error.message : '回调配置无法保存', error.status || 500);
    }
  });
  // 待确认回调：信任须 TOTP（与手工保存回调一致），忽略只移出列表
  // 勾选的待确认回调以地址摘要提交（最多 20 个，每个 64 位十六进制），正文大小与回调地址无关
  admin.post('/admin/oauth/callbacks/candidates', { bodyLimit: 16384 }, (req, reply) => {
    try {
      const b = req.body || {};
      const keys = b.candidate === undefined ? [] : [b.candidate].flat();
      if (!keys.length) throw new BriefingOAuthError('invalid_request', '请先勾选要处理的待确认回调');
      if (keys.length > 20 || keys.some((key) => typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)))
        throw new BriefingOAuthError('invalid_request', '待确认回调无效，请刷新后重试');
      if (b.action === 'trust') {
        if (!totpSecret() || !checkTotp(b.code)) throw new BriefingOAuthError('access_denied', '请使用已配置验证器中的新 TOTP 验证码确认信任所选回调。', 403);
        if (typeof b.revision !== 'string' || !/^\d{1,10}$/.test(b.revision)) throw new BriefingOAuthError('invalid_request', '回调配置格式无效，请刷新后重试');
        oauth.trustCandidates(oauth.candidateUris(keys), Number(b.revision), req.admin.user);
      } else if (b.action === 'dismiss') {
        oauth.dismissCandidates(oauth.candidateUris(keys), req.admin.user);
      } else throw new BriefingOAuthError('invalid_request', '操作无效');
      headers(reply);
      return reply.code(303).redirect('/admin/oauth');
    } catch (error) {
      return connections(req, reply, error instanceof BriefingOAuthError ? error.message : '待确认回调无法处理', error.status || 500);
    }
  });
  admin.post('/admin/oauth/registration', (req, reply) => {
    if (req.body.action === 'open') oauth.openRegistration(req.admin.user);
    else if (req.body.action === 'close') oauth.closeRegistration(req.admin.user);
    else if (req.body.action === 'cleanup') eachInstance((o) => o.cleanUnregistered(req.admin.user));
    else throw new BriefingOAuthError('invalid_request', 'Invalid registration action');
    headers(reply);
    return reply.code(303).redirect('/admin/oauth');
  });
  admin.post('/admin/oauth/grants/:id/revoke', (req, reply) => {
    oauth.revokeGrant(req.params.id, req.admin.user);
    headers(reply);
    return reply.code(303).redirect('/admin/oauth');
  });
  for (const action of ['enable', 'disable', 'delete']) {
    admin.post(`/admin/oauth/clients/:id/${action}`, (req, reply) => {
      if (action === 'delete') {
        if (req.body.confirm !== 'delete') throw new BriefingOAuthError('invalid_request', 'Explicit deletion confirmation is required');
        eachInstance((o) => o.deleteClient(req.params.id, req.admin.user));
      } else eachInstance((o) => o.setClientEnabled(req.params.id, action === 'enable', req.admin.user));
      headers(reply);
      return reply.code(303).redirect('/admin/oauth');
    });
  }
  // ============ 报告发布资源（/mcp/reports）的授权管理 ============
  if (!reportOauth) return;
  const reportPage = (req, reply, title, body, status = 200) => {
    headers(reply);
    return sendHtml(reply, adminLayout({ ...ctx(req, reply), title, nav: 'reports', csrf: req.admin.csrf,
      body: html`<div class="page-head"><div><h1>${title}</h1><p>管理报告发布 MCP 客户端的授权。</p></div><a class="btn" href="/admin/oauth">返回 OAuth 管理</a></div><div class="oauth-admin">${body}</div>` }), status);
  };
  function reportConsentPage(req, reply, item, message = '', status = 200) {
    return reportPage(req, reply, 'MCP 报告发布授权确认', reportOAuthConsentBody({
      item, message, totpEnabled: Boolean(totpSecret()), csrf: req.admin.csrf,
    }), status);
  }
  admin.get('/admin/report-oauth/consent/:id', { config: CONSENT_CONFIG }, (req, reply) => {
    try { return reportConsentPage(req, reply, reportOauth.requestForSession(req.params.id, req.admin.sid)); }
    catch (error) { return reportPage(req, reply, '授权请求无效', html`<section class="panel"><p class="flash error" role="alert">${error instanceof BriefingOAuthError ? error.message : '授权请求无法处理'}</p></section>`, error.status || 500); }
  });
  admin.post('/admin/report-oauth/consent/:id', { bodyLimit: 16384, config: CONSENT_CONFIG }, (req, reply) => {
    headers(reply);
    let item;
    try {
      item = reportOauth.requestForSession(req.params.id, req.admin.sid);
      const approve = req.body?.decision === 'approve';
      if (!approve && req.body?.decision !== 'deny') throw new BriefingOAuthError('invalid_request', '请选择批准或拒绝');
      if (approve && !totpSecret()) throw new BriefingOAuthError('access_denied', '请先在后台安全设置中配置TOTP两步验证，再批准授权。', 403);
      if (approve && !checkTotp(req.body.code)) throw new BriefingOAuthError('access_denied', '验证码无效或已使用，请等待下一验证码。', 403);
      const result = reportOauth.consent(req.params.id, { sessionId: req.admin.sid, approve, scopes: array(req.body.scopes), offlineAccess: req.body.offline_access === '1', totpVerified: approve, actor: req.admin.user });
      return reply.code(303).redirect(result.redirect);
    } catch (error) {
      const message = error instanceof BriefingOAuthError ? error.message : '授权请求无法处理';
      return item ? reportConsentPage(req, reply, item, message, error.status || 500) : reportPage(req, reply, '授权请求无效', html`<section class="panel"><p class="flash error" role="alert">${message}</p></section>`, error.status || 500);
    }
  });
  const reportConnections = (req, reply, message = '', status = 200) => reportPage(req, reply, '报告发布 OAuth 授权', reportOAuthConnectionsBody({
    enabled: reportOauth.enabled, resource: reportOauth.resource, state: reportOauth.listConnections(),
    autoPublish: store ? store.reportMcpAutoPublish() : true, csrf: req.admin.csrf, message,
  }), status);
  admin.get('/admin/report-oauth', (req, reply) => reportConnections(req, reply));
  // 「MCP 发布自动上架」站点开关（默认开）：关闭后 MCP 提交全部转人工审核
  admin.post('/admin/report-oauth/auto-publish', (req, reply) => {
    if (!store) throw new BriefingOAuthError('temporarily_unavailable', '存储不可用', 503);
    store.setReportMcpAutoPublish(req.body?.enabled !== '0', req.admin.user);
    headers(reply);
    return reply.code(303).redirect('/admin/report-oauth');
  });
  admin.post('/admin/report-oauth/grants/:id/revoke', (req, reply) => {
    reportOauth.revokeGrant(req.params.id, req.admin.user);
    headers(reply);
    return reply.code(303).redirect('/admin/report-oauth');
  });
}

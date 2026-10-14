import { BriefingOAuthError } from '../services/briefing-oauth.js';
import { html } from '../lib/html.js';
import { layout } from '../views/layout.js';
import { createThrottle, clientKey } from '../lib/auth.js';

const MACHINE_CONFIG = { briefingMachine: true, briefingOAuth: true };
const CONSENT_CONFIG = { briefingOAuthConsent: true };
const array = (value) => value === undefined ? [] : Array.isArray(value) ? value : [value];
const errorJson = (error) => ({ error: error.error || 'server_error', error_description: error instanceof BriefingOAuthError ? error.message : 'OAuth request could not be processed' });

// OAuth is deliberately outside the report API and administrator authentication plugins.
export function registerBriefingOAuth(app, { oauth, config = {} } = {}) {
  if (!oauth?.enabled) return;
  app.register(async (machine) => {
    // Parser, MIME and authentication-method failures happen before service-level validation.
    const malformedGlobal = createThrottle({ max: 300, maxKeys: 1 });
    const malformedIp = createThrottle({ max: 60, maxKeys: 1024 });
    const metadataGlobal = createThrottle({ max: 300, maxKeys: 1 });
    const metadataIp = createThrottle({ max: 60, maxKeys: 1024 });
    const metadataLimit = async (req, reply) => {
      if (!metadataGlobal('*') || !metadataIp(clientKey(req.ip))) {
        return reply.code(429).header('Retry-After', '60').send({ error: 'temporarily_unavailable', error_description: 'Metadata request rate exceeded' });
      }
    };
    const malformedReply = (req, reply, error, status) => {
      if (!malformedGlobal('*') || !malformedIp(clientKey(req.ip))) {
        return reply.code(429).header('Retry-After', '60').send({ error: 'temporarily_unavailable', error_description: 'Request rate exceeded' });
      }
      return reply.code(status).send(error);
    };
    machine.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Pragma', 'no-cache');
      reply.header('Referrer-Policy', 'no-referrer');
      const canonical = new URL(oauth.issuer);
      if (String(req.headers.host || '').toLowerCase() !== canonical.host || req.protocol !== 'https') {
        return reply.code(403).send({ error: 'access_denied', error_description: 'Use the configured HTTPS OAuth origin' });
      }
      if (req.headers.origin) {
        const allowed = [oauth.issuer, ...(config.briefingsAllowedOrigins || [])];
        if (!allowed.includes(req.headers.origin)) return reply.code(403).send({ error: 'access_denied', error_description: 'Origin is not allowed' });
      }
    });
    machine.setErrorHandler((error, req, reply) => {
      const status = error.status || error.statusCode || 500;
      if (!(error instanceof BriefingOAuthError) && status < 500 && req.method === 'POST') {
        return malformedReply(req, reply, status === 413 ? { error: 'invalid_request', error_description: 'Request exceeds OAuth limit' } : { error: 'invalid_request', error_description: 'Malformed OAuth request' }, status);
      }
      if (status === 429) reply.header('Retry-After', '60');
      if (status === 413) return reply.code(413).send({ error: 'invalid_request', error_description: 'Request exceeds OAuth limit' });
      if (req.routeOptions?.url === '/oauth/authorize') {
        return reply.code(status).type('text/html; charset=utf-8').send(String(html`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>授权请求失败</title><p>${error instanceof BriefingOAuthError ? error.message : '授权请求无法处理'}</p></html>`));
      }
      return reply.code(status).send(errorJson(error));
    });
    machine.get('/.well-known/oauth-protected-resource/mcp/briefings', { config: MACHINE_CONFIG, preHandler: metadataLimit }, () => oauth.protectedResourceMetadata());
    machine.get('/.well-known/oauth-authorization-server', { config: MACHINE_CONFIG, preHandler: metadataLimit }, () => oauth.authorizationMetadata());
    machine.post('/oauth/register', { bodyLimit: 32768, config: MACHINE_CONFIG }, (req, reply) => {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return malformedReply(req, reply, { error: 'invalid_request', error_description: 'Registration requires application/json' }, 415);
      return reply.code(201).send(oauth.register(req.body, { ip: req.ip }));
    });
    machine.get('/oauth/authorize', { config: MACHINE_CONFIG }, (req, reply) => {
      const result = oauth.authorize(req.query, { ip: req.ip, queryBytes: Buffer.byteLength(req.url.split('?')[1] || '') });
      return reply.code(303).redirect(result.consentPath);
    });
    for (const endpoint of ['token', 'revoke']) {
      machine.post(`/oauth/${endpoint}`, { bodyLimit: 32768, config: MACHINE_CONFIG }, (req, reply) => {
        if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')) return malformedReply(req, reply, { error: 'invalid_request', error_description: 'Token requests require form-urlencoded data' }, 415);
        if (req.headers.authorization) return malformedReply(req, reply, { error: 'invalid_client', error_description: 'Only public-client authentication is supported' }, 401);
        const value = oauth[endpoint](req.body, { ip: req.ip });
        return endpoint === 'revoke' ? reply.code(200).send('') : value;
      });
    }
  });
}

// Must be registered inside app.js's existing administrator/CSRF plugin.
export function registerBriefingOAuthAdmin(admin, {
  oauth, briefings, ctx = () => ({}), sendHtml = (reply, value, status = 200) => reply.code(status).type('text/html; charset=utf-8').send(String(value)),
  totpSecret = () => '', checkTotp = () => false,
} = {}) {
  if (!oauth) return;
  const headers = (reply) => reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
  const page = (req, reply, title, body, status = 200) => {
    headers(reply);
    return sendHtml(reply, layout({ ...ctx(req, reply), title, noindex: true, body: html`<main class="container"><h1>${title}</h1>${body}<p><a href="/admin/briefings">返回简报管理</a></p></main>` }), status);
  };
  function csrf(req) { return html`<input type="hidden" name="_csrf" value="${req.admin.csrf}">`; }
  function consentPage(req, reply, item, message = '', status = 200) {
    const available = (briefings?.listFeeds?.() || []).filter((feed) => feed.channel_key === 'chatgpt' && feed.enabled);
    return page(req, reply, 'ChatGPT 简报授权确认', html`
      ${message ? html`<p role="alert">${message}</p>` : ''}
      <p>客户端自报名称：${item.clientName}（名称不能证明官方身份）</p>
      <p>回调域名：${new URL(item.redirectUri).hostname}</p><p>目标资源：${item.resource}</p>
      <p>请求权限：${item.scopes.join(' ')}</p>
      <form method="post" action="/admin/oauth/consent/${item.id}">
        ${csrf(req)}<input type="hidden" name="channel_key" value="chatgpt">
        <fieldset><legend>允许提交或查看的系列</legend>${available.map((feed) => html`<label><input type="checkbox" name="feed_ids" value="${feed.feed_id || feed.id}"> ${feed.name || feed.display_name || feed.feed_id || feed.id}</label>`)}</fieldset>
        <fieldset><legend>业务权限</legend>${item.scopes.filter((scope) => scope !== 'offline_access').map((scope) => html`<label><input type="checkbox" name="scopes" value="${scope}" checked> ${scope}</label>`)}</fieldset>
        ${item.scopes.includes('offline_access') ? html`<label><input type="checkbox" name="offline_access" value="1" checked> 允许离线刷新（闲置30天、首次授权起最长90天）</label>` : html`<p>此次未请求离线权限，不签发刷新令牌。</p>`}
        <p>批准必须已配置两步验证，并使用本次TOTP验证码。已用于登录的验证码不能重复使用，必要时等待下一验证码。</p>
        <label>本次验证码 <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"></label>
        <button name="decision" value="approve">批准所选权限</button><button name="decision" value="deny">拒绝</button>
      </form>`, status);
  }
  admin.get('/admin/oauth/consent/:id', { config: CONSENT_CONFIG }, (req, reply) => {
    try { return consentPage(req, reply, oauth.requestForSession(req.params.id, req.admin.sid)); }
    catch (error) { return page(req, reply, '授权请求无效', html`<p>${error instanceof BriefingOAuthError ? error.message : '授权请求无法处理'}</p>`, error.status || 500); }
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
      return item ? consentPage(req, reply, item, message, error.status || 500) : page(req, reply, '授权请求无效', html`<p>${message}</p>`, error.status || 500);
    }
  });
  admin.get('/admin/oauth', (req, reply) => {
    const state = oauth.listConnections();
    return page(req, reply, '简报 OAuth 连接', html`
      <p>唯一MCP地址：<code>${oauth.resource || '未启用：需要可信HTTPS PUBLIC_URL'}</code></p>
      <p>注册窗口：${state.registration.open ? '已开启，15分钟后自动关闭' : '已关闭'}</p>
      <form method="post" action="/admin/oauth/registration">${csrf(req)}<button name="action" value="open">开启15分钟注册窗口</button><button name="action" value="close">关闭注册窗口</button><button name="action" value="cleanup">清理一小时前从未授权的客户端</button></form>
      <p>首次连接：配置HTTPS与TOTP → 开注册窗口 → 在ChatGPT创建连接器 → 批准授权 → 手动验证回执。授权链到期或吊销后，沿用原client_id重新授权，无需重开注册窗口。</p>
      <h2>客户端</h2>${state.clients.map((client) => html`<article><p>${client.client_name} <code>${client.client_id}</code>；${client.first_authorized_at === null ? '从未授权' : '曾成功授权'}；${client.disabled_at === null ? '启用' : '停用'}</p>
        <form method="post" action="/admin/oauth/clients/${client.client_id}/${client.disabled_at === null ? 'disable' : 'enable'}">${csrf(req)}<button>${client.disabled_at === null ? '停用并吊销授权' : '恢复客户端（仍需重新授权）'}</button></form>
        <form method="post" action="/admin/oauth/clients/${client.client_id}/delete">${csrf(req)}<p>永久删除会吊销授权。ChatGPT可能缓存旧client_id；需先开注册窗口，再在ChatGPT删除并重建连接器。</p><label><input type="checkbox" name="confirm" value="delete" required> 确认永久删除</label><button>删除客户端</button></form></article>`)}
      <h2>授权链</h2>${state.grants.map((grant) => html`<article><p><code>${grant.grant_id}</code>；${grant.scope}；${grant.revoked_at !== null ? `已吊销：${grant.revoke_reason}` : `最长有效至${new Date(grant.absolute_expires_at).toISOString()}`}；${Object.values(JSON.parse(grant.reminders)).some((item) => item.failedAt) ? '通知发送失败，将重试' : ''}</p><form method="post" action="/admin/oauth/grants/${grant.grant_id}/revoke">${csrf(req)}<button>吊销授权（保留client_id以便重新授权）</button></form></article>`)}
      <p>刷新令牌轮换采用严格重放吊销。并发重试或响应丢失可能需要重新授权。请在绝对到期前按提醒重新授权。</p>`);
  });
  admin.post('/admin/oauth/registration', (req, reply) => {
    if (req.body.action === 'open') oauth.openRegistration(req.admin.user);
    else if (req.body.action === 'close') oauth.closeRegistration(req.admin.user);
    else if (req.body.action === 'cleanup') oauth.cleanUnregistered(req.admin.user);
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
        oauth.deleteClient(req.params.id, req.admin.user);
      } else oauth.setClientEnabled(req.params.id, action === 'enable', req.admin.user);
      headers(reply);
      return reply.code(303).redirect('/admin/oauth');
    });
  }
}

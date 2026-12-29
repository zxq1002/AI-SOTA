// MCP 服务后台管理：总览、两服务授权/客户端、共享客户端与回调、报告发布设置。
// 管理 URL 统一在 /admin/mcp；授权确认页仍保留在 /admin/*/consent/:id。
import { adminLayout } from '../views/admin.js';
import { html } from '../lib/html.js';
import { BriefingOAuthError } from '../services/briefing-oauth.js';
import { validateCallbackLines } from './briefing-oauth.js';
import { filterGrants, mergeMcpClients, parseClientFilter, sanitizeClientFilter, serviceSummary, clientsForService } from '../lib/mcp-admin.js';
import { REPORT_BUSINESS_SCOPES } from '../services/report-oauth.js';
import {
  mcpTopTabs, serviceTabs, mcpOverviewBody, mcpServiceOverviewBody, reportCategoriesPanel,
  mcpAuthorizationsBody, mcpAccessClientsBody, mcpClientsBody, mcpReportSettingsBody,
} from '../views/mcp.js';

const BRIEFING_SCOPES = ['briefings:submit', 'briefings:read-own'];
const REPORT_SCOPES = REPORT_BUSINESS_SCOPES;

export function registerMcpAdmin(admin, {
  oauth, reportOauth, briefings, store, ctx = () => ({}),
  sendHtml = (reply, value, status = 200) => reply.code(status).type('text/html; charset=utf-8').send(String(value)),
  totpSecret = () => '', checkTotp = () => false, tx = (fn) => fn(),
} = {}) {
  if (!oauth) return;
  const actor = (req) => req.admin.user;
  const eachInstance = (fn) => { const out = [fn(oauth)]; if (reportOauth) out.push(fn(reportOauth)); return out; };
  const both = (fn) => tx(() => eachInstance(fn));
  const state = () => {
    const briefing = oauth.listConnections();
    const report = reportOauth ? reportOauth.listConnections() : { clients: [], grants: [] };
    return { briefing, report, merged: mergeMcpClients(briefing, report) };
  };
  const render = (req, reply, { title, active, service, sub, body, status = 200 }) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'same-origin');
    const tabs = [mcpTopTabs(active), service ? serviceTabs(service, sub || 'overview') : ''];
    return sendHtml(reply, adminLayout({
      ...ctx(req, reply), title, nav: 'mcp', csrf: req.admin.csrf,
      body: html`${tabs}${body}`,
    }), status);
  };
  const overview = (req, reply) => {
    const data = state();
    return render(req, reply, {
      title: 'MCP 服务', active: 'overview',
      body: mcpOverviewBody({
        briefing: { enabled: Boolean(oauth.enabled), resource: oauth.resource || '未配置', scopes: BRIEFING_SCOPES, summary: serviceSummary(data.briefing, 'briefing') },
        report: { enabled: Boolean(reportOauth?.enabled), resource: reportOauth?.resource || '未配置', scopes: REPORT_SCOPES, summary: serviceSummary(data.report, 'report') },
        autoPublish: store ? store.reportMcpAutoPublish() : true,
        sourceCount: briefings ? briefings.listChannels().length : 0,
        fixedTokens: briefings ? briefings.listTokens() : [],
        clients: data.merged.clients,
      }),
    });
  };
  admin.get('/admin/mcp', overview);

  admin.get('/admin/mcp/briefings', (req, reply) => {
    const data = state();
    return render(req, reply, {
      title: '科技资讯简报 MCP', active: 'briefing', service: 'briefing', sub: 'overview',
      body: mcpServiceOverviewBody({
        service: 'briefing', enabled: Boolean(oauth.enabled), resource: oauth.resource || '未配置', scopes: BRIEFING_SCOPES,
        summary: serviceSummary(data.briefing, 'briefing'),
        extra: [['来源', `${briefings ? briefings.listChannels().length : 0} 个`], ['固定令牌', `${briefings ? briefings.listTokens().length : 0} 个`]],
      }),
    });
  });

  admin.get('/admin/mcp/briefings/authorizations', (req, reply) => {
    const data = state();
    const filter = parseClientFilter(req.query?.client);
    const client = filter.valid ? filter.value : '';
    const clientName = data.merged.clients.find((c) => c.client_id === client)?.client_name || '';
    const grants = filter.provided ? (filter.valid ? filterGrants(data.briefing.grants, client) : []) : data.briefing.grants;
    return render(req, reply, {
      title: '科技资讯简报 MCP · 授权管理', active: 'briefing', service: 'briefing', sub: 'authorizations',
      body: mcpAuthorizationsBody({
        service: 'briefing', enabled: oauth.enabled, resource: oauth.resource,
        grants, clientFilter: client, clientFilterProvided: filter.provided, clientFilterInvalid: filter.provided && !filter.valid,
        clientName, csrf: req.admin.csrf,
      }),
    });
  });

  admin.get('/admin/mcp/briefings/clients', (req, reply) => {
    const data = state();
    return render(req, reply, {
      title: '科技资讯简报 MCP · 接入客户端', active: 'briefing', service: 'briefing', sub: 'clients',
      body: mcpAccessClientsBody({ service: 'briefing', clients: clientsForService(data.merged.clients, 'briefing') }),
    });
  });

  admin.get('/admin/mcp/reports', (req, reply) => {
    const data = state();
    return render(req, reply, {
      title: '报告发布 MCP', active: 'report', service: 'report', sub: 'overview',
      body: html`${mcpServiceOverviewBody({
        service: 'report', enabled: Boolean(reportOauth?.enabled), resource: reportOauth?.resource || '未配置', scopes: REPORT_SCOPES,
        summary: serviceSummary(data.report, 'report'),
        extra: [['自动上架', store && store.reportMcpAutoPublish() ? '已开启' : '已关闭']],
      })}${reportCategoriesPanel()}`,
    });
  });

  admin.get('/admin/mcp/reports/authorizations', (req, reply) => {
    const data = state();
    const filter = parseClientFilter(req.query?.client);
    const client = filter.valid ? filter.value : '';
    const clientName = data.merged.clients.find((c) => c.client_id === client)?.client_name || '';
    const grants = filter.provided ? (filter.valid ? filterGrants(data.report.grants, client) : []) : data.report.grants;
    return render(req, reply, {
      title: '报告发布 MCP · 授权管理', active: 'report', service: 'report', sub: 'authorizations',
      body: mcpAuthorizationsBody({
        service: 'report', enabled: Boolean(reportOauth?.enabled), resource: reportOauth?.resource || '',
        grants, clientFilter: client, clientFilterProvided: filter.provided, clientFilterInvalid: filter.provided && !filter.valid,
        clientName, csrf: req.admin.csrf,
      }),
    });
  });

  admin.get('/admin/mcp/reports/clients', (req, reply) => {
    const data = state();
    return render(req, reply, {
      title: '报告发布 MCP · 接入客户端', active: 'report', service: 'report', sub: 'clients',
      body: mcpAccessClientsBody({ service: 'report', clients: clientsForService(data.merged.clients, 'report') }),
    });
  });

  admin.get('/admin/mcp/reports/settings', (req, reply) => {
    return render(req, reply, {
      title: '报告发布 MCP · 发布设置', active: 'report', service: 'report', sub: 'settings',
      body: mcpReportSettingsBody({ autoPublish: store ? store.reportMcpAutoPublish() : true, csrf: req.admin.csrf }),
    });
  });

  const clientsPage = (req, reply, message = '', status = 200) => {
    const data = state();
    return render(req, reply, {
      title: 'MCP 客户端与回调', active: 'clients',
      body: mcpClientsBody({
        clients: data.merged.clients, registration: data.briefing.registration,
        callbacks: data.briefing.trustedRedirects || { revision: 0, uris: [] },
        candidates: data.briefing.callbackCandidates || [], totpEnabled: Boolean(totpSecret()),
        enabled: oauth.enabled, issuer: oauth.issuer, csrf: req.admin.csrf, message,
      }),
      status,
    });
  };
  admin.get('/admin/mcp/clients', (req, reply) => clientsPage(req, reply));

  admin.post('/admin/mcp/clients/registration', (req, reply) => {
    const action = req.body?.action;
    if (action === 'open') oauth.openRegistration(actor(req));
    else if (action === 'close') oauth.closeRegistration(actor(req));
    else if (action === 'cleanup') eachInstance((instance) => instance.cleanUnregistered(actor(req)));
    else throw new BriefingOAuthError('invalid_request', 'Invalid registration action');
    return reply.code(303).redirect('/admin/mcp/clients');
  });

  admin.post('/admin/mcp/clients/callbacks', { bodyLimit: 131072 }, (req, reply) => {
    try {
      if (!totpSecret() || !checkTotp(req.body?.code)) throw new BriefingOAuthError('access_denied', '请使用已配置验证器中的新 TOTP 验证码确认回调配置。', 403);
      const b = req.body || {};
      if (typeof b.trusted_redirects !== 'string' || typeof b.revision !== 'string' || !/^\d{1,10}$/.test(b.revision))
        throw new BriefingOAuthError('invalid_request', '回调配置格式无效，请刷新后重试');
      oauth.setTrustedRedirects(validateCallbackLines(b.trusted_redirects), Number(b.revision), actor(req));
      return reply.code(303).redirect('/admin/mcp/clients');
    } catch (error) {
      return clientsPage(req, reply, error instanceof BriefingOAuthError ? error.message : '回调配置无法保存', error.status || 500);
    }
  });

  // 待确认回调：信任须 TOTP，忽略无需验证码
  admin.post('/admin/mcp/clients/callbacks/candidates', { bodyLimit: 16384 }, (req, reply) => {
    try {
      const b = req.body || {};
      const keys = b.candidate === undefined ? [] : [b.candidate].flat();
      if (!keys.length) throw new BriefingOAuthError('invalid_request', '请先勾选要处理的待确认回调');
      if (keys.length > 20 || keys.some((key) => typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)))
        throw new BriefingOAuthError('invalid_request', '待确认回调无效，请刷新后重试');
      if (b.action === 'trust') {
        if (!totpSecret() || !checkTotp(b.code)) throw new BriefingOAuthError('access_denied', '请使用已配置验证器中的新 TOTP 验证码确认信任所选回调。', 403);
        if (typeof b.revision !== 'string' || !/^\d{1,10}$/.test(b.revision)) throw new BriefingOAuthError('invalid_request', '回调配置格式无效，请刷新后重试');
        oauth.trustCandidates(oauth.candidateUris(keys), Number(b.revision), actor(req));
      } else if (b.action === 'dismiss') {
        oauth.dismissCandidates(oauth.candidateUris(keys), actor(req));
      } else throw new BriefingOAuthError('invalid_request', '操作无效');
      return reply.code(303).redirect('/admin/mcp/clients');
    } catch (error) {
      return clientsPage(req, reply, error instanceof BriefingOAuthError ? error.message : '待确认回调无法处理', error.status || 500);
    }
  });

  // 共享客户端：启停用外层事务包住两侧，避免一审成功一侧失败；删除只删共享行并级联两侧授权
  for (const action of ['enable', 'disable']) {
    admin.post(`/admin/mcp/clients/:id/${action}`, (req, reply) => {
      both((instance) => instance.setClientEnabled(req.params.id, action === 'enable', actor(req)));
      return reply.code(303).redirect('/admin/mcp/clients');
    });
  }
  admin.post('/admin/mcp/clients/:id/delete', (req, reply) => {
    if (req.body?.confirm !== 'delete') throw new BriefingOAuthError('invalid_request', 'Explicit deletion confirmation is required');
    oauth.deleteClient(req.params.id, actor(req));
    return reply.code(303).redirect('/admin/mcp/clients');
  });

  const backTo = (base, client) => `${base}${client ? `?client=${encodeURIComponent(client)}` : ''}`;
  admin.post('/admin/mcp/briefings/authorizations/:id/revoke', (req, reply) => {
    const client = sanitizeClientFilter(req.body?.client);
    oauth.revokeGrant(req.params.id, actor(req));
    return reply.code(303).redirect(backTo('/admin/mcp/briefings/authorizations', client));
  });
  // 只有注入报告实例时才注册报告吊销入口；避免独立挂载简报实例时静默返回 303。
  if (reportOauth) admin.post('/admin/mcp/reports/authorizations/:id/revoke', (req, reply) => {
    const client = sanitizeClientFilter(req.body?.client);
    reportOauth.revokeGrant(req.params.id, actor(req));
    return reply.code(303).redirect(backTo('/admin/mcp/reports/authorizations', client));
  });

  admin.post('/admin/mcp/reports/settings', (req, reply) => {
    if (!store) throw new BriefingOAuthError('temporarily_unavailable', '存储不可用', 503);
    store.setReportMcpAutoPublish(req.body?.enabled !== '0', actor(req));
    return reply.code(303).redirect('/admin/mcp/reports/settings');
  });
}

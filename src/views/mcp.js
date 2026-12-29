// MCP 服务后台视图：总览、服务页、授权、接入客户端与共享客户端。
import { html, raw, dateTime } from '../lib/html.js';
import { callbackCandidateKey } from '../services/briefing-oauth.js';
import { REPORT_MCP_TOOL_REGISTRY, REPORT_MCP_TOOLS } from '../content/report-mcp-tools.js';
import { reportScopeLabel } from './report-oauth.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
export const REPORT_SCOPE_GUIDE = 'reports:publish 发布报告解读（仅可更新公开解读，私有报告始终拒绝） · reports:read 检索和阅读公开报告、查询格式规约与报告状态 · reports:private:read 读取已上架私密报告（需基础读取）（仅在 OAuth 同意页显式勾选并经 TOTP 确认后授予，撤销需整条吊销授权）';
const at = (ms) => ms ? `${dateTime(new Date(ms).toISOString())}（北京时间）` : '—';
const badge = (ok, on, off) => html`<span class="badge ${ok ? 'ok' : 'off'}">${ok ? on : off}</span>`;
const clientHref = (id) => `/admin/mcp/clients#client-${encodeURIComponent(id)}`;

export function mcpTopTabs(active) {
  const tab = (key, href, label) => html`<a class="btn" href="${href}" ${active === key ? raw('aria-current="page"') : ''}>${label}</a>`;
  return html`<nav class="briefing-admin-tabs" aria-label="MCP 服务">${tab('overview', '/admin/mcp', '总览')}${tab('briefing', '/admin/mcp/briefings', '科技资讯简报 MCP')}${tab('report', '/admin/mcp/reports', '报告发布 MCP')}${tab('clients', '/admin/mcp/clients', '客户端与回调')}</nav>`;
}

export function serviceTabs(service, active) {
  const base = service === 'briefing' ? '/admin/mcp/briefings' : '/admin/mcp/reports';
  const tabs = [['overview', '概览'], ['authorizations', '授权管理'], ['clients', '接入客户端'],
    service === 'briefing' ? ['sources', '来源与推送'] : ['settings', '发布设置']];
  return html`<nav class="briefing-admin-tabs" aria-label="${service === 'briefing' ? '科技资讯简报 MCP' : '报告发布 MCP'}">${tabs.map(([key, label]) => html`<a class="btn" href="${base}${key === 'overview' ? '' : `/${key}`}" ${active === key ? raw('aria-current="page"') : ''}>${label}</a>`)}</nav>`;
}

function serviceCard({ title, address, scopes, enabled = true, lines, actions }) {
  return html`<section class="panel">
    <div class="page-head"><div><h2>${title}</h2><p class="desc"><code>${address}</code></p></div>${badge(enabled, '已启用', '未配置')}</div>
    <dl class="oauth-facts"><dt>权限</dt><dd>${scopes.join(' · ')}</dd>${lines.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
    <div class="form-actions">${actions.map(([href, label, primary]) => html`<a class="btn ${primary ? 'primary' : ''}" href="${href}">${label}</a>`)}</div>
  </section>`;
}

export function mcpOverviewBody({ briefing, report, autoPublish, sourceCount, fixedTokens, clients }) {
  const totalClients = clients.length;
  const briefingClients = clients.filter((c) => c.has_briefing).length;
  const reportClients = clients.filter((c) => c.has_report).length;
  const activeTokens = fixedTokens.filter((t) => !t.revoked_at && !t.disabled_at && !(t.expires_at && Date.parse(t.expires_at) <= Date.now())).length;
  return html`
    <div class="page-head"><div><h1>MCP 服务</h1><p>两个 MCP 服务共用客户端注册与回调信任；授权、令牌与权限按服务隔离。停用或删除客户端会同时影响两个服务。</p></div></div>
    ${serviceCard({
      title: '科技资讯简报 MCP',
      enabled: briefing.enabled,
      address: briefing.resource,
      scopes: briefing.scopes,
      lines: [
        ['OAuth', `客户端 ${briefing.summary.clients} · 现存授权 ${briefing.summary.existing} · 待兑换 ${briefing.summary.awaiting} · 最近令牌 ${at(briefing.summary.lastTokenAt)}`],
        ['固定令牌', `${fixedTokens.length} 个（有效 ${activeTokens}）`],
        ['来源 / 策略', `${sourceCount} 个来源 · 按系列策略`],
      ],
      actions: [['/admin/mcp/briefings', '进入服务', true], ['/admin/mcp/briefings/authorizations', '授权管理'], ['/admin/mcp/briefings/sources', '来源与推送'], ['/admin/mcp/briefings/clients', '接入客户端']],
    })}
    ${serviceCard({
      title: '报告发布 MCP',
      enabled: report.enabled,
      address: report.resource,
      scopes: report.scopes,
      lines: [
        ['OAuth', `客户端 ${report.summary.clients} · 现存授权 ${report.summary.existing} · 待兑换 ${report.summary.awaiting} · 最近令牌 ${at(report.summary.lastTokenAt)}`],
        ['已开放分类', '报告解读（interpretation）'],
        ['权限说明', REPORT_SCOPE_GUIDE],
        ['自动上架', badge(autoPublish, '已开启', '已关闭')],
      ],
      actions: [['/admin/mcp/reports', '进入服务', true], ['/admin/mcp/reports/authorizations', '授权管理'], ['/admin/mcp/reports/settings', '发布设置'], ['/admin/mcp/reports/clients', '接入客户端']],
    })}
    <section class="panel"><h2>共享能力</h2><p class="desc">客户端注册表与回调信任由两个 MCP 服务共用；停用或删除客户端会同时影响两个服务。</p>
      <dl class="oauth-facts"><dt>客户端</dt><dd>${totalClients} 个（简报 ${briefingClients} · 报告 ${reportClients}）</dd><dt>注册窗口</dt><dd>在<a href="/admin/mcp/clients">客户端与回调</a>页管理</dd><dt>受信回调</dt><dd>在<a href="/admin/mcp/clients">客户端与回调</a>页管理</dd></dl>
    </section>`;
}

export function mcpServiceOverviewBody({ service, resource, scopes, enabled = true, summary, extra = [] }) {
  const base = service === 'briefing' ? '/admin/mcp/briefings' : '/admin/mcp/reports';
  return html`
    <div class="page-head"><div><h1>${service === 'briefing' ? '科技资讯简报 MCP' : '报告发布 MCP'}</h1><p class="desc">统一 MCP 服务地址与 OAuth 授权；客户端注册表与回调信任与另一个服务共享。</p></div></div>
    ${serviceCard({
      title: '服务概览',
      enabled,
      address: resource,
      scopes,
      lines: [
        ['OAuth', `客户端 ${summary.clients} · 现存授权 ${summary.existing} · 待兑换 ${summary.awaiting} · 最近令牌 ${at(summary.lastTokenAt)}`],
        ...(service === 'report' ? [['权限说明', REPORT_SCOPE_GUIDE]] : []),
        ...extra,
      ],
      actions: [[`${base}/authorizations`, '授权管理', true], [`${base}/clients`, '接入客户端'], ['/admin/mcp/clients', '共享客户端与回调']],
    })}`;
}

const joinCodes = (names) => names.map((name) => html`<code>${name}</code>`).reduce((acc, item, i) => i ? html`${acc}${' '}${item}` : item, '');

export function reportCategoriesPanel({ registry = REPORT_MCP_TOOL_REGISTRY, tools = REPORT_MCP_TOOLS } = {}) {
  const categories = registry.filter((entry) => entry.category);
  const defined = new Set(tools.map((tool) => tool.name));
  const common = [];
  const seen = new Set();
  for (const entry of registry) {
    if (entry.category !== null) continue;
    for (const name of entry.tools || []) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (defined.has(name)) common.push(name);
    }
  }
  const commonTools = common.length ? html`${joinCodes(common)}（跨分类）` : '';
  return html`<section class="panel"><h2>已开放分类</h2><p class="desc">报告类型通过不同 tools 区分，MCP 服务地址与 OAuth 授权保持不变。未登记工具的分类不会出现在这里，也不能经 MCP 发布。</p>
    ${categories.map((entry) => {
      const categoryTools = tools.filter((tool) => entry.tools.includes(tool.name));
      return html`<article class="oauth-connection"><div class="page-head"><strong>${entry.category === 'interpretation' ? '报告解读' : entry.category}</strong>${badge(true, '已开放', '')}</div>
        <dl class="oauth-facts"><dt>分类标识</dt><dd><code>${entry.category}</code></dd><dt>工具</dt><dd>${joinCodes(categoryTools.map((tool) => tool.name))}</dd><dt>通用工具</dt><dd>${commonTools}</dd><dt>权限</dt><dd>分类发布 <code>reports:publish</code> · 通用读取 <code>reports:read</code> · 私密读取（需通用读取） <code>reports:private:read</code></dd></dl></article>`;
    })}
  </section>`;
}

function permissionName(service, scope) {
  const names = service === 'briefing'
    ? { 'briefings:submit': '提交简报', 'briefings:read-own': '查询自身简报', offline_access: '离线刷新' }
    : null;
  return names ? names[scope] || scope : reportScopeLabel(scope);
}
const REVOCATION_REASONS = {
  authorization_code_replay: '检测到授权码重复使用，请重新授权',
  refresh_token_replay: '检测到旧刷新凭据重复使用，请重新授权',
  client_revocation: '连接器已撤销授权',
  administrator_revocation: '管理员已吊销授权',
  client_disabled: '客户端已停用',
  client_deleted: '客户端已删除',
  database_restore: '数据库恢复后已安全停用授权',
};
const revocationReason = (reason) => Object.hasOwn(REVOCATION_REASONS, reason) ? REVOCATION_REASONS[reason] : '授权已失效，请重新授权';
const grantStatus = (grant) => {
  if (grant.revoked_at !== null) return `已吊销：${revocationReason(grant.revoke_reason)}`;
  if (grant.expired_reason === 'no_refresh') return grant.access_expires_at ? `已过期：未获离线刷新权限，访问令牌于 ${at(grant.access_expires_at)}失效后无法续期，需重新授权` : '已过期：未获离线刷新权限，授权码未兑换即失效，需重新授权';
  if (grant.expired_reason === 'idle') return `已过期：闲置超过 30 天，于 ${at(grant.idle_expires_at)}失效，需重新授权`;
  if (grant.expired) return `已过期：已满最长有效期，于 ${at(grant.absolute_expires_at)}失效，需重新授权`;
  if (grant.awaiting_exchange) return `待兑换：授权码 ${at(grant.code_expires_at)}前有效，客户端兑换后生效`;
  if (!grant.offline_access) return `未获离线刷新权限：访问令牌于 ${at(grant.access_expires_at)}失效后需重新授权`;
  return `最长有效至 ${at(grant.absolute_expires_at)}`;
};

export function mcpAuthorizationsBody({ service, enabled, resource, grants, clientFilter, clientFilterProvided = false, clientFilterInvalid = false, clientName, csrf, message }) {
  const base = service === 'briefing' ? '/admin/mcp/briefings' : '/admin/mcp/reports';
  const revoke = service === 'briefing' ? (id) => `/admin/mcp/briefings/authorizations/${encodeURIComponent(id)}/revoke` : (id) => `/admin/mcp/reports/authorizations/${encodeURIComponent(id)}/revoke`;
  const grantItem = (grant) => html`<article class="oauth-connection">
    <dl class="oauth-facts"><dt>授权 ID</dt><dd><code>${grant.grant_id}</code></dd><dt>客户端</dt><dd><a href="${clientHref(grant.client_id)}">${grant.client_name || ''} · <code>${grant.client_id}</code></a></dd>
      ${service === 'briefing' ? html`<dt>来源 / 系列</dt><dd>${grant.channel_name || grant.channel_key || ''} · ${(grant.feed_names || []).join('、')}</dd>` : ''}
      <dt>允许权限</dt><dd>${grant.scope.split(' ').map((s) => permissionName(service, s)).join('、')}</dd><dt>离线刷新</dt><dd>${grant.offline_access ? '已允许（闲置 30 天、首次授权起最长 90 天）' : '未请求：没有刷新令牌，访问令牌约 1 小时后失效'}</dd><dt>状态</dt><dd>${grantStatus(grant)}</dd></dl>
    ${grant.revoked_at === null && !grant.expired ? html`<form class="form-actions" method="post" action="${revoke(grant.grant_id)}">${csrfField(csrf)}${clientFilter ? html`<input type="hidden" name="client" value="${clientFilter}">` : ''}<button class="btn danger" data-confirm="确认吊销授权">吊销授权</button><span class="hint">保留客户端 ID，方便重新授权。</span></form>` : ''}
  </article>`;
  const active = grants.filter((g) => g.revoked_at === null && !g.expired);
  const ended = grants.filter((g) => g.revoked_at !== null || g.expired);
  return html`
    ${message ? html`<p class="flash error" role="alert">${message}</p>` : ''}
    <div class="page-head"><div><h1>${service === 'briefing' ? '科技资讯简报 MCP · 授权管理' : '报告发布 MCP · 授权管理'}</h1><p>授权确认与吊销按服务隔离；客户端注册与回调信任在共享页维护。</p></div><a class="btn" href="/admin/mcp/clients">客户端与回调</a></div>
    <section class="panel"><h2>连接地址</h2><p class="desc">${service === 'briefing' ? '科技资讯简报 MCP 的 OAuth 资源地址。实际权限由管理员批准的来源与系列决定。' : '报告发布 MCP 的 OAuth 资源地址。授权由管理员在确认页批准；reports:private:read 可读取全部已上架私密报告，需同时具备 reports:read，仅在同意页显式勾选并经 TOTP 确认后授予，撤销须整条吊销该授权。'}</p>
      ${enabled ? html`<div class="token-once">${resource}</div>` : html`<p class="flash error" role="alert">尚未配置可信的 HTTPS 站点地址，OAuth 连接暂不可用。</p>`}
      ${service === 'report' ? html`<p class="hint">授权记录按实际 grant 展示权限；旧授权不含 reports:private:read 时仅能读取公开报告，如需私有权限须重新授权；去掉长期私有权限须吊销整条授权。</p>` : ''}
    </section>
    ${clientFilterProvided ? (clientFilterInvalid ? html`<p class="flash">筛选参数无效，已显示空结果 · <a href="${base}/authorizations">清除筛选</a></p>` : html`<p class="flash">正在筛选客户端：<strong>${clientName || clientFilter}</strong> · <code>${clientFilter}</code> · <a href="${base}/authorizations">清除筛选</a></p>`) : ''}
    <section class="panel"><h2>授权记录</h2><p class="desc">公开客户端刷新时轮换 refresh token 并严格检测重放；机密客户端保持同一 refresh token 并滑动过期。授权确认页需 TOTP。</p>
      ${grants.length ? html`${active.length ? html`<div class="oauth-list">${active.map(grantItem)}</div>` : html`<p class="oauth-empty">当前没有有效授权。</p>`}${ended.length ? html`<details class="fold oauth-revoked"><summary>已失效的授权（吊销或过期，${ended.length}）</summary><div class="oauth-list">${ended.map(grantItem)}</div></details>` : ''}` : html`<p class="oauth-empty">${clientFilter ? '该客户端暂无授权记录。' : '尚无授权记录。外部 Agent 发起连接后，到确认页批准。'}</p>`}
    </section>`;
}

export function mcpAccessClientsBody({ service, clients }) {
  const base = service === 'briefing' ? '/admin/mcp/briefings' : '/admin/mcp/reports';
  return html`
    <div class="page-head"><div><h1>${service === 'briefing' ? '科技资讯简报 MCP · 接入客户端' : '报告发布 MCP · 接入客户端'}</h1><p>共享客户端注册表中，有本服务授权或令牌记录的客户端。仅作查看；停用、删除与回调在<a href="/admin/mcp/clients">客户端与回调</a>页统一管理。</p></div></div>
    ${clients.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>客户端</th><th>状态</th><th>本服务授权</th><th>另一服务</th><th>最近令牌</th><th>操作</th></tr></thead><tbody>
      ${clients.map((c) => html`<tr><td class="title-cell"><strong>${c.client_name}</strong><span class="sub"><code>${c.client_id}</code></span></td>
        <td>${badge(c.disabled_at === null, '启用', '已停用')}</td>
        <td>现存 ${service === 'briefing' ? c.briefing_existing : c.report_existing} · 待兑换 ${service === 'briefing' ? c.briefing_awaiting : c.report_awaiting}</td>
        <td>${service === 'briefing' ? `报告 现存 ${c.report_existing}` : `简报 现存 ${c.briefing_existing}`}</td>
        <td>${at(service === 'briefing' ? c.briefing_last_token_at : c.report_last_token_at)}</td>
        <td><div class="row-actions"><a class="btn sm" href="${base}/authorizations?client=${encodeURIComponent(c.client_id)}">查看授权</a><a class="btn sm" href="${clientHref(c.client_id)}">共享客户端</a></div></td></tr>`)}
    </tbody></table></div>` : html`<div class="panel empty"><strong>尚无客户端接入本服务</strong><a href="/admin/mcp/clients">到客户端与回调页开启注册窗口</a>，再在客户端发起连接。</div>`}`;
}

export function mcpClientsBody({ clients, registration, callbacks, candidates, totpEnabled, enabled, issuer = '', csrf, message }) {
  const registrationPanel = html`<section class="panel"><h2>注册窗口 ${badge(Boolean(registration.open), '已开启', '已关闭')}</h2>
    <p class="desc">${registration.open ? `将于 ${at(registration.expiresAt)} 自动关闭（北京时间）。` : '仅在首次创建或重建连接器时开启，15 分钟后自动关闭。'}</p>
    ${!totpEnabled ? html`<p class="hint">请先启用两步验证，再开启注册窗口。</p>` : ''}
    <form class="form-actions" method="post" action="/admin/mcp/clients/registration">${csrfField(csrf)}
      ${registration.open ? html`<button class="btn" name="action" value="close">关闭注册窗口</button>` : html`<button class="btn primary" name="action" value="open" ${enabled && totpEnabled ? '' : raw('disabled')}>开启 15 分钟注册窗口</button>`}
      <button class="btn" name="action" value="cleanup">清理一小时前从未授权的客户端</button>
    </form>
  </section>`;
  const nameCounts = new Map();
  for (const client of clients) nameCounts.set(client.client_name, (nameCounts.get(client.client_name) || 0) + 1);
  const sameName = (client) => (nameCounts.get(client.client_name) || 0) > 1;
  const clientItem = (client) => html`<article class="oauth-connection" id="client-${encodeURIComponent(client.client_id)}">
    <div class="page-head"><strong>${client.client_name}</strong>${sameName(client) ? html`<span class="badge warn" title="同名仅按客户端自报名称提示；身份仍以 client_id 区分">同名客户端 ${nameCounts.get(client.client_name)} 个</span>` : ''}${badge(client.disabled_at === null, '启用', '停用')}</div>
    <dl class="oauth-facts"><dt>客户端 ID</dt><dd><code>${client.client_id}</code></dd>
      <dt>客户端认证</dt><dd>${client.token_endpoint_auth_method === 'client_secret_basic' ? '机密客户端 · HTTP Basic' : '公共客户端 · none'}</dd>
      <dt>回调地址</dt><dd class="oauth-code">${JSON.parse(client.redirect_uris || '[]').join('、')}</dd>
      <dt>注册时间</dt><dd>${at(client.created_at)}</dd>
      <dt>简报授权</dt><dd>现存 ${client.briefing_existing} · 待兑换 ${client.briefing_awaiting}</dd>
      <dt>报告授权</dt><dd>现存 ${client.report_existing} · 待兑换 ${client.report_awaiting}</dd>
      <dt>最近令牌</dt><dd>简报 ${at(client.briefing_last_token_at)} · 报告 ${at(client.report_last_token_at)}</dd>
    </dl>
    <div class="form-actions">
      <a class="btn sm" href="/admin/mcp/briefings/authorizations?client=${encodeURIComponent(client.client_id)}">查看简报授权</a>
      <a class="btn sm" href="/admin/mcp/reports/authorizations?client=${encodeURIComponent(client.client_id)}">查看报告授权</a>
      <form class="inline" method="post" action="/admin/mcp/clients/${encodeURIComponent(client.client_id)}/${client.disabled_at === null ? 'disable' : 'enable'}">${csrfField(csrf)}<button class="btn" data-confirm="${client.disabled_at === null ? '确认停用并吊销两个服务的授权' : '确认恢复客户端'}">${client.disabled_at === null ? '停用（影响两个服务）' : '恢复客户端'}</button></form>
    </div>
    <details class="fold"><summary>永久删除客户端</summary><form method="post" action="/admin/mcp/clients/${encodeURIComponent(client.client_id)}/delete">${csrfField(csrf)}<p class="hint">删除会吊销两个服务的授权；客户端可能缓存旧 ID（例如 ChatGPT），需先开注册窗口，再在客户端删除并重建连接器。</p><label class="check"><input type="checkbox" name="confirm" value="delete" required> 确认永久删除</label><div class="form-actions"><button class="btn danger" data-confirm="确认永久删除">删除客户端</button></div></form></details>
  </article>`;
  return html`
    ${message ? html`<p class="flash error" role="alert">${message}</p>` : ''}
    <div class="page-head"><div><h1>MCP 客户端与回调</h1><p>客户端注册表与回调信任由两个 MCP 服务共用；授权、令牌与权限按服务隔离。停用或删除客户端会同时影响两个服务。</p></div></div>
    <section class="panel"><h2>连接前提</h2><dl class="oauth-facts"><dt>HTTPS 站点地址</dt><dd>${enabled ? issuer : '未配置'}</dd><dt>两步验证</dt><dd>${totpEnabled ? '已启用' : html`未启用 · <a href="/admin/settings#security">去启用</a>`}</dd></dl><p class="hint">HTTPS 地址在部署环境中配置（PUBLIC_URL 或 DOMAIN）；批准授权与保存回调需 TOTP。</p></section>
    ${registrationPanel}
    <section class="panel"><h2>受信客户端回调</h2><p class="desc">回调地址属于 OAuth 客户端，与具体服务无关。已内置 ChatGPT 的受限 HTTPS 回调规则；其他客户端的回调未登记时，可在注册窗口内发起连接，从待确认列表信任，也可手动登记。支持公共客户端（none）与机密客户端（client_secret_basic），均须 PKCE S256。</p>
      ${candidates.length ? html`<div class="oauth-candidates"><h3>待确认回调（${candidates.length}）</h3><p class="hint">客户端名称由请求方自报，不可作为身份依据；核对域名与路径确属正在接入的客户端后勾选，用一个验证码一次信任。</p>
        <form method="post" action="/admin/mcp/clients/callbacks/candidates">${csrfField(csrf)}<input type="hidden" name="revision" value="${callbacks.revision}"><ul class="oauth-candidate-list">${candidates.length > 1 ? html`<li class="oauth-candidate-all"><label><input type="checkbox" data-check-all="candidate">全选</label></li>` : ''}${candidates.map((c) => html`<li><label><input type="checkbox" name="candidate" value="${callbackCandidateKey(c.uri)}"><span><code>${c.uri}</code><span class="oauth-candidate-meta">${c.clientName || '未提供名称'}</span></span></label></li>`)}</ul>
          <div class="form-actions oauth-candidate-actions"><input class="input" name="code" aria-label="本次验证码" placeholder="本次验证码" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required><button class="btn primary" type="submit" name="action" value="trust" ${enabled && totpEnabled ? '' : raw('disabled')}>信任所选</button><button class="btn" type="submit" name="action" value="dismiss" formnovalidate>忽略所选</button></div>
        </form></div>` : html`<p class="hint">暂无待确认回调。开启注册窗口后在客户端发起连接，未登记的回调会在此列出（保留 24 小时）。</p>`}
      <details class="fold"><summary>手动配置其他客户端回调</summary><form method="post" action="/admin/mcp/clients/callbacks">${csrfField(csrf)}<input type="hidden" name="revision" value="${callbacks.revision}"><div class="field"><label for="oauth-trusted-callbacks">允许注册的精确 HTTPS 回调地址</label><textarea id="oauth-trusted-callbacks" name="trusted_redirects" rows="4" spellcheck="false" placeholder="https://你的客户端域名/oauth/callback">${callbacks.uris.join('\n')}</textarea><span class="hint">每行一个，最多 20 个；不支持通配符、片段、用户名密码或 OAuth 响应参数。</span></div><p class="hint">保存会替换此列表。移除回调会停用使用它的已注册客户端，并吊销其授权；重新加入地址后仍需手动恢复客户端并重新授权。</p><div class="field oauth-code-field"><label for="oauth-callback-code">本次验证码</label><input id="oauth-callback-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></div><button class="btn" type="submit" data-confirm="确认更新受信回调" ${enabled && totpEnabled ? '' : raw('disabled')}>保存回调配置</button></form></details>
    </section>
    <details class="fold"><summary>客户端兼容范围</summary><p class="hint">支持云端后端通过动态注册（DCR）接入，授权码与刷新流程均使用可信 MCP 地址作为 resource。机密客户端通过 HTTP Basic 在兑换、刷新和吊销时认证，仍须验证 PKCE；不接受把密钥放进正文或网址。访问 MCP 仍使用 Bearer 访问令牌。目前未提供 CIMD、后台直接创建预注册 client_id、浏览器跨域直连（CORS）或 HTTP localhost 回调；仅支持这些方式的客户端暂不能直接连接，DCR 取得的 client_id 可手工填入支持静态 ID 的客户端。</p></details>
    <section class="panel"><h2>客户端（${clients.length}）</h2><p class="desc">已授权客户端会保留，方便到期或吊销后重新授权。客户端身份以 <code>client_id</code> 为准；同一个智能体可能因多个连接器注册出多个客户端，同名卡片仅作只读提示，不会合并授权，停用与删除仍按各自 <code>client_id</code> 生效。</p>
      ${clients.length ? html`<div class="oauth-list">${clients.map(clientItem)}</div>` : html`<p class="oauth-empty">尚无客户端。完成首次连接后，客户端会显示在这里。</p>`}
    </section>`;
}

export function mcpReportSettingsBody({ autoPublish, csrf, message }) {
  return html`
    ${message ? html`<p class="flash error" role="alert">${message}</p>` : ''}
    <div class="page-head"><div><h1>报告发布 MCP · 发布设置</h1><p>控制经 MCP 提交的报告解读是否自动上架。</p></div></div>
    <section class="panel"><h2>自动上架 ${badge(autoPublish, '已开启', '已关闭')}</h2>
      <p class="desc">开启时，经 MCP 提交且未命中敏感词的报告解读直接上架，命中则自动转入待审核；关闭时全部转人工审核。显式要求待审不受此开关影响。</p>
      <form class="form-actions" method="post" action="/admin/mcp/reports/settings">${csrfField(csrf)}<button class="btn ${autoPublish ? '' : 'primary'}" name="enabled" value="${autoPublish ? '0' : '1'}" data-confirm="${autoPublish ? '确认关闭自动上架（MCP 提交全部转待审）' : '确认开启自动上架（干净扫描的 MCP 提交直接上架）'}">${autoPublish ? '关闭自动上架' : '开启自动上架'}</button></form>
    </section>`;
}

export { csrfField, badge, at, clientHref };

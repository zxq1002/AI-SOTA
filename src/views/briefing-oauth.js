// 简报 OAuth 管理内容，外层统一使用后台布局和安全头。
import { callbackCandidateKey } from '../services/briefing-oauth.js';
import { html, raw, dateTime } from '../lib/html.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
const permissionName = (scope) => ({ 'briefings:submit': '提交简报', 'briefings:read-own': '查询自身简报', offline_access: '离线刷新' }[scope] || scope);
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

// 待确认回调：注册窗口内因未登记被拒的地址。客户端名称由请求自报，信任前须确认域名属于自己使用的客户端
function candidatesBlock(list, callbacks, csrf, canTrust) {
  if (!list.length) return html`<p class="hint">暂无待确认回调。开启注册窗口后在客户端发起连接，未登记的回调会在此列出（保留 24 小时）。</p>`;
  const seen = (c) => {
    const times = c.count > 1 && c.firstSeen !== c.lastSeen ? `首次 ${dateTime(new Date(c.firstSeen).toISOString())}，最近 ${dateTime(new Date(c.lastSeen).toISOString())}` : dateTime(new Date(c.lastSeen).toISOString());
    return `被拒 ${c.count || 1} 次 · ${times}`;
  };
  return html`<div class="oauth-candidates"><h3>待确认回调（${list.length}）</h3><p class="hint">来自注册窗口开启期间被拒绝的注册请求。客户端名称由请求方自报，不可作为身份依据；核对域名与路径确属正在接入的客户端后勾选，用一个验证码一次信任，再回客户端重试连接（注册窗口已关闭时需重新开启）。时间为北京时间。</p>
    <form method="post" action="/admin/oauth/callbacks/candidates">${csrfField(csrf)}<input type="hidden" name="revision" value="${callbacks.revision}">
      <ul class="oauth-candidate-list">${list.length > 1 ? html`<li class="oauth-candidate-all"><label><input type="checkbox" data-check-all="candidate">全选</label></li>` : ''}
        ${list.map((c) => html`<li><label><input type="checkbox" name="candidate" value="${callbackCandidateKey(c.uri)}"><span><code>${c.uri}</code><span class="oauth-candidate-meta">${c.clientName || '未提供名称'} · ${seen(c)}</span></span></label></li>`)}</ul>
      <div class="form-actions oauth-candidate-actions"><input class="input" name="code" aria-label="本次验证码" placeholder="本次验证码" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required><button class="btn primary" type="submit" name="action" value="trust" ${canTrust ? '' : raw('disabled')}>信任所选</button><button class="btn" type="submit" name="action" value="dismiss" formnovalidate>忽略所选</button></div>
    </form></div>`;
}

export function briefingOAuthConnectionsBody({ enabled, resource, issuer, state, totpEnabled, csrf, message }) {
  const callbacks = state.trustedRedirects || { revision: 0, uris: [] };
  // 吊销或过期的授权只作留档，默认折叠，避免记录多了页面过长
  const at = (ms) => `${dateTime(new Date(ms).toISOString())}（北京时间）`;
  const grantStatus = (grant) => {
    if (grant.revoked_at !== null) return `已吊销：${revocationReason(grant.revoke_reason)}`;
    if (grant.expired_reason === 'no_refresh')
      return grant.access_expires_at
        ? `已过期：未获离线刷新权限，访问令牌于 ${at(grant.access_expires_at)}失效后无法续期，需重新授权`
        : '已过期：未获离线刷新权限，授权码未兑换即失效，需重新授权';
    if (grant.expired_reason === 'idle') return `已过期：闲置超过 30 天，于 ${at(grant.idle_expires_at)}失效，需重新授权`;
    if (grant.expired) return `已过期：已满最长有效期，于 ${at(grant.absolute_expires_at)}失效，需重新授权`;
    if (grant.awaiting_exchange) return `待兑换：授权码 ${at(grant.code_expires_at)}前有效，客户端兑换后生效`;
    if (!grant.offline_access) return `未获离线刷新权限：访问令牌于 ${at(grant.access_expires_at)}失效后需重新授权`;
    return `最长有效至 ${at(grant.absolute_expires_at)}`;
  };
  const grantItem = (grant) => html`<article class="oauth-connection">
        <dl class="oauth-facts"><dt>授权 ID</dt><dd><code>${grant.grant_id}</code></dd><dt>客户端</dt><dd>${grant.client_name || ''} · <code>${grant.client_id}</code></dd><dt>来源 / 系列</dt><dd>${grant.channel_name || grant.channel_key || ''} · ${(grant.feed_names || []).join('、')}</dd><dt>允许权限</dt><dd>${grant.scope.split(' ').map(permissionName).join('、')}</dd><dt>离线刷新</dt><dd>${grant.offline_access ? '已允许（闲置 30 天、首次授权起最长 90 天）' : '未请求：没有刷新令牌，访问令牌约 1 小时后失效'}</dd><dt>状态</dt><dd>${grantStatus(grant)}</dd></dl>
        ${Object.values(JSON.parse(grant.reminders)).some((item) => item.failedAt) ? html`<p class="hint">通知发送失败，将重试。</p>` : ''}
        ${grant.revoked_at === null && !grant.expired ? html`<form class="form-actions" method="post" action="/admin/oauth/grants/${encodeURIComponent(grant.grant_id)}/revoke">${csrfField(csrf)}<button class="btn danger" data-confirm="确认吊销授权">吊销授权</button><span class="hint">保留客户端 ID，方便重新授权。</span></form>` : ''}
      </article>`;
  const active = state.grants.filter((grant) => grant.revoked_at === null && !grant.expired);
  const ended = state.grants.filter((grant) => grant.revoked_at !== null || grant.expired);
  return html`
    ${message ? html`<p class="flash error" role="alert">${message}</p>` : ''}
    <section class="panel"><h2>连接地址</h2><p class="desc">在支持 OAuth 的 MCP 客户端创建连接时填写下面的地址。OAuth 可用于所有简报来源，实际权限由管理员批准的系列决定。</p>
      ${enabled ? html`<div class="token-once">${resource}</div>` : html`<p class="flash error" role="alert">尚未配置可信的 HTTPS 站点地址，OAuth 连接暂不可用。</p>`}
      <p class="hint">报告发布 MCP（/mcp/reports）使用同一客户端注册表与回调信任，授权单独管理，见<a href="/admin/report-oauth">报告发布 OAuth 授权</a>。</p>
    </section>
    <div class="oauth-setup-grid">
      <section class="panel"><h2>HTTPS 站点地址 <span class="badge ${enabled ? 'ok' : 'warn'}">${enabled ? '已配置' : '待配置'}</span></h2>
        <p class="desc">HTTPS 为连接器提供加密访问，站点还需要配置可信的对外地址。</p>
        ${enabled ? html`<p class="oauth-code">${issuer}</p><p class="hint">当前应用已识别此地址，无需在本页重复配置。</p>` : ''}
        <details class="fold"><summary>在哪里配置？</summary><p>使用 GitHub Actions 部署时，在仓库 Settings → Secrets and variables → Actions 的 <code>DEPLOY_ENV</code> 中设置；本机部署时，编辑 <code>deploy/deploy.env</code>。</p>
          <p>使用本项目部署脚本的 HTTPS 模式时，只需将 <code>DOMAIN</code> 设为你的域名；<code>PUBLIC_URL</code> 可省略，部署脚本默认设为 <code>https://DOMAIN</code>。只有需要指定不同的对外地址时才显式设置，地址不含路径。Caddy 会自动申请 HTTPS 证书。</p><p>已有 HTTPS 地址正常识别时，无需修改现有 Secret。直接使用 Docker 或 Node 启动应用时，需在应用环境中设置可信的 HTTPS <code>PUBLIC_URL</code>。</p></details>
      </section>
      <section class="panel"><h2>两步验证（TOTP） <span class="badge ${totpEnabled ? 'ok' : 'warn'}">${totpEnabled ? '已启用' : '未启用'}</span></h2>
        <p class="desc">TOTP 是验证器应用每 30 秒更新的 6 位验证码，用于登录和批准连接器授权。</p>
        <p>打开「设置 → 登录安全 → 两步验证」，用 Google Authenticator、Microsoft Authenticator 或 1Password 扫描二维码，再输入验证码确认启用。</p>
        <div class="form-actions"><a class="btn ${totpEnabled ? '' : 'primary'}" href="/admin/settings#security">${totpEnabled ? '查看登录安全设置' : '去启用两步验证'}</a></div>
      </section>
    </div>
    <section class="panel"><h2>客户端兼容范围</h2><p>支持云端后端通过动态注册（DCR）接入，授权码与刷新流程均使用可信 MCP 地址作为 resource。机密客户端通过 HTTP Basic 在兑换、刷新和吊销时认证，仍须验证 PKCE；不接受把密钥放进正文或网址。访问 MCP 仍使用 Bearer 访问令牌。</p><p class="hint">目前未提供 CIMD、后台直接创建预注册 client_id、浏览器跨域直连（CORS）或 HTTP localhost 回调。仅支持这些方式的客户端暂不能直接连接；DCR 取得的 client_id 可手工填入支持静态 ID 的客户端。实际平台仍需联调。</p><p class="hint">刷新可省略 scope 沿用原授权，或申请其子集；缩小仅约束新 access token，不改写原授权。需要持续只读时，应申请只读授权。</p></section>
    <section class="panel"><h2>首次连接</h2><p class="desc">完成两项配置后，按下面的顺序接入 MCP 客户端。</p>
      <ol class="oauth-steps"><li>开启下方的 15 分钟注册窗口。</li><li>在 MCP 客户端创建连接器，填写上方 MCP 地址。ChatGPT 使用内置回调规则；其他客户端的回调未登记时注册会被拒绝，被拒地址出现在“受信客户端回调”的待确认列表，核对后输入验证码信任，再回到客户端重试连接。</li><li>进入本站的授权确认页，选择允许的系列与权限，并输入验证器中的新验证码。</li><li>手动提交一份测试简报，核对接收回执后再设置排程。</li></ol>
      <p class="hint">登录使用过的验证码不能再次批准授权，必要时等待下一组验证码。授权到期或吊销后，可沿用原客户端重新授权，无需重开注册窗口。</p>
    </section>
    <section class="panel"><h2>受信客户端回调</h2><p class="desc">回调地址属于 OAuth 客户端，与简报来源无关。已内置 ChatGPT 的受限 HTTPS 回调规则，兼容现有连接；其他客户端的回调地址通常没有公开文档，可直接在注册窗口内发起连接，再从下方待确认列表信任被拒的地址，也可手动登记。支持公共客户端（none）与机密客户端（client_secret_basic），均须 PKCE S256。公共客户端注册时须显式选择 none；未指定时按标准使用 Basic，密钥仅由注册响应返回一次，本站不保存明文。</p>
      ${candidatesBlock(state.callbackCandidates || [], callbacks, csrf, enabled && totpEnabled)}
      <details class="fold"><summary>手动配置其他客户端回调</summary><form method="post" action="/admin/oauth/callbacks">${csrfField(csrf)}<input type="hidden" name="revision" value="${callbacks.revision}"><div class="field"><label for="oauth-trusted-callbacks">允许注册的精确 HTTPS 回调地址</label><textarea id="oauth-trusted-callbacks" name="trusted_redirects" rows="4" spellcheck="false" placeholder="https://你的客户端域名/oauth/callback">${callbacks.uris.join('\n')}</textarea><span class="hint">每行一个，最多 20 个；不支持通配符、片段、用户名密码或 OAuth 响应参数。地址须从客户端官方配置中取得，固定查询参数和 HTTPS 端口须精确一致。</span></div><p class="hint">保存会替换此列表。移除回调会停用使用它的已注册客户端，并吊销其授权；重新加入地址后仍需手动恢复客户端并重新授权。内置 ChatGPT 规则不受此列表影响。</p><div class="field oauth-code-field"><label for="oauth-callback-code">本次验证码</label><input id="oauth-callback-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></div><button class="btn" type="submit" data-confirm="确认更新受信回调" ${enabled && totpEnabled ? '' : raw('disabled')}>保存回调配置</button></form></details>
    </section>
    <section class="panel"><h2>注册窗口 <span class="badge ${state.registration.open ? 'ok' : 'off'}">${state.registration.open ? '已开启' : '已关闭'}</span></h2>
      <p class="desc">${state.registration.open ? `将于 ${dateTime(new Date(state.registration.expiresAt).toISOString())} 自动关闭（北京时间）。` : '仅在首次创建或重建连接器时开启，15 分钟后自动关闭。'}</p>
      ${!totpEnabled ? html`<p class="hint">请先启用两步验证，再开启注册窗口。</p>` : ''}
      <form class="form-actions" method="post" action="/admin/oauth/registration">${csrfField(csrf)}
        ${state.registration.open
          ? html`<button class="btn" name="action" value="close">关闭注册窗口</button>`
          : html`<button class="btn primary" name="action" value="open" ${enabled && totpEnabled ? '' : raw('disabled')}>开启 15 分钟注册窗口</button>`}
        <button class="btn" name="action" value="cleanup">清理一小时前从未授权的客户端</button>
      </form>
    </section>
    <section class="panel"><h2>客户端</h2><p class="desc">已授权的客户端会保留，方便到期或吊销后重新授权。客户端删除并重建连接器后会注册新客户端，旧客户端仍留在这里；同名客户端可按注册时间、最近取得令牌和有效授权区分，授权记录也注明所属客户端 ID。</p>
      ${state.clients.length ? html`<div class="oauth-list">${state.clients.map((client) => html`<article class="oauth-connection">
        <div class="page-head"><strong>${client.client_name}</strong><span class="badge ${client.disabled_at === null ? 'ok' : 'off'}">${client.disabled_at === null ? '启用' : '停用'}</span></div>
        <dl class="oauth-facts"><dt>客户端 ID</dt><dd><code>${client.client_id}</code></dd><dt>客户端认证</dt><dd>${client.token_endpoint_auth_method === 'client_secret_basic' ? '机密客户端 · HTTP Basic（密钥由客户端保存）' : '公共客户端 · none'}</dd><dt>回调地址</dt><dd class="oauth-code">${JSON.parse(client.redirect_uris || '[]').join('、')}</dd><dt>注册时间</dt><dd>${at(client.created_at)}</dd><dt>授权记录</dt><dd>${client.first_authorized_at === null ? '从未授权' : `曾成功授权，最近一次 ${at(client.last_authorized_at ?? client.first_authorized_at)}`}</dd><dt>最近取得令牌</dt><dd>${client.last_token_at ? at(client.last_token_at) : '无'}</dd><dt>有效授权</dt><dd>${client.active_grants ? `${client.active_grants} 条` : '无（客户端无法调用，确认不再使用后可停用或删除）'}</dd></dl>
        <form class="form-actions" method="post" action="/admin/oauth/clients/${encodeURIComponent(client.client_id)}/${client.disabled_at === null ? 'disable' : 'enable'}">${csrfField(csrf)}<button class="btn" data-confirm="${client.disabled_at === null ? '确认停用并吊销授权' : '确认恢复客户端'}">${client.disabled_at === null ? '停用并吊销授权' : '恢复客户端（仍需重新授权）'}</button></form>
        <details class="fold"><summary>永久删除客户端</summary><form method="post" action="/admin/oauth/clients/${encodeURIComponent(client.client_id)}/delete">${csrfField(csrf)}<p class="hint">删除会吊销授权。客户端可能缓存旧 ID（例如 ChatGPT）；需先开注册窗口，再在相应客户端删除并重建连接器。</p><label class="check"><input type="checkbox" name="confirm" value="delete" required> 确认永久删除</label><div class="form-actions"><button class="btn danger" data-confirm="确认永久删除">删除客户端</button></div></form></details>
      </article>`)}</div>` : html`<p class="oauth-empty">尚无客户端。完成上面的首次连接后，客户端会显示在这里。</p>`}
    </section>
    <section class="panel"><h2>授权记录</h2><p class="desc">公开客户端（无密钥，如 ChatGPT）刷新时轮换 refresh token 并严格检测重放；机密客户端（client_secret_basic，如 Google Account Linking、Claude）保持同一 refresh token 并滑动过期，避免集群并发刷新被误判为重放。刷新失败或授权吊销后需要重新授权，请在到期提醒后及时处理。</p>
      ${state.grants.length ? html`${active.length ? html`<div class="oauth-list">${active.map(grantItem)}</div>` : html`<p class="oauth-empty">当前没有有效授权。</p>`}
        ${ended.length ? html`<details class="fold oauth-revoked"><summary>已失效的授权（吊销或过期，${ended.length}）</summary><div class="oauth-list">${ended.map(grantItem)}</div></details>` : ''}` : html`<p class="oauth-empty">尚无授权记录。批准连接器授权后，记录会显示在这里。</p>`}
    </section>`;
}

export function briefingOAuthConsentBody({ item, available, message, totpEnabled, csrf }) {
  const sources = [...new Map(available.map(feed => [feed.channel_key, feed.channel_name || feed.channel_key]))];
  return html`
    ${message ? html`<div class="flash error" role="alert">${message}</div>` : ''}
    <section class="panel"><h2>连接器请求</h2><p class="desc">客户端名称由对方提供，不能证明其官方身份。请确认是你刚发起的连接。</p>
      <dl class="oauth-facts"><dt>客户端名称</dt><dd>${item.clientName}</dd><dt>回调地址</dt><dd><code>${item.redirectUri}</code></dd><dt>MCP 地址</dt><dd><code>${item.resource}</code></dd><dt>请求权限</dt><dd>${item.scopes.map(permissionName).join('、')}</dd></dl>
    </section>
    <form class="panel" method="post" action="/admin/oauth/consent/${encodeURIComponent(item.id)}">${csrfField(csrf)}<h2>确认授权范围</h2>${sources.length ? html`<div class="field"><label for="oauth-source">简报来源</label><select id="oauth-source" name="channel_key" data-oauth-source>${sources.map(([key,name])=>html`<option value="${key}">${name}</option>`)}</select><span class="hint">每份授权只包含同一来源下的系列；可为不同来源分别授权，与客户端品牌无关。</span></div>` : ''}
      <fieldset class="oauth-permissions"><legend>允许提交或查看的系列</legend>${available.length ? available.map((feed) => html`<label class="check" data-oauth-feed-source="${feed.channel_key}"><input type="checkbox" name="feed_ids" value="${feed.feed_id || feed.id}"> ${feed.channel_name || feed.channel_key} · ${feed.name || feed.display_name || feed.feed_id || feed.id}</label>`) : html`<p class="hint">尚无可授权的 MCP 系列：请到<a href="/admin/briefings/connections">简报来源与推送设置</a>创建新系列，或为已有系列开启“允许智能体推送”并允许 MCP，再重新发起授权。</p>`}</fieldset>
      <fieldset class="oauth-permissions"><legend>业务权限</legend>${item.scopes.filter((scope) => scope !== 'offline_access').map((scope) => html`<label class="check"><input type="checkbox" name="scopes" value="${scope}" checked> ${permissionName(scope)}</label>`)}</fieldset>
      ${item.scopes.includes('offline_access') ? html`<label class="check"><input type="checkbox" name="offline_access" value="1" checked> 允许离线刷新（闲置 30 天、首次授权起最长 90 天）</label>` : html`<p class="flash error">客户端此次未请求离线权限（offline_access），不签发刷新令牌：访问令牌约 1 小时后失效，定时任务等无人值守场景随后都会要求重新授权。需要长期使用时，请拒绝本次请求，在客户端删除连接器后重新创建。</p>`}
      ${!totpEnabled ? html`<p class="flash error">尚未启用 TOTP 两步验证。请到<a href="/admin/settings#security">登录安全设置</a>扫码启用后，重新发起授权。</p>` : ''}
      <p class="hint">批准授权需输入验证器应用中的新验证码。登录使用过的验证码不能重复使用，必要时等待下一组验证码。</p>
      <div class="field oauth-code-field"><label for="oauth-code">本次验证码</label><input id="oauth-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="验证器中的 6 位验证码"></div>
      <div class="form-actions"><button class="btn primary" name="decision" value="approve" ${totpEnabled && available.length ? '' : raw('disabled')}>批准所选权限</button><button class="btn" name="decision" value="deny" formnovalidate>拒绝</button></div>
    </form>`;
}

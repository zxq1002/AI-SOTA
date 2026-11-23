// 报告发布 OAuth 管理内容（/mcp/reports 资源），外层统一使用后台布局和安全头。
// 与简报 OAuth 共享客户端注册表与回调信任（在 /admin/oauth 管理）；本页只管报告授权的确认与吊销。
import { html, raw, dateTime } from '../lib/html.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
const permissionName = (scope) => ({ 'reports:publish': '发布报告解读', 'reports:read': '查询格式规约与报告状态', offline_access: '离线刷新' }[scope] || scope);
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

export function reportOAuthConnectionsBody({ enabled, resource, state, autoPublish = true, csrf, message }) {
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
        <dl class="oauth-facts"><dt>授权 ID</dt><dd><code>${grant.grant_id}</code></dd><dt>客户端</dt><dd>${grant.client_name || ''} · <code>${grant.client_id}</code></dd><dt>允许权限</dt><dd>${grant.scope.split(' ').map(permissionName).join('、')}</dd><dt>离线刷新</dt><dd>${grant.offline_access ? '已允许（闲置 30 天、首次授权起最长 90 天）' : '未请求：没有刷新令牌，访问令牌约 1 小时后失效'}</dd><dt>状态</dt><dd>${grantStatus(grant)}</dd></dl>
        ${grant.revoked_at === null && !grant.expired ? html`<form class="form-actions" method="post" action="/admin/report-oauth/grants/${encodeURIComponent(grant.grant_id)}/revoke">${csrfField(csrf)}<button class="btn danger" data-confirm="确认吊销授权">吊销授权</button><span class="hint">保留客户端 ID，方便重新授权。</span></form>` : ''}
      </article>`;
  const active = state.grants.filter((grant) => grant.revoked_at === null && !grant.expired);
  const ended = state.grants.filter((grant) => grant.revoked_at !== null || grant.expired);
  return html`
    ${message ? html`<p class="flash error" role="alert">${message}</p>` : ''}
    <section class="panel"><h2>连接地址</h2><p class="desc">报告发布 MCP 的 OAuth 资源地址。授权由管理员在确认页批准；客户端注册与回调信任在<a href="/admin/oauth">简报 OAuth 管理</a>页共享维护。</p>
      ${enabled ? html`<div class="token-once">${resource}</div>` : html`<p class="flash error" role="alert">尚未配置可信的 HTTPS 站点地址，OAuth 连接暂不可用。</p>`}
    </section>
    <section class="panel"><h2>自动上架 <span class="badge ${autoPublish ? 'ok' : 'warn'}">${autoPublish ? '已开启' : '已关闭'}</span></h2>
      <p class="desc">开启时，经 MCP 提交且未命中敏感词的报告解读直接上架，命中则自动转入待审核；关闭时全部转人工审核。显式要求待审不受此开关影响。</p>
      <form class="form-actions" method="post" action="/admin/report-oauth/auto-publish">${csrfField(csrf)}
        <button class="btn ${autoPublish ? '' : 'primary'}" name="enabled" value="${autoPublish ? '0' : '1'}" data-confirm="${autoPublish ? '确认关闭自动上架（MCP 提交全部转待审）' : '确认开启自动上架（干净扫描的 MCP 提交直接上架）'}">${autoPublish ? '关闭自动上架' : '开启自动上架'}</button>
      </form>
    </section>
    <section class="panel"><h2>授权记录</h2><p class="desc">报告发布权限（reports:publish）与只读权限（reports:read）分离授权；只读客户端无法发布。公开客户端刷新时轮换 refresh token 并严格检测重放；机密客户端保持同一 refresh token 并滑动过期。</p>
      ${state.grants.length ? html`${active.length ? html`<div class="oauth-list">${active.map(grantItem)}</div>` : html`<p class="oauth-empty">当前没有有效授权。</p>`}
        ${ended.length ? html`<details class="fold oauth-revoked"><summary>已失效的授权（吊销或过期，${ended.length}）</summary><div class="oauth-list">${ended.map(grantItem)}</div></details>` : ''}` : html`<p class="oauth-empty">尚无报告发布授权。外部 Agent 发起连接后，到确认页批准。</p>`}
    </section>`;
}

export function reportOAuthConsentBody({ item, message, totpEnabled, csrf }) {
  return html`
    ${message ? html`<div class="flash error" role="alert">${message}</div>` : ''}
    <section class="panel"><h2>连接器请求</h2><p class="desc">客户端名称由对方提供，不能证明其官方身份。请确认是你刚发起的连接。</p>
      <dl class="oauth-facts"><dt>客户端名称</dt><dd>${item.clientName}</dd><dt>回调地址</dt><dd><code>${item.redirectUri}</code></dd><dt>MCP 地址</dt><dd><code>${item.resource}</code></dd><dt>请求权限</dt><dd>${item.scopes.map(permissionName).join('、')}</dd></dl>
    </section>
    <form class="panel" method="post" action="/admin/report-oauth/consent/${encodeURIComponent(item.id)}">${csrfField(csrf)}<h2>确认授权范围</h2>
      <fieldset class="oauth-permissions"><legend>业务权限</legend>${item.scopes.filter((scope) => scope !== 'offline_access').map((scope) => html`<label class="check"><input type="checkbox" name="scopes" value="${scope}" checked> ${permissionName(scope)}</label>`)}</fieldset>
      ${item.scopes.includes('offline_access') ? html`<label class="check"><input type="checkbox" name="offline_access" value="1" checked> 允许离线刷新（闲置 30 天、首次授权起最长 90 天）</label>` : html`<p class="flash error">客户端此次未请求离线权限（offline_access），不签发刷新令牌：访问令牌约 1 小时后失效，定时任务等无人值守场景随后都会要求重新授权。需要长期使用时，请拒绝本次请求，在客户端删除连接器后重新创建。</p>`}
      ${!totpEnabled ? html`<p class="flash error">尚未启用 TOTP 两步验证。请到<a href="/admin/settings#security">登录安全设置</a>扫码启用后，重新发起授权。</p>` : ''}
      <p class="hint">批准授权需输入验证器应用中的新验证码。登录使用过的验证码不能重复使用，必要时等待下一组验证码。</p>
      <div class="field oauth-code-field"><label for="oauth-code">本次验证码</label><input id="oauth-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="验证器中的 6 位验证码"></div>
      <div class="form-actions"><button class="btn primary" name="decision" value="approve" ${totpEnabled ? '' : raw('disabled')}>批准所选权限</button><button class="btn" name="decision" value="deny" formnovalidate>拒绝</button></div>
    </form>`;
}

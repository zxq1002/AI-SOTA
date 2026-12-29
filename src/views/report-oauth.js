// 报告发布 MCP 授权确认内容（/mcp/reports 资源），外层统一使用后台布局和安全头。
// 客户端注册表与回调信任由两个 MCP 服务共享；本文件只负责授权确认页。
import { html, raw } from '../lib/html.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
export const REPORT_SCOPE_LABELS = Object.freeze({
  'reports:publish': '发布报告解读',
  'reports:read': '检索和阅读公开报告、查询格式规约与报告状态',
  'reports:private:read': '读取已上架私密报告（需基础读取）',
  offline_access: '离线刷新',
});
export const reportScopeLabel = (scope) => REPORT_SCOPE_LABELS[scope] || scope;

export function reportOAuthConsentBody({ item, message, totpEnabled, csrf }) {
  const businessScopes = item.scopes.filter((scope) => scope !== 'offline_access');
  const requestsPrivate = businessScopes.includes('reports:private:read');
  const missingBaseRead = requestsPrivate && !businessScopes.includes('reports:read');
  return html`
    ${message ? html`<div class="flash error" role="alert">${message}</div>` : ''}
    <section class="panel"><h2>连接器请求</h2><p class="desc">客户端名称由对方提供，不能证明其官方身份。请确认是你刚发起的连接。</p>
      <dl class="oauth-facts"><dt>客户端名称</dt><dd>${item.clientName}</dd><dt>回调地址</dt><dd><code>${item.redirectUri}</code></dd><dt>MCP 地址</dt><dd><code>${item.resource}</code></dd><dt>请求权限</dt><dd>${item.scopes.map(reportScopeLabel).join('、')}</dd></dl>
    </section>
    <form class="panel" method="post" action="/admin/report-oauth/consent/${encodeURIComponent(item.id)}">${csrfField(csrf)}<h2>确认授权范围</h2>
      <fieldset class="oauth-permissions"><legend>业务权限</legend>${businessScopes.map((scope) => scope === 'reports:private:read'
        ? html`<label class="check"><input type="checkbox" name="scopes" value="${scope}"> ${reportScopeLabel(scope)}</label>`
        : html`<label class="check"><input type="checkbox" name="scopes" value="${scope}" checked> ${reportScopeLabel(scope)}</label>`)}
        ${requestsPrivate ? html`<p class="flash error" role="alert">勾选后，该客户端可搜索并读取全部已上架私密报告的目录和正文，无需输入报告访问口令。请同时勾选基础读取权限。</p>` : ''}
        ${missingBaseRead ? html`<p class="hint">客户端本次未请求基础读取权限（reports:read），无法批准私密读取；请拒绝并让客户端重新发起包含基础读取的授权${businessScopes.includes('reports:publish') ? '（也可不勾选私密读取，仅批准发布权限）' : ''}。</p>` : ''}
      </fieldset>
      ${item.scopes.includes('offline_access') ? html`<label class="check"><input type="checkbox" name="offline_access" value="1" checked> 允许离线刷新（闲置 30 天、首次授权起最长 90 天）</label>` : html`<p class="flash error">客户端此次未请求离线权限（offline_access），不签发刷新令牌：访问令牌约 1 小时后失效，定时任务等无人值守场景随后都会要求重新授权。需要长期使用时，请拒绝本次请求，在客户端删除连接器后重新创建。</p>`}
      ${!totpEnabled ? html`<p class="flash error">尚未启用 TOTP 两步验证。请到<a href="/admin/settings#security">登录安全设置</a>扫码启用后，重新发起授权。</p>` : ''}
      <p class="hint">批准授权需输入验证器应用中的新验证码。登录使用过的验证码不能重复使用，必要时等待下一组验证码。</p>
      <div class="field oauth-code-field"><label for="oauth-code">本次验证码</label><input id="oauth-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="验证器中的 6 位验证码"></div>
      <div class="form-actions"><button class="btn primary" name="decision" value="approve" ${totpEnabled ? '' : raw('disabled')}>批准所选权限</button><button class="btn" name="decision" value="deny" formnovalidate>拒绝</button></div>
    </form>`;
}

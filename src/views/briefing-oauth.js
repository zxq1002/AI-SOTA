// 简报 MCP 授权确认内容，外层统一使用后台布局和安全头。
import { html, raw } from '../lib/html.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;
const permissionName = (scope) => ({ 'briefings:submit': '提交简报', 'briefings:read-own': '查询自身简报', offline_access: '离线刷新' }[scope] || scope);
export function briefingOAuthConsentBody({ item, available, message, totpEnabled, csrf }) {
  const sources = [...new Map(available.map(feed => [feed.channel_key, feed.channel_name || feed.channel_key]))];
  return html`
    ${message ? html`<div class="flash error" role="alert">${message}</div>` : ''}
    <section class="panel"><h2>连接器请求</h2><p class="desc">客户端名称由对方提供，不能证明其官方身份。请确认是你刚发起的连接。</p>
      <dl class="oauth-facts"><dt>客户端名称</dt><dd>${item.clientName}</dd><dt>回调地址</dt><dd><code>${item.redirectUri}</code></dd><dt>MCP 地址</dt><dd><code>${item.resource}</code></dd><dt>请求权限</dt><dd>${item.scopes.map(permissionName).join('、')}</dd></dl>
    </section>
    <form class="panel" method="post" action="/admin/oauth/consent/${encodeURIComponent(item.id)}">${csrfField(csrf)}<h2>确认授权范围</h2>${sources.length ? html`<div class="field"><label for="oauth-source">简报来源</label><select id="oauth-source" name="channel_key" data-oauth-source>${sources.map(([key,name])=>html`<option value="${key}">${name}</option>`)}</select><span class="hint">每份授权只包含同一来源下的系列；可为不同来源分别授权，与客户端品牌无关。</span></div>` : ''}
      <fieldset class="oauth-permissions"><legend>允许提交或查看的系列</legend>${available.length ? available.map((feed) => html`<label class="check" data-oauth-feed-source="${feed.channel_key}"><input type="checkbox" name="feed_ids" value="${feed.feed_id || feed.id}"> ${feed.channel_name || feed.channel_key} · ${feed.name || feed.display_name || feed.feed_id || feed.id}</label>`) : html`<p class="hint">尚无可授权的 MCP 系列：请到<a href="/admin/mcp/briefings/sources">简报来源与推送</a>创建新系列，或为已有系列开启“允许智能体推送”并允许 MCP，再重新发起授权。</p>`}</fieldset>
      <fieldset class="oauth-permissions"><legend>业务权限</legend>${item.scopes.filter((scope) => scope !== 'offline_access').map((scope) => html`<label class="check"><input type="checkbox" name="scopes" value="${scope}" checked> ${permissionName(scope)}</label>`)}</fieldset>
      ${item.scopes.includes('offline_access') ? html`<label class="check"><input type="checkbox" name="offline_access" value="1" checked> 允许离线刷新（闲置 30 天、首次授权起最长 90 天）</label>` : html`<p class="flash error">客户端此次未请求离线权限（offline_access），不签发刷新令牌：访问令牌约 1 小时后失效，定时任务等无人值守场景随后都会要求重新授权。需要长期使用时，请拒绝本次请求，在客户端删除连接器后重新创建。</p>`}
      ${!totpEnabled ? html`<p class="flash error">尚未启用 TOTP 两步验证。请到<a href="/admin/settings#security">登录安全设置</a>扫码启用后，重新发起授权。</p>` : ''}
      <p class="hint">批准授权需输入验证器应用中的新验证码。登录使用过的验证码不能重复使用，必要时等待下一组验证码。</p>
      <div class="field oauth-code-field"><label for="oauth-code">本次验证码</label><input id="oauth-code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="验证器中的 6 位验证码"></div>
      <div class="form-actions"><button class="btn primary" name="decision" value="approve" ${totpEnabled && available.length ? '' : raw('disabled')}>批准所选权限</button><button class="btn" name="decision" value="deny" formnovalidate>拒绝</button></div>
    </form>`;
}

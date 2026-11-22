// 两个接收层共用授权链与访问令牌的数据库校验，最终写事务仍须重新读取。
// 经 oauth-core 的通用工厂参数化；简报实例的表与业务 scopes 与历史行为完全一致。
import { createGrantAccess } from './oauth-core.js';

const { validGrant, readAccess } = createGrantAccess({
  grantsTable: 'briefing_oauth_grants',
  tokensTable: 'briefing_oauth_tokens',
  businessScopes: ['briefings:submit', 'briefings:read-own'],
});

export function validBriefingOAuthGrant(db, grant, { now, resource } = {}) {
  return validGrant(db, grant, { now, resource });
}

export function readBriefingOAuthAccess(db, tokenHash, now) {
  return readAccess(db, tokenHash, now);
}

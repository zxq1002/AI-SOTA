// 简报 OAuth 服务：组合 oauth-core 的通用机制与简报资源差异（系列授权、feed 主体、渠道展示）。
// 不持久化明文令牌或客户端密钥。/mcp/briefings 资源；客户端注册表与回调信任与报告资源共享。
import { createResourceOAuth, OAuthError, callbackCandidateKey } from './oauth-core.js';
import { readBriefingOAuthAccess, validBriefingOAuthGrant } from './briefing-oauth-access.js';

export { OAuthError as BriefingOAuthError, callbackCandidateKey };

const BRIEFING_BUSINESS_SCOPES = ['briefings:submit', 'briefings:read-own'];
const BRIEFING_RESOURCE_PATH = '/mcp/briefings';

export function createBriefingOAuth(
  db,
  {
    briefings, // 历史签名兼容：服务主体不再直接使用
    store,
    publicUrl,
    clock = Date.now,
    notify,
    maxUnauthorizedClients = 20,
    maxPending = 100,
    maxPendingPerClient = 10,
    legacyRedirectPaths = [],
    clientDisabledHook, // 共享客户端被停用（如撤销回调信任）时扇出到其余资源实例（app 层接线）
  } = {},
) {
  const core = createResourceOAuth(db, {
    publicUrl,
    store,
    clock,
    notify,
    resourcePath: BRIEFING_RESOURCE_PATH,
    businessScopes: BRIEFING_BUSINESS_SCOPES,
    grantsTable: 'briefing_oauth_grants',
    codesTable: 'briefing_oauth_codes',
    tokensTable: 'briefing_oauth_tokens',
    tokenPrefixes: { access: 'bsa_', refresh: 'bsr_' },
    grantPrefix: 'bsg_',
    clientPrefix: 'bsc_',
    auditPrefix: 'briefing.oauth',
    consentPath: '/admin/oauth/consent',
    legacyRedirectPaths,
    maxUnauthorizedClients,
    maxPending,
    maxPendingPerClient,
    clientDisabledHook,
    validateGrant: (grant, time) => validBriefingOAuthGrant(db, grant, { now: time }),
    readAccess: (tokenHash, time) => readBriefingOAuthAccess(db, tokenHash, time),
    // 同意页提交的系列选择：形状校验（事务外，与既有错误码一致）
    preConsent: (body) => {
      if (
        !Array.isArray(body.feedIds) ||
        !body.feedIds.length ||
        body.feedIds.length > 100 ||
        body.feedIds.some((id) => typeof id !== 'string')
      )
        throw new OAuthError('invalid_request', 'Select allowed series');
    },
    // 事务内语义校验：系列须属于同一来源、启用且允许 MCP；返回授权附加列与审计明细
    consentExtras: ({ body }) => {
      const ids = [...new Set(body.feedIds)];
      const source = db.get('SELECT channel_key FROM briefing_feeds WHERE id=:id', { id: ids[0] })?.channel_key;
      if (!source || (body.channelKey !== undefined && body.channelKey !== source))
        throw new OAuthError('access_denied', 'Series does not belong to the selected source', 403);
      for (const id of ids) {
        const feed = db.get('SELECT * FROM briefing_feeds WHERE id=:id', { id });
        if (!feed || !feed.enabled || feed.channel_key !== source || !JSON.parse(feed.transports).includes('mcp'))
          throw new OAuthError('access_denied', '请选择同一来源下已启用推送并允许 MCP 的系列', 403);
      }
      return { columns: { channel_key: source, feed_ids: JSON.stringify(ids) }, audit: { channelKey: source, feedIds: ids } };
    },
    // 身份附加字段（系列与来源）与资源内主体校验；续验时 feedId 经 requirements 透传
    identityExtras: (grant) => {
      const feeds = JSON.parse(grant.feed_ids);
      return {
        fields: { channelKey: grant.channel_key, feedIds: feeds },
        check: (requirements) => {
          const feedId = requirements.subject ?? requirements.feedId;
          if (feedId && !feeds.includes(feedId))
            throw new OAuthError('access_denied', 'Series is outside the authorization', 403);
        },
      };
    },
    // 后台连接列表：渠道名 join 与系列名装饰
    listGrants: () => {
      const names = Object.fromEntries(db.all('SELECT id,name FROM briefing_feeds').map((f) => [f.id, f.name]));
      return {
        sql: `SELECT g.*,c.client_name,s.name AS channel_name,
            (SELECT MAX(t.expires_at) FROM briefing_oauth_tokens t WHERE t.grant_id=g.grant_id AND t.kind='access' AND t.revoked_at IS NULL) AS access_expires_at,
            (SELECT MAX(c.expires_at) FROM briefing_oauth_codes c WHERE c.grant_id=g.grant_id AND c.consumed_at IS NULL AND c.revoked_at IS NULL) AS code_expires_at
          FROM briefing_oauth_grants g JOIN briefing_oauth_clients c ON c.client_id=g.client_id LEFT JOIN briefing_channels s ON s.channel_key=g.channel_key`,
        decorate: (row) => ({ ...row, feed_names: JSON.parse(row.feed_ids).map((id) => names[id] || id) }),
      };
    },
  });
  // 接收层沿用的 feedId 参数映射为核心的身份主体（subject）
  const authenticateAccess = (secret, { scope, feedId, transport } = {}) =>
    core.authenticateAccess(secret, { scope, subject: feedId, transport });
  const revalidate = (identity, { scope, feedId, transport } = {}) =>
    core.revalidate(identity, { scope, subject: feedId, transport });
  return {
    ...core,
    authenticateAccess,
    revalidate,
  };
}

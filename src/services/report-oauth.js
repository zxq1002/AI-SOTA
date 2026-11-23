// 报告发布 OAuth 服务（/mcp/reports 资源）：组合 oauth-core 的通用机制与报告资源差异。
// 与简报共享 briefing_oauth_clients 客户端注册表与回调信任；授权、令牌与授权码在
// report_oauth_* 三表物理隔离（briefing_oauth_tokens/codes 的硬外键无法容纳本资源的 grant）。
// 发布语义（自动上架开关、待审去重等）属发布工具层（PR2/PR3），本服务只管授权链。
import { createResourceOAuth, createGrantAccess } from './oauth-core.js';

export const REPORT_BUSINESS_SCOPES = ['reports:publish', 'reports:read'];
export const REPORT_RESOURCE_PATH = '/mcp/reports';

export function createReportOAuth(
  db,
  { store, publicUrl, clock = Date.now, notify, maxUnauthorizedClients = 20, maxPending = 100, maxPendingPerClient = 10, legacyRedirectPaths = [] } = {},
) {
  const { validGrant, readAccess } = createGrantAccess({
    grantsTable: 'report_oauth_grants',
    tokensTable: 'report_oauth_tokens',
    businessScopes: REPORT_BUSINESS_SCOPES,
  });
  return createResourceOAuth(db, {
    publicUrl,
    store,
    clock,
    notify,
    resourcePath: REPORT_RESOURCE_PATH,
    businessScopes: REPORT_BUSINESS_SCOPES,
    grantsTable: 'report_oauth_grants',
    codesTable: 'report_oauth_codes',
    tokensTable: 'report_oauth_tokens',
    tokenPrefixes: { access: 'rsa_', refresh: 'rsr_' },
    grantPrefix: 'rsg_',
    clientPrefix: 'bsc_', // 客户端注册表共享，前缀沿用简报的客户端命名空间
    auditPrefix: 'report.oauth',
    consentPath: '/admin/report-oauth/consent',
    legacyRedirectPaths,
    maxUnauthorizedClients,
    maxPending,
    maxPendingPerClient,
    validateGrant: (grant, time) => validGrant(db, grant, { now: time }),
    readAccess: (tokenHash, time) => readAccess(db, tokenHash, time),
    // 报告资源没有系列选择：同意页只选 scopes；身份附带共享客户端 ID（待审查重与草稿归属的键）
    identityExtras: (grant) => ({ fields: { clientId: grant.client_id }, check: () => {} }),
  });
}

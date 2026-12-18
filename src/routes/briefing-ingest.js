// 已认证的 HTTP 接收及官方 MCP SDK v2，传输仅使用 JSON。
// SDK 分发前，由 Fastify 统一限制正文、校验权限并设置安全头。
import { Server, createMcpHandler, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { BriefingError } from '../services/briefings.js';
import { BriefingOAuthError } from '../services/briefing-oauth.js';
import { createThrottle } from '../lib/auth.js';
import packageInfo from '../../package.json' with { type: 'json' };

export const BRIEFING_BODY_LIMIT = 2 * 1024 * 1024;
export const BRIEFING_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25'];
const LEGACY = '2025-11-25';
const MODERN = '2026-07-28';
const MCP_PATH = '/mcp/briefings';
const HTTP_PATH = '/briefings-api/v1/briefings';
const MACHINE_CONFIG = { briefingMachine: true, briefingIngest: true };
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const own = (value, key) => Object.hasOwn(value, key);
const serverInfo = { name: 'ai-sota-briefings', version: packageInfo.version };
// null 表示具备任一业务权限即可调用。
const scopes = { submit_tech_briefing: 'briefings:submit', get_briefing_submission_status: 'briefings:read-own', list_authorized_feeds: null };
const BUSINESS_SCOPES = ['briefings:submit', 'briefings:read-own'];
const str = maxLength => ({ type: 'string', maxLength });
const dateSchema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const identityProperties = { feed_id: str(128), brief_date: dateSchema };
const submitSchema = {
  type: 'object', additionalProperties: false,
  required: ['feed_id', 'brief_date', 'title', 'generated_at', 'markdown'],
  properties: {
    ...identityProperties, title: { ...str(200), minLength: 1 }, generated_at: { type: 'string', format: 'date-time' },
    markdown: { type: 'string', minLength: 1, description: 'Nonempty standalone Markdown, at most 1 MiB of UTF-8. Use verified HTTP/HTTPS source links; platform-internal cite/filecite markers are rejected with unresolved_citation. Correct the content before retrying.' },
    summary: str(400), tags: { type: 'array', maxItems: 10, items: { ...str(24), minLength: 1 } },
    sources: { type: 'array', maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['title', 'url'], properties: { title: str(200), url: str(2048) } } },
    model: str(128), run_id: str(128),
  },
};
const statusSchema = { type: 'object', additionalProperties: false, required: ['feed_id', 'brief_date'], properties: identityProperties };
// 输出结构不限制额外字段：MCP 客户端会缓存连接时取得的工具定义，回执新增字段后，按旧定义校验的客户端
// 若遇到“禁止额外字段”会把成功回执判为失败（v1.28.0 增加 item_check 时曾发生）。实际输出仍由 safeOutput 按白名单生成；
// 输入结构保持严格。
const outputProperties = {
  briefing_id: { type: 'string' }, feed_id: { type: 'string' }, brief_date: dateSchema,
  submission_status: { type: 'string' }, briefing_status: { type: 'string' },
  pending_revision: { type: ['integer', 'null'] }, pending_status: { type: ['string', 'null'] },
  version_seq: { type: ['integer', 'null'] }, publication_method: { type: ['string', 'null'] },
  duplicate: { type: 'boolean' }, reason: { type: 'string' }, review_reason: { type: 'string' }, public_url: { type: 'string' },
  // 条目格式自检：按来源选用的格式识别出的条目数；无法识别时给出原因，写法问题逐条列出（不影响接收与审核）
  item_check: {
    type: 'object', required: ['format', 'recognized', 'issues'],
    description: 'Item format self-check against the source format: recognized item count, reason when items cannot be recognized, and per-item issues. Informational only.',
    properties: { format: { type: 'string' }, recognized: { type: 'integer', minimum: 0 }, reason: { type: 'string' }, issues: { type: 'array', maxItems: 20, items: { type: 'string' } } },
  },
};
const failureSchema = { type: 'object', required: ['ok', 'error'], properties: { ok: { const: false }, error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' }, retry_after: { type: 'integer', minimum: 1 } } } } };
// 根节点须声明 type: 'object'：SDK 在 2025-11-25 协议的 tools/list 中会把非 object 根节点包装成 {result: …}，
// 而 tools/call 返回的是平铺的 structuredContent，二者对不上
const resultSchema = required => ({ type: 'object', anyOf: [{ type: 'object', required, properties: outputProperties }, failureSchema] });
const feedListSchema = {
  type: 'object',
  anyOf: [{
    type: 'object', required: ['feeds', 'current_brief_date'],
    properties: {
      feeds: { type: 'array', items: { type: 'object', required: ['feed_id', 'name', 'source', 'transports', 'accepts_submissions'], properties: { feed_id: { type: 'string' }, name: { type: 'string' }, source: { type: 'string' }, transports: { type: 'array', items: { enum: ['mcp', 'http'] } }, accepts_submissions: { type: 'boolean' } } } },
      current_brief_date: dateSchema,
    },
  }, failureSchema],
};
export const BRIEFING_TOOLS = [
  { name: 'submit_tech_briefing', title: '提交科技简报', description: 'Submit one briefing for an authorized series and date. Eligible first submissions may publish automatically; revisions require administrator review. Retry identical content to recover its own receipt.', inputSchema: submitSchema, outputSchema: resultSchema(['briefing_id', 'feed_id', 'brief_date', 'submission_status', 'briefing_status', 'duplicate']), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'get_briefing_submission_status', title: '查询简报日期槽', description: 'Read the current date-slot overview for an authorized series. This overview does not prove the disposition of a particular input; retry its identical submission for that receipt.', inputSchema: statusSchema, outputSchema: resultSchema(['briefing_id', 'feed_id', 'brief_date', 'briefing_status']), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'list_authorized_feeds', title: '列出已授权系列', description: 'List the briefing series this credential may use, with the feed_id required by submit_tech_briefing and get_briefing_submission_status, plus current_brief_date: the current business date (Asia/Shanghai), which brief_date may differ from by at most one day. accepts_submissions is false when the series is paused, does not allow this transport, or the credential lacks submit permission.', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, outputSchema: feedListSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
];

export class TransportError extends Error {
  constructor(status, code, message, rpcCode = -32000, data) { super(message); Object.assign(this, { status, code, rpcCode, data }); }
}
export const fail = (...args) => { throw new TransportError(...args); };
export function rpcId(body) { return object(body) && (typeof body.id === 'string' || (typeof body.id === 'number' && Number.isFinite(body.id))) ? body.id : undefined; }
export function rpcError(body, code, message, data) { const id = rpcId(body); return { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } }; }
export function normalizeHost(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\\/@?#\s,]/u.test(value)) return '';
  try { const url = new URL(`https://${value}`); return url.username || url.password || url.pathname !== '/' ? '' : url.host; } catch { return ''; }
}
export function secureOrigin(value) { const origin = trustedSiteOrigin(value); return origin && new URL(origin).protocol === 'https:' ? origin : ''; }
export function hostConfig(config) {
  const configured = trustedSiteOrigin(config.publicUrl);
  const hosts = new Set((Array.isArray(config.briefingsAllowedHosts) ? config.briefingsAllowedHosts : []).map(normalizeHost).filter(Boolean));
  if (configured) hosts.add(new URL(configured).host);
  const origins = new Set([...hosts].map(host => `https://${host}`));
  for (const value of config.briefingsAllowedOrigins || []) { const origin = secureOrigin(value); if (origin) origins.add(origin); }
  return { hosts, origins };
}
export function fixedWindow({ max, windowMs = 60000, clock, maxKeys = 4096 }) {
  const keys = new Map();
  return key => {
    const now = Number(clock());
    let row = keys.get(key);
    if (!row || now >= row.until) {
      if (keys.size >= maxKeys) { for (const [id, value] of keys) if (now >= value.until) keys.delete(id); }
      if (keys.size >= maxKeys && !keys.has(key)) return 60;
      row = { count: 0, until: now + windowMs }; keys.set(key, row);
    }
    row.count++;
    return row.count > max ? Math.max(1, Math.ceil((row.until - now) / 1000)) : 0;
  };
}
function decodeHeader(value) {
  if (typeof value !== 'string' || !/^[\x20-\x7e]+$/.test(value) || value.trim() !== value) return null;
  if (value.startsWith('=?base64?') && value.endsWith('?=')) {
    const encoded = value.slice(9, -2);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
    const bytes = Buffer.from(encoded, 'base64');
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  return value;
}
export function checkProtocol(req) {
  const body = req.body;
  if (!object(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || !body.method || (own(body, 'id') && rpcId(body) === undefined) || (own(body, 'params') && !object(body.params)) || own(body, 'result') || own(body, 'error')) fail(400, 'invalid_request', 'Invalid JSON-RPC request', -32600);
  const params = body.params || {};
  const meta = params._meta;
  const header = req.headers['mcp-protocol-version'];
  // 旧版握手按规范协商：initialize 不带版本请求头、请求的版本又不是 2025-11-25 时，
  // 不直接拒绝，回复本站支持的 2025-11-25（由 SDK 生成），客户端不接受可自行断开。
  // 协商只发生在握手；此后的请求仍须带受支持的版本请求头。
  const negotiating = !header && body.method === 'initialize' && typeof params.protocolVersion === 'string' && params.protocolVersion !== LEGACY;
  // 仅旧版初始化可通过正文确定协议版本；
  // 其他请求缺少版本请求头时不采用默认版本。
  const version = negotiating ? LEGACY : header || (body.method === 'initialize' ? params.protocolVersion : undefined);
  if (!version) fail(400, 'header_mismatch', 'Required protocol header is missing', -32020);
  if (!BRIEFING_PROTOCOL_VERSIONS.includes(version)) fail(400, 'unsupported_protocol_version', 'Unsupported protocol version', -32022, { supported: BRIEFING_PROTOCOL_VERSIONS, requested: typeof version === 'string' ? version : '' });
  if (version === MODERN) {
    if (!header || !object(meta) || meta['io.modelcontextprotocol/protocolVersion'] !== header || !object(meta['io.modelcontextprotocol/clientCapabilities']) || req.headers['mcp-method'] !== body.method) fail(400, 'header_mismatch', 'Request headers and metadata must agree', -32020);
    if (meta['io.modelcontextprotocol/clientInfo'] !== undefined && (!object(meta['io.modelcontextprotocol/clientInfo']) || typeof meta['io.modelcontextprotocol/clientInfo'].name !== 'string' || typeof meta['io.modelcontextprotocol/clientInfo'].version !== 'string')) fail(400, 'invalid_params', 'Invalid client metadata', -32602);
    const sourceName = body.method === 'tools/call' ? params.name : body.method === 'resources/read' ? params.uri : body.method === 'prompts/get' ? params.name : undefined;
    if (sourceName !== undefined && (typeof sourceName !== 'string' || decodeHeader(req.headers['mcp-name']) !== sourceName)) fail(400, 'header_mismatch', 'Mcp-Name must match the request body', -32020);
    if (body.method === 'tools/call' && sourceName === undefined) fail(400, 'header_mismatch', 'Required Mcp-Name is missing', -32020);
    if (sourceName === undefined && req.headers['mcp-name'] !== undefined) fail(400, 'header_mismatch', 'Unexpected Mcp-Name header', -32020);
  } else {
    const declared = negotiating ? params.protocolVersion : LEGACY;
    if (meta !== undefined && (!object(meta) || (own(meta, 'io.modelcontextprotocol/protocolVersion') && meta['io.modelcontextprotocol/protocolVersion'] !== declared))) fail(400, 'header_mismatch', 'Protocol metadata does not match the request header', -32020);
    if (req.headers['mcp-method'] !== undefined && req.headers['mcp-method'] !== body.method) fail(400, 'header_mismatch', 'Mcp-Method does not match the request body', -32020);
    if (req.headers['mcp-name'] !== undefined && decodeHeader(req.headers['mcp-name']) !== params.name) fail(400, 'header_mismatch', 'Mcp-Name does not match the request body', -32020);
    if (body.method === 'initialize' && !negotiating && params.protocolVersion !== LEGACY) fail(400, 'header_mismatch', 'Initialize version does not match the request header', -32020);
  }
  return version;
}
export function publicFailure(error) {
  const known = error instanceof BriefingError || error instanceof BriefingOAuthError || error instanceof TransportError;
  const status = known ? error.status : error.statusCode || 500;
  // 全局限流抛出通用 Error（无业务错误码）；统一映射为机器入口既有的限流错误码，
  // 不伪装成 server_error 或畸形请求。
  if (!known && status === 429) {
    return { status: 429, code: 'request_rate_limit', message: 'Request rate exceeded', retryAfter: error.retryAfter };
  }
  // 错误消息使用服务端固定模板，不序列化异常、请求头、
  // 请求正文、查询串、凭据或敏感扫描命中。
  const code = known ? error.code || error.error || 'invalid_request' : status === 413 ? 'payload_too_large' : status === 415 ? 'unsupported_media_type' : status === 400 ? 'invalid_json' : 'server_error';
  const message = known ? error.message : status === 413 ? 'Request exceeds 2 MiB limit' : status === 415 ? 'Use application/json' : status === 400 ? 'Invalid JSON request' : 'Request could not be processed';
  return { status, code, message, retryAfter: error.retryAfter };
}
// 拒绝诊断：客户端通常只显示 HTTP 状态码，看不到 JSON-RPC 错误内容，须由服务端记录被拒原因。
// 只按白名单记录请求形状（方法、协议版本、字段名、客户端名称），不记录参数值、正文、凭据与查询串。
const clip = (value, max = 80) => typeof value === 'string' ? value.slice(0, max) : value === undefined || value === null ? undefined : `<${Array.isArray(value) ? 'array' : typeof value}>`;
const keysOf = value => object(value) ? Object.keys(value).slice(0, 30).map(key => key.slice(0, 60)) : undefined;
const kindOf = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
// 认证方案名只按白名单记录：没有方案名、直接写令牌的头，第一段就是令牌本身，不能原样记录。
const AUTH_SCHEMES = new Map(['Bearer', 'Basic', 'Digest', 'DPoP', 'Token', 'ApiKey'].map(name => [name.toLowerCase(), name]));
// 格式不合规的 Authorization 只记录方案名与问题类型，不记录头的值。
function authorizationShape(header) {
  if (typeof header !== 'string' || !header.trim()) return { authScheme: undefined, authIssue: 'empty' };
  const parts = header.trim().split(/\s+/);
  const authScheme = AUTH_SCHEMES.get(parts[0].toLowerCase()) || 'other';
  const authIssue = authScheme !== 'Bearer' ? 'unsupported_scheme'
    : parts.length === 1 ? 'missing_token'
    : parts.length > 2 ? 'extra_parts'
    : parts[1].length > 1024 ? 'too_long'
    : !/^[A-Za-z0-9._~-]+$/.test(parts[1]) ? 'invalid_characters'
    : header !== `${parts[0]} ${parts[1]}` ? 'irregular_whitespace' : 'unrecognized';
  return { authScheme, authIssue };
}
function rejectionFields(req, { status, code, message, rpcCode }) {
  const mcp = req.routeOptions?.url === MCP_PATH;
  const identity = req.briefingIdentity;
  const hasHeader = req.headers.authorization !== undefined;
  // briefingTokenPresented 在 Host、HTTPS、Origin 等前置检查通过后才设置：undefined 表示凭据尚未检查（unchecked），
  // 只有已检查且为 false 才是格式不合规（malformed）。
  const malformed = !identity && req.briefingTokenPresented === false && hasHeader;
  const fields = {
    // 本站错误消息是固定模板；SDK 的校验消息只含字段路径与期望类型，压成一行后截断
    endpoint: req.routeOptions?.url || MCP_PATH, status, code: clip(code, 60), message: clip(typeof message === 'string' ? message.replace(/\s+/g, ' ') : message, 200), rpcCode,
    credential: identity ? identity.kind || identity.type || 'fixed' : req.briefingTokenPresented ? 'rejected' : malformed ? 'malformed' : hasHeader ? 'unchecked' : 'none',
    ...(malformed ? authorizationShape(req.headers.authorization) : {}),
    channel: clip(identity?.channelKey ?? identity?.channel_key, 60),
    userAgent: clip(req.headers['user-agent'], 160), contentType: clip(req.headers['content-type'], 100),
  };
  if (!mcp) return fields;
  const body = req.body, params = object(body) && object(body.params) ? body.params : undefined;
  const meta = object(params?._meta) ? params._meta : undefined;
  const clientInfo = object(params?.clientInfo) ? params.clientInfo : object(meta?.['io.modelcontextprotocol/clientInfo']) ? meta['io.modelcontextprotocol/clientInfo'] : undefined;
  return {
    ...fields,
    accept: clip(req.headers.accept, 100), protocolHeader: clip(req.headers['mcp-protocol-version'], 40),
    methodHeader: clip(req.headers['mcp-method'], 60), nameHeader: req.headers['mcp-name'] !== undefined, sessionHeader: req.headers['mcp-session-id'] !== undefined,
    bodyKind: body === undefined ? undefined : kindOf(body), rpcMethod: clip(body?.method, 60), idKind: object(body) && own(body, 'id') ? kindOf(body.id) : undefined,
    paramKeys: keysOf(params), metaKeys: keysOf(meta),
    requestedVersion: body?.method === 'initialize' ? clip(params?.protocolVersion, 40) : undefined,
    client: clientInfo ? { name: clip(clientInfo.name), version: clip(clientInfo.version, 40) } : undefined,
    tool: body?.method === 'tools/call' ? clip(params?.name) : undefined,
    argumentsKind: body?.method === 'tools/call' && params && own(params, 'arguments') ? kindOf(params.arguments) : undefined,
    argumentKeys: body?.method === 'tools/call' ? keysOf(params?.arguments) : undefined,
  };
}
const safeOutputKeys = new Set(Object.keys(outputProperties));
// 系列清单按字段白名单输出，服务层新增字段不会自动外露。
function safeFeedList(value) {
  if (!object(value) || !Array.isArray(value.feeds) || typeof value.current_brief_date !== 'string') fail(500, 'server_error', 'Invalid service response', -32603);
  return {
    feeds: value.feeds.map(feed => ({ feed_id: String(feed.feed_id), name: String(feed.name), source: String(feed.source), transports: Array.isArray(feed.transports) ? feed.transports.filter(item => item === 'mcp' || item === 'http') : [], accepts_submissions: feed.accepts_submissions === true })),
    current_brief_date: value.current_brief_date,
  };
}
function safeOutput(value) {
  if (!object(value)) fail(500, 'server_error', 'Invalid service response', -32603);
  const out = Object.fromEntries(Object.entries(value).filter(([key]) => safeOutputKeys.has(key)));
  if (out.item_check !== undefined) {
    const c = object(out.item_check) ? out.item_check : null;
    if (c && typeof c.format === 'string' && Number.isInteger(c.recognized) && Array.isArray(c.issues)) {
      out.item_check = { format: c.format, recognized: c.recognized, ...(typeof c.reason === 'string' && c.reason ? { reason: c.reason } : {}), issues: c.issues.filter(x => typeof x === 'string').slice(0, 20) };
    } else delete out.item_check;
  }
  return out;
}

// SDK 每创建一个 json 模式处理器就 console.warn 一次固定提示；本服务按请求创建处理器且有意不推送中途通知，
// 只过滤这一条，避免每次 MCP 调用刷屏淹没诊断日志。创建过程是同步的，临时替换不会影响其他请求的输出。
const JSON_MODE_NOTICE = "responseMode: 'json' drops mid-call notifications.";
export function quietMcpHandler(factory, options) {
  const warn = console.warn;
  console.warn = (...args) => { if (!(typeof args[0] === 'string' && args[0].startsWith(JSON_MODE_NOTICE))) warn.apply(console, args); };
  try { return createMcpHandler(factory, options); } finally { console.warn = warn; }
}

/** Registers an encapsulated plugin, independent from /api and /admin auth. */
export function registerBriefingIngest(app, { briefings, oauth, config = {}, log = app.log, clock = Date.now, onPendingReview } = {}) {
  const { hosts, origins } = hostConfig(config);
  const validLimit = fixedWindow({ max: config.briefingsRatePerMin || 20, clock });
  const invalidIpLimit = fixedWindow({ max: config.briefingsInvalidRatePerMin || 40, clock });
  const invalidGlobalLimit = fixedWindow({ max: config.briefingsInvalidGlobalRatePerMin || 400, clock });
  const active = new Map();
  // 诊断日志自身有全局上限，避免异常流量刷屏。
  const diagnosticBudget = createThrottle({ max: 120, maxKeys: 1 });
  function logRejection(req, value) {
    // 完全不带 Authorization 头的 401 是 OAuth 发现流程的正常第一步，不记录；
    // 带了头但格式不合规（如重复 Bearer 前缀、非法字符、其他认证方案）属于客户端配置错误，照常记录。
    if (value.status === 401 && req.headers.authorization === undefined) return;
    if (!diagnosticBudget('*')) return;
    log?.warn?.({ briefingRejected: rejectionFields(req, value) }, 'Briefing request rejected');
  }
  function challenge(reply, scope, invalidToken) {
    const value = oauth?.challenge?.(scope, { invalidToken }) || (scope ? `Bearer error="insufficient_scope", scope="${scope}"` : invalidToken ? 'Bearer error="invalid_token"' : 'Bearer');
    reply.header('WWW-Authenticate', value);
  }
  function sendError(req, reply, error) {
    const value = publicFailure(error);
    if (value.status === 401 || (value.status === 403 && value.code === 'insufficient_scope')) challenge(reply, value.status === 403 ? error.scope || req.briefingScope : undefined, value.status === 401 && req.briefingTokenPresented);
    if (value.status === 429) {
      const existing = Number(reply.getHeader('retry-after'));
      const retryAfter = value.retryAfter ?? (Number.isFinite(existing) && existing > 0 ? existing : 60);
      reply.header('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    }
    if (value.status >= 500) log?.error?.({ path: req.routeOptions?.url || MCP_PATH, reason: 'briefing_request_failed' }, 'Briefing request failed');
    else if (value.status >= 400) logRejection(req, { ...value, rpcCode: error.rpcCode });
    const mcp = req.routeOptions?.url === MCP_PATH;
    return reply.code(value.status).type('application/json; charset=utf-8').send(mcp ? rpcError(req.body, error.rpcCode || (value.status >= 500 ? -32603 : -32000), value.message, error.data) : { error: value.code, message: value.message });
  }
  async function authenticated(req, reply) {
    if (!hosts.size) fail(503, 'intake_disabled', 'Configure a trusted HTTPS intake host');
    if (!hosts.has(normalizeHost(req.headers.host))) fail(403, 'host_not_allowed', 'Host is not allowed');
    if (req.protocol !== 'https') fail(403, 'https_required', 'HTTPS is required');
    if (req.routeOptions.url === MCP_PATH && req.raw.url.includes('?')) fail(400, 'invalid_request', 'Use the configured MCP endpoint without a query string', -32600);
    if (req.headers.origin !== undefined) {
      const origin = secureOrigin(req.headers.origin);
      if (!origin || origin !== req.headers.origin || !origins.has(origin)) fail(403, 'origin_not_allowed', 'Origin is not allowed');
    }
    const transport = req.routeOptions.url === MCP_PATH ? 'mcp' : 'http';
    const authorization = req.headers.authorization;
    const match = typeof authorization === 'string' && /^Bearer ([A-Za-z0-9._~-]{1,1024})$/i.exec(authorization);
    req.briefingTokenPresented = Boolean(match);
    let identity;
    try {
      if (!match) fail(401, 'invalid_token', 'A valid Bearer credential is required');
      // HTTP 不属于 OAuth 资源，即使服务层可以接受
      // OAuth，也不能扩大 HTTP 路由允许的凭据类型。
      if (match[1].startsWith('bsa_') || match[1].startsWith('bsr_')) {
        if (transport !== 'mcp' || !oauth?.enabled) fail(401, 'invalid_token', 'Credential is not valid for this resource');
        identity = await oauth.authenticateAccess(match[1], { transport });
      } else identity = await briefings.authenticate(match[1], transport);
      if (transport === 'http' && (identity.kind === 'oauth' || identity.type === 'oauth')) fail(401, 'invalid_token', 'HTTP intake requires a fixed briefing credential');
    } catch (error) {
      const retryAfter = Math.max(invalidIpLimit(req.ip), invalidGlobalLimit('global'));
      if (retryAfter) { const e = new TransportError(429, 'authentication_rate_limit', 'Authentication request rate exceeded'); e.retryAfter = retryAfter; throw e; }
      throw error;
    }
    const connectionKey = identity.connectionId || (identity.grantId ? `oauth:${identity.grantId}` : identity.tokenId || identity.id ? `fixed:${identity.tokenId || identity.id}` : undefined);
    if (!connectionKey) fail(500, 'server_error', 'Credential has no stable connection identity', -32603);
    const retryAfter = validLimit(connectionKey);
    if (retryAfter) { const error = new TransportError(429, 'request_rate_limit', 'Connection request rate exceeded'); error.retryAfter = retryAfter; throw error; }
    req.briefingIdentity = identity;
    req.briefingConnectionKey = connectionKey;
  }
  async function work(req, action) {
    const key = req.briefingConnectionKey;
    if ((active.get(key) || 0) >= (config.briefingsMaxConcurrent || 2)) fail(429, 'concurrency_limit', 'Connection already has two active requests');
    active.set(key, (active.get(key) || 0) + 1);
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.raw.on('aborted', abort);
    // 处理结束前响应连接关闭，按取消处理。
    // 实际工作结束前，取消不会释放并发槽位。
    req.raw.socket?.on('close', abort);
    try { if (req.raw.aborted) controller.abort(); return await action(controller.signal); }
    finally {
      req.raw.off('aborted', abort); req.raw.socket?.off('close', abort);
      const count = (active.get(key) || 1) - 1;
      if (count) active.set(key, count); else active.delete(key);
    }
  }
  // 机器提交进入待审时异步通知管理员：不等待发送、不影响回执；重复提交（取回原回执）不再通知。
  function announcePending(result, req, transport) {
    if (typeof onPendingReview !== 'function' || result?.submission_status !== 'pending_review' || result.duplicate) return;
    const credential = req.briefingIdentity?.kind === 'oauth' ? 'oauth' : 'fixed';
    Promise.resolve().then(() => onPendingReview({ receipt: result, credential, transport })).catch(() => {});
  }
  function checkScope(req, scope, feedId) {
    req.briefingScope = scope ?? undefined;
    const granted = req.briefingIdentity.scopes || [];
    if (scope ? !granted.includes(scope) : !BUSINESS_SCOPES.some(item => granted.includes(item))) { const error = new TransportError(403, 'insufficient_scope', 'Required business permission is missing'); error.scope = scope ?? scopes.get_briefing_submission_status; throw error; }
    if (req.briefingIdentity.kind === 'oauth') oauth.revalidate(req.briefingIdentity, { transport: 'mcp', scope: scope ?? undefined, feedId });
  }
  async function sdkRequest(req, reply, version, signal) {
    let fatal, toolWork;
    const factory = () => {
      const server = new Server(serverInfo, {
        capabilities: { tools: {} }, supportedProtocolVersions: BRIEFING_PROTOCOL_VERSIONS,
        instructions: 'Call list_authorized_feeds first to get the feed_id and current business date, then submit briefings or read date-slot status for authorized series only. No subscriptions or sessions.',
      });
      server.setRequestHandler('tools/list', () => ({ tools: BRIEFING_TOOLS }));
      server.setRequestHandler('tools/call', request => {
        toolWork = (async () => {
          const params = request.params;
          let value, isError = false;
          try {
            if (params.name === 'submit_tech_briefing') {
              value = safeOutput(await briefings.submit(params.arguments, req.briefingIdentity, { transport: 'mcp', signal }));
              announcePending(value, req, 'mcp');
            }
            else if (params.name === 'list_authorized_feeds') value = safeFeedList(await briefings.listAuthorizedFeeds(req.briefingIdentity, { transport: 'mcp' }));
            else {
              if (Object.keys(params.arguments).some(key => !['feed_id', 'brief_date'].includes(key)) || typeof params.arguments.feed_id !== 'string' || typeof params.arguments.brief_date !== 'string') throw new BriefingError('feed_id and brief_date are required strings');
              value = safeOutput(await briefings.getOwnStatus(params.arguments.feed_id, params.arguments.brief_date, req.briefingIdentity, { transport: 'mcp' }));
            }
          } catch (error) {
            const failure = publicFailure(error);
            if ([401, 403, 429].includes(failure.status) || failure.status >= 500) { fatal = error; throw error; }
            isError = true; value = { ok: false, error: { code: failure.code, message: failure.message } };
          }
          return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError };
        })();
        return toolWork;
      });
      // SDK 错误日志不得包含请求正文、凭据或扫描片段。
      server.onerror = () => log?.error?.({ code: 'mcp_sdk_error' }, 'MCP request could not be processed');
      return server;
    };
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    const request = new Request(`https://${req.headers.host}${MCP_PATH}`, { method: 'POST', headers, signal });
    let close;
    try {
      let response;
      if (version === LEGACY) {
        // SDK 的旧版默认回退会开启 SSE，必须显式指定 JSON 模式，
        // 即使已认证客户端同时接受两种媒体类型也一样。
        const server = factory();
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: BRIEFING_BODY_LIMIT });
        close = async () => { await transport.close(); await server.close(); };
        await server.connect(transport);
        response = await transport.handleRequest(request, { parsedBody: req.body });
      } else {
        const handler = quietMcpHandler(factory, { legacy: 'reject', responseMode: 'json', maxRequestBodySize: BRIEFING_BODY_LIMIT });
        close = () => handler.close();
        response = await handler.fetch(request, { parsedBody: req.body });
      }
      // 保留 Fastify onSend 的全部安全头，不直接写入 reply.raw。
      const payload = await response.text();
      if (fatal) throw fatal;
      if (response.status !== 202 && !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) fail(500, 'server_error', 'Unexpected MCP response mode', -32603);
      // SDK 自身拒绝的请求不经过 sendError：HTTP 4xx 或 JSON-RPC 错误回复同样记入拒绝诊断。
      if (response.status < 500 && payload) {
        let parsed; try { parsed = JSON.parse(payload); } catch { parsed = undefined; }
        const rpc = object(parsed) && object(parsed.error) ? parsed.error : undefined;
        if (response.status >= 400 || rpc) logRejection(req, { status: response.status, code: 'sdk_rejected', message: typeof rpc?.message === 'string' ? rpc.message : '', rpcCode: Number.isInteger(rpc?.code) ? rpc.code : undefined });
      }
      reply.code(response.status);
      for (const name of ['content-type', 'allow', 'retry-after']) if (response.headers.has(name)) reply.header(name, response.headers.get(name));
      return reply.send(payload || undefined);
    } finally {
      // 客户端断连可能在异步工具结束前中止 SDK 响应。
      // 实际工作结束前继续占用该请求的并发槽位。
      await toolWork?.catch(() => {});
      await close?.();
    }
  }
  app.register(async machine => {
    machine.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').header('Referrer-Policy', 'no-referrer');
      try { await authenticated(req, reply); } catch (error) { return sendError(req, reply, error); }
    });
    machine.setErrorHandler((error, req, reply) => sendError(req, reply, error));
    machine.post(HTTP_PATH, { config: MACHINE_CONFIG, bodyLimit: BRIEFING_BODY_LIMIT }, async (req, reply) => {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'unsupported_media_type', 'Use application/json');
      checkScope(req, scopes.submit_tech_briefing, req.body?.feed_id);
      return work(req, async signal => {
        const result = safeOutput(await briefings.submit(req.body, req.briefingIdentity, { transport: 'http', signal }));
        announcePending(result, req, 'http');
        return reply.send(result);
      });
    });
    machine.get(`${HTTP_PATH}/:feedId/:briefDate/status`, { config: MACHINE_CONFIG }, async req => {
      checkScope(req, scopes.get_briefing_submission_status, req.params.feedId);
      return work(req, async () => safeOutput(await briefings.getOwnStatus(req.params.feedId, req.params.briefDate, req.briefingIdentity, { transport: 'http' })));
    });
    machine.post(MCP_PATH, { config: MACHINE_CONFIG, bodyLimit: BRIEFING_BODY_LIMIT }, async (req, reply) => work(req, async signal => {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'unsupported_media_type', 'Use application/json');
      const accept = String(req.headers.accept || '').split(',').map(value => value.trim().split(';')[0]);
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) fail(406, 'not_acceptable', 'Accept application/json and text/event-stream');
      const version = checkProtocol(req);
      const body = req.body, params = body.params || {};
      if (!own(body, 'id')) {
        if (version !== LEGACY || !body.method.startsWith('notifications/')) fail(400, 'invalid_request', 'Notification is not supported', -32600);
        // 通知无需回复：本站无会话、不推送进度，取消、进度等其他通知接收后直接忽略，不交给 SDK。
        if (body.method !== 'notifications/initialized') return reply.code(202).send();
        if (Object.keys(params).some(key => key !== '_meta')) fail(400, 'invalid_params', 'Invalid initialized notification', -32602);
      } else if (body.method === 'initialize' && version === LEGACY) {
        if (!object(params.capabilities) || !object(params.clientInfo) || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') fail(400, 'invalid_params', 'Invalid initialize parameters', -32602);
      } else if (body.method === 'ping' && version === LEGACY) {
        // 2025-11-25 规范要求接收方必须响应 ping，由 SDK 返回空结果。
        if (Object.keys(params).some(key => key !== '_meta')) fail(400, 'invalid_params', 'Invalid ping parameters', -32602);
      } else if (body.method === 'tools/list') {
        if (params.cursor !== undefined) fail(400, 'invalid_params', 'Pagination cursor is not supported', -32602);
      } else if (body.method === 'tools/call') {
        // 无参数工具允许省略 arguments（MCP 中该字段可选）；部分客户端对无参数工具传 null，按省略处理。
        // 部分客户端（如 Gemini）还会给无参数工具附加自带的说明字段（toolAction、explanation 等）。
        // 该工具只读且不接受任何参数，多余字段一律忽略，并从交给 SDK 的正文中去掉，避免按工具定义再次被拒。
        if (params.name === 'list_authorized_feeds' && (params.arguments === null || object(params.arguments))) delete params.arguments;
        const noArguments = params.name === 'list_authorized_feeds' && params.arguments === undefined;
        if (typeof params.name !== 'string' || !own(scopes, params.name) || (!noArguments && !object(params.arguments)) || Object.keys(params).some(key => !['name', 'arguments', '_meta'].includes(key))) fail(400, 'invalid_params', 'Invalid tool call parameters or unknown tool', -32602);
        checkScope(req, scopes[params.name], params.arguments?.feed_id);
      } else if (!(body.method === 'server/discover' && version === MODERN)) {
        // 在 SDK 建立 SSE 交互前拒绝订阅请求。
        fail(404, 'method_not_found', 'Method not found', -32601);
      }
      return sdkRequest(req, reply, version, signal);
    }));
    machine.route({ method: ['GET', 'DELETE', 'HEAD'], url: MCP_PATH, config: MACHINE_CONFIG, handler: (req, reply) => work(req, async () => reply.header('Allow', 'POST').code(405).type('application/json; charset=utf-8').send(rpcError(undefined, -32600, 'Use POST'))) });
  });
}

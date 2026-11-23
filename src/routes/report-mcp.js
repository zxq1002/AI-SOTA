// 报告发布 MCP（/mcp/reports）：通用报告上传服务（决策 4）。
// 传输、OAuth、scopes、限流与状态查询不绑分类；发布与规约工具按分类注册表提供（本期仅报告解读）。
// 发布业务路径复用 store.createDraft / commitDraft，本层只做 MCP 契约与资源守卫：
// 目标校验先于写操作、待审查重幂等回执、扫描回执脱敏、终态可追踪。
import { Server, createMcpHandler, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { slugify } from '../lib/meta.js';
import { analyzeFencePairs } from '../lib/report-format-check.js';
import { createThrottle } from '../lib/auth.js';
import { UserError } from '../services/store.js';
import {
  BRIEFING_BODY_LIMIT, BRIEFING_PROTOCOL_VERSIONS, checkProtocol, fail, fixedWindow, hostConfig,
  normalizeHost, object, own, publicFailure, quietMcpHandler, rpcError, secureOrigin, TransportError,
} from './briefing-ingest.js';
import {
  REPORT_FORMAT_SPEC_DIGEST, REPORT_FORMAT_SPEC_MARKDOWN, REPORT_FORMAT_MACHINE_RULES,
} from '../content/report-format-spec.js';
import {
  REPORT_MCP_TOOL_REGISTRY, REPORT_MCP_TOOL_SCOPES, REPORT_MCP_TOOLS,
} from '../content/report-mcp-tools.js';
import packageInfo from '../../package.json' with { type: 'json' };

const MCP_PATH = '/mcp/reports';
const LEGACY = '2025-11-25';
const BODY_LIMIT = BRIEFING_BODY_LIMIT;
const MACHINE_CONFIG = { briefingMachine: true };
const serverInfo = { name: 'ai-sota-reports', version: packageInfo.version };
// tools/list 由分类工具注册表派生：注册表是代码配置，后台动态分类不会混入
const REGISTERED_TOOLS = new Set(REPORT_MCP_TOOL_REGISTRY.flatMap((entry) => entry.tools));
const TOOLS = REPORT_MCP_TOOLS.filter((tool) => REGISTERED_TOOLS.has(tool.name));

export function registerReportMcp(app, { oauth, store, config = {}, log = app.log, clock = Date.now, onPendingReview, onPublished } = {}) {
  if (!oauth?.enabled) return;
  const { hosts, origins } = hostConfig(config);
  const validLimit = fixedWindow({ max: config.briefingsRatePerMin || 20, clock });
  const invalidIpLimit = fixedWindow({ max: config.briefingsInvalidRatePerMin || 40, clock });
  const invalidGlobalLimit = fixedWindow({ max: config.briefingsInvalidGlobalRatePerMin || 400, clock });
  const active = new Map();
  const diagnosticBudget = createThrottle({ max: 120, maxKeys: 1 });
  const origin = trustedSiteOrigin(config.publicUrl) || '';
  const reviewUrlFor = (draftId) => (origin ? `${origin}/admin/drafts/${encodeURIComponent(draftId)}` : '');
  const publicUrlFor = (slug) => (origin ? `${origin}/r/${encodeURIComponent(slug)}` : '');

  function logRejection(req, value) {
    if (value.status === 401 && req.headers.authorization === undefined) return;
    if (!diagnosticBudget('*')) return;
    log?.warn?.({ code: 'REPORT_MCP_REJECTED', status: value.status, error: value.code, endpoint: MCP_PATH, rpcCode: value.rpcCode }, 'Report MCP request rejected');
  }
  function challenge(reply, scope, invalidToken) {
    reply.header('WWW-Authenticate', oauth.challenge(scope, { invalidToken }));
  }
  function sendError(req, reply, error) {
    const value = publicFailure(error);
    if (value.status === 401 || (value.status === 403 && value.code === 'insufficient_scope'))
      challenge(reply, value.status === 403 ? error.scope || req.reportScope : undefined, value.status === 401 && req.reportTokenPresented);
    if (value.status === 429) reply.header('Retry-After', String(Math.max(1, Math.ceil(value.retryAfter || 60))));
    if (value.status >= 500) log?.error?.({ path: MCP_PATH, reason: 'report_mcp_failed' }, 'Report MCP request failed');
    else if (value.status >= 400) logRejection(req, { ...value, rpcCode: error.rpcCode });
    return reply.code(value.status).type('application/json; charset=utf-8')
      .send(rpcError(req.body, error.rpcCode || (value.status >= 500 ? -32603 : -32000), value.message, error.data));
  }
  async function authenticated(req, reply) {
    if (!hosts.size) fail(503, 'intake_disabled', 'Configure a trusted HTTPS intake host');
    if (!hosts.has(normalizeHost(req.headers.host))) fail(403, 'host_not_allowed', 'Host is not allowed');
    if (req.protocol !== 'https') fail(403, 'https_required', 'HTTPS is required');
    if (req.raw.url.includes('?')) fail(400, 'invalid_request', 'Use the configured MCP endpoint without a query string', -32600);
    if (req.headers.origin !== undefined) {
      const value = secureOrigin(req.headers.origin);
      if (!value || value !== req.headers.origin || !origins.has(value)) fail(403, 'origin_not_allowed', 'Origin is not allowed');
    }
    const authorization = req.headers.authorization;
    const match = typeof authorization === 'string' && /^Bearer ([A-Za-z0-9._~-]{1,1024})$/i.exec(authorization);
    req.reportTokenPresented = Boolean(match);
    let identity;
    try {
      if (!match) fail(401, 'invalid_token', 'A valid Bearer credential is required');
      // 报告资源只接受报告发布 OAuth 令牌（简报令牌前缀不同，物理隔离）
      if (!/^(rsa_|rsr_)/.test(match[1])) fail(401, 'invalid_token', 'Credential is not valid for this resource');
      identity = oauth.authenticateAccess(match[1], { transport: 'mcp' });
    } catch (error) {
      const retryAfter = Math.max(invalidIpLimit(req.ip), invalidGlobalLimit('global'));
      if (retryAfter) { const limited = new TransportError(429, 'authentication_rate_limit', 'Authentication request rate exceeded'); limited.retryAfter = retryAfter; throw limited; }
      throw error;
    }
    const connectionKey = identity.grantId ? `oauth:${identity.grantId}` : undefined;
    if (!connectionKey) fail(500, 'server_error', 'Credential has no stable connection identity', -32603);
    const retryAfter = validLimit(connectionKey);
    if (retryAfter) { const error = new TransportError(429, 'request_rate_limit', 'Connection request rate exceeded'); error.retryAfter = retryAfter; throw error; }
    req.reportIdentity = identity;
    req.reportConnectionKey = connectionKey;
  }
  function checkScope(req, scope) {
    req.reportScope = scope;
    const granted = req.reportIdentity.scopes || [];
    if (!scope || !granted.includes(scope)) {
      const error = new TransportError(403, 'insufficient_scope', 'Required business permission is missing');
      error.scope = scope;
      throw error;
    }
    oauth.revalidate(req.reportIdentity, { transport: 'mcp', scope });
  }
  async function work(req, action) {
    const key = req.reportConnectionKey;
    if ((active.get(key) || 0) >= 2) fail(429, 'concurrency_limit', 'Connection already has two active requests');
    active.set(key, (active.get(key) || 0) + 1);
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.raw.on('aborted', abort);
    req.raw.socket?.on('close', abort);
    try { if (req.raw.aborted) controller.abort(); return await action(controller.signal); }
    finally {
      req.raw.off('aborted', abort);
      req.raw.socket?.off('close', abort);
      const count = (active.get(key) || 1) - 1;
      if (count) active.set(key, count); else active.delete(key);
    }
  }

  // ------------- 工具执行层 -------------
  function specResult() {
    return {
      category: 'interpretation',
      spec_version: packageInfo.version,
      digest: REPORT_FORMAT_SPEC_DIGEST,
      spec_markdown: REPORT_FORMAT_SPEC_MARKDOWN,
      machine_rules: REPORT_FORMAT_MACHINE_RULES,
    };
  }
  const SCAN_NOTE = '只返回计数与命中行号，不含命中原文与内部规则名（原文留在后台审核页）';
  function scanSummary(scan) {
    const summary = scan.summary || {};
    return {
      total: summary.total || 0,
      block: summary.byAction?.block || 0,
      warn: summary.byAction?.warn || 0,
      mask: summary.byAction?.mask || 0,
      truncated: Boolean(scan.truncated),
      hit_lines: (scan.hits || []).map((hit) => hit.line).slice(0, 50),
    };
  }
  function optionalString(value, name, max) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'invalid_arguments', `Invalid ${name}`);
    return value;
  }
  function publishTool(args, identity) {
    const content = typeof args.content === 'string' ? args.content : '';
    if (!content.trim()) fail(400, 'invalid_arguments', 'content is required');
    if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) fail(413, 'payload_too_large', 'content exceeds 1 MiB of UTF-8');
    if (content.includes('\u0000')) fail(400, 'invalid_arguments', 'content is not text');
    const filename = optionalString(args.filename, 'filename', 200);
    const slug = optionalString(args.slug, 'slug', 200);
    const title = optionalString(args.title, 'title', 200);
    const note = optionalString(args.note, 'note', 200);
    if (args.notify !== undefined && typeof args.notify !== 'boolean') fail(400, 'invalid_arguments', 'Invalid notify');
    if (args.draft !== undefined && typeof args.draft !== 'boolean') fail(400, 'invalid_arguments', 'Invalid draft');
    if (args.tags !== undefined) {
      if (!Array.isArray(args.tags) || args.tags.length > 10 || args.tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 24))
        fail(400, 'invalid_arguments', 'Invalid tags');
    }
    // 目标校验先于一切写操作（仅可追加到报告解读且非私密的报告；错误回显零目标元数据）
    let target = null;
    if (slug) {
      target = store.getReportBySlug(slugify(slug));
      if (target && (target.category !== 'interpretation' || target.visibility === 'private'))
        fail(409, 'target_not_allowed', 'The target report cannot be updated through this tool');
    }
    const switchOn = store.reportMcpAutoPublish();
    const explicitDraft = args.draft === true;
    // 预扫描决定待审原因（createDraft 内部用同一扫描函数，结果一致）
    const preScan = store.scanText(content);
    const blocked = (preScan.summary.byAction?.block || 0) > 0 || preScan.truncated;
    const pending = explicitDraft || !switchOn || blocked;
    const reason = pending ? (explicitDraft || !switchOn ? 'manual-only' : 'needs-review') : undefined;
    let draft;
    try {
      draft = store.createDraft({
        sourceName: filename || 'report.md', raw: content, origin: 'mcp', actor: identity.clientId,
        overrides: {
          category: 'interpretation',
          title, tags: args.tags, note, notify: args.notify === false ? false : undefined,
          // 未指定 slug 时强制新报告：禁用 sourceKey 归并（两份不同报告共用默认文件名时不会变成版本关系）
          target: target ? String(target.id) : 'new',
          ...(slug ? { slug } : {}),
        },
        mcp: { clientId: identity.clientId, reason },
      });
    } catch (error) {
      if (error instanceof UserError) fail(400, 'invalid_request', error.message);
      throw error;
    }
    const formatCheck = analyzeFencePairs(content);
    if (draft.duplicate) {
      return {
        status: 'duplicate_pending', duplicate: true,
        draft_id: draft.id, mcp_reason: draft.mcp_reason || null,
        title: draft.meta?.title || null, review_url: reviewUrlFor(draft.id),
      };
    }
    if (pending) {
      const receipt = {
        status: 'pending_review', published: false,
        draft_id: draft.id, mcp_reason: reason,
        title: draft.meta?.title || null, review_url: reviewUrlFor(draft.id),
        scan_summary: scanSummary(draft.scan), format_check: formatCheck,
        scan_note: SCAN_NOTE,
      };
      Promise.resolve().then(() => onPendingReview?.({ receipt })).catch(() => {});
      return receipt;
    }
    let result;
    try {
      result = store.commitDraft(draft.id, { publish: true, note: note || null, notify: args.notify !== false }, identity.clientId);
    } catch (error) {
      if (error instanceof UserError) fail(400, 'invalid_request', error.message);
      throw error;
    }
    if (result.report.status === 'published') Promise.resolve().then(() => onPublished?.(result.report.id)).catch(() => {});
    return {
      status: result.unchanged ? 'unchanged' : result.created ? 'created' : 'updated',
      report_id: result.report.id, slug: result.report.slug, title: result.report.title,
      published: result.report.status === 'published',
      version: { seq: result.version.seq, label: result.version.label || result.report.cur_label || null },
      url: publicUrlFor(result.report.slug),
      scan_summary: scanSummary(draft.scan), format_check: formatCheck,
      scan_note: SCAN_NOTE,
    };
  }
  function statusTool(args, identity) {
    if (args.report !== undefined && args.draft_id !== undefined) fail(400, 'invalid_arguments', 'Provide report or draft_id, not both');
    // 后台审核链接只回给具备发布权限的客户端；纯只读凭证拿不到也无权使用
    const canPublish = (identity.scopes || []).includes('reports:publish');
    if (args.report !== undefined) {
      if (typeof args.report !== 'string' && !Number.isSafeInteger(args.report)) fail(400, 'invalid_arguments', 'Invalid report');
      const row = /^\d+$/.test(String(args.report)) ? store.getReport(Number(args.report)) : store.getReportBySlug(slugify(String(args.report)));
      // 信息边界：仅公开且已上架的报告；私密与未上架统一 not_found（不泄露存在性，杜绝枚举）
      if (!row || row.status !== 'published' || row.visibility !== 'public') fail(404, 'not_found', 'Report not found');
      // 待审草稿仅在属于本客户端时可见
      const ownDraft = store.listDrafts().find((d) => (d.target_report_id === row.id || d.meta?.slug === row.slug)
        && d.created_by === identity.clientId && d.meta?.mcpClientId === identity.clientId);
      return {
        report_id: row.id, slug: row.slug, title: row.title,
        status: row.status, visibility: row.visibility,
        current_version: { seq: row.cur_seq, label: row.cur_label || null, updated_at: row.cur_created_at || row.updated_at },
        url: publicUrlFor(row.slug),
        ...(ownDraft ? { pending_draft: { draft_id: ownDraft.id, mcp_reason: ownDraft.meta?.mcpReason || null, created_at: ownDraft.created_at, ...(canPublish ? { review_url: reviewUrlFor(ownDraft.id) } : {}) } } : {}),
      };
    }
    if (args.draft_id !== undefined) {
      if (typeof args.draft_id !== 'string' || !args.draft_id.trim() || args.draft_id.length > 64) fail(400, 'invalid_arguments', 'Invalid draft_id');
      // 终态优先（草稿行已删除）；仅本客户端的草稿/终态可见
      const outcome = store.reportMcpDraftOutcome(args.draft_id);
      if (outcome) {
        if (outcome.client !== identity.clientId) fail(404, 'not_found', 'Draft not found');
        return { draft: { draft_id: outcome.draft_id, state: outcome.state, report_id: outcome.report_id, slug: outcome.slug, at: outcome.at, ...(outcome.slug ? { url: publicUrlFor(outcome.slug) } : {}) } };
      }
      const draft = store.getDraft(args.draft_id);
      if (!draft || draft.created_by !== identity.clientId || !draft.meta?.mcpClientId) fail(404, 'not_found', 'Draft not found');
      return {
        draft: {
          draft_id: draft.id, state: 'pending_review', mcp_reason: draft.meta.mcpReason || null,
          report_id: draft.target_report_id || null, slug: draft.meta.slug || null,
          created_at: draft.created_at, ...(canPublish ? { review_url: reviewUrlFor(draft.id) } : {}),
        },
      };
    }
    fail(400, 'invalid_arguments', 'Provide report or draft_id');
  }
  function callTool(name, args, identity) {
    if (name === 'get_interpretation_format_spec') return specResult();
    if (name === 'publish_interpretation_report') return publishTool(args || {}, identity);
    if (name === 'get_report_status') return statusTool(args || {}, identity);
    fail(400, 'invalid_params', 'Unknown tool', -32602);
  }

  async function sdkRequest(req, reply, version, signal) {
    let fatal, toolWork;
    const factory = () => {
      const server = new Server(serverInfo, {
        capabilities: { tools: {} }, supportedProtocolVersions: BRIEFING_PROTOCOL_VERSIONS,
        instructions: 'Call get_interpretation_format_spec before writing the report, run its checklist, then publish_interpretation_report and track progress with get_report_status. Only interpretation-category reports are accepted; a slug only updates that interpretation report and never a private one.',
      });
      server.setRequestHandler('tools/list', () => ({ tools: TOOLS }));
      server.setRequestHandler('tools/call', request => {
        toolWork = (async () => {
          const params = request.params;
          let value, isError = false;
          try {
            const name = params.name;
            if (typeof name !== 'string' || !own(REPORT_MCP_TOOL_SCOPES, name) || !REGISTERED_TOOLS.has(name) || (params.arguments !== undefined && params.arguments !== null && !object(params.arguments)))
              fail(400, 'invalid_params', 'Invalid tool call parameters or unknown tool', -32602);
            checkScope(req, REPORT_MCP_TOOL_SCOPES[name]);
            value = callTool(name, params.arguments ?? {}, req.reportIdentity);
          } catch (error) {
            const failure = publicFailure(error);
            if ([401, 403, 429].includes(failure.status) || failure.status >= 500) { fatal = error; throw error; }
            isError = true;
            value = { ok: false, error: { code: failure.code, message: failure.message } };
          }
          return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError };
        })();
        return toolWork;
      });
      server.onerror = () => log?.error?.({ code: 'report_mcp_sdk_error' }, 'MCP request could not be processed');
      return server;
    };
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    const request = new Request(`https://${req.headers.host}${MCP_PATH}`, { method: 'POST', headers, signal });
    let close;
    try {
      let response;
      if (version === LEGACY) {
        const server = factory();
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: BODY_LIMIT });
        close = async () => { await transport.close(); await server.close(); };
        await server.connect(transport);
        response = await transport.handleRequest(request, { parsedBody: req.body });
      } else {
        const handler = quietMcpHandler(factory, { legacy: 'reject', responseMode: 'json', maxRequestBodySize: BODY_LIMIT });
        close = () => handler.close();
        response = await handler.fetch(request, { parsedBody: req.body });
      }
      const payload = await response.text();
      if (fatal) throw fatal;
      if (response.status !== 202 && !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) fail(500, 'server_error', 'Unexpected MCP response mode', -32603);
      if (response.status < 500 && payload) {
        let parsed;
        try { parsed = JSON.parse(payload); } catch { parsed = undefined; }
        const rpc = object(parsed) && object(parsed.error) ? parsed.error : undefined;
        if (response.status >= 400 || rpc) logRejection(req, { status: response.status, code: 'sdk_rejected', message: typeof rpc?.message === 'string' ? rpc.message.slice(0, 200) : '', rpcCode: Number.isInteger(rpc?.code) ? rpc.code : undefined });
      }
      reply.code(response.status);
      for (const name of ['content-type', 'allow', 'retry-after']) if (response.headers.has(name)) reply.header(name, response.headers.get(name));
      return reply.send(payload || undefined);
    } finally {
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
    machine.post(MCP_PATH, { config: MACHINE_CONFIG, bodyLimit: BODY_LIMIT }, async (req, reply) => work(req, async signal => {
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415, 'unsupported_media_type', 'Use application/json');
      const accept = String(req.headers.accept || '').split(',').map((value) => value.trim().split(';')[0]);
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) fail(406, 'not_acceptable', 'Accept application/json and text/event-stream');
      const version = checkProtocol(req);
      const body = req.body, params = body.params || {};
      if (!own(body, 'id')) {
        if (version !== LEGACY || !body.method.startsWith('notifications/')) fail(400, 'invalid_request', 'Notification is not supported', -32600);
        if (body.method !== 'notifications/initialized') return reply.code(202).send();
        if (Object.keys(params).some((key) => key !== '_meta')) fail(400, 'invalid_params', 'Invalid initialized notification', -32602);
      } else if (body.method === 'initialize' && version === LEGACY) {
        if (!object(params.capabilities) || !object(params.clientInfo) || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') fail(400, 'invalid_params', 'Invalid initialize parameters', -32602);
      } else if (body.method === 'ping' && version === LEGACY) {
        if (Object.keys(params).some((key) => key !== '_meta')) fail(400, 'invalid_params', 'Invalid ping parameters', -32602);
      } else if (body.method === 'tools/list') {
        if (params.cursor !== undefined) fail(400, 'invalid_params', 'Pagination cursor is not supported', -32602);
      } else if (body.method === 'tools/call') {
        // 无参数工具：部分客户端省略 arguments 或传 null，并可能附加自带说明字段——忽略多余字段
        if (params.name === 'get_interpretation_format_spec' && (params.arguments === null || object(params.arguments))) delete params.arguments;
        const noArguments = params.name === 'get_interpretation_format_spec' && params.arguments === undefined;
        if (typeof params.name !== 'string' || !own(REPORT_MCP_TOOL_SCOPES, params.name) || (!noArguments && !object(params.arguments)) || Object.keys(params).some((key) => !['name', 'arguments', '_meta'].includes(key)))
          fail(400, 'invalid_params', 'Invalid tool call parameters or unknown tool', -32602);
        checkScope(req, REPORT_MCP_TOOL_SCOPES[params.name]);
      } else if (!(body.method === 'server/discover' && version === '2026-07-28')) {
        fail(404, 'method_not_found', 'Method not found', -32601);
      }
      return sdkRequest(req, reply, version, signal);
    }));
    machine.route({ method: ['GET', 'DELETE', 'HEAD'], url: MCP_PATH, config: MACHINE_CONFIG, handler: (req, reply) => work(req, async () => reply.header('Allow', 'POST').code(405).type('application/json; charset=utf-8').send(rpcError(undefined, -32600, 'Use POST'))) });
  });
}

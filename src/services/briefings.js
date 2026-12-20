// 简报的日期槽、候选与脱敏版本独立于报告业务。
import { randomBytes, createHash } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';
import { compileRules, scan, applyDecisions, summarize } from '../lib/scanner.js';
import { renderMarkdown, MARKDOWN_ALLOWED_ATTRIBUTES } from '../lib/markdown.js';
import { UserError } from './store.js';
import { trustedSiteOrigin } from '../lib/site-url.js';
import { readBriefingOAuthAccess } from './briefing-oauth-access.js';
import { isItemFormat, ITEM_FORMAT_NONE, itemCheckSummary } from '../lib/briefing-items.js';
import { internalCitationField } from '../lib/briefing-citations.js';
import { briefingPublicPaths } from './cloudflare-cache.js';
const SCOPES = ['briefings:submit', 'briefings:read-own'];
const INPUT_KEYS = [
  'feed_id',
  'brief_date',
  'title',
  'generated_at',
  'markdown',
  'summary',
  'tags',
  'sources',
  'model',
  'run_id',
];
const DAY = 86400000;
const SAFE_TAGS = [
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'blockquote',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'a',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'sub',
  'sup',
  'small',
  'kbd',
  'abbr',
  'code',
  'pre',
  'span',
  'div',
  'figure',
  'figcaption',
  'br',
  'hr',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  'details',
  'summary',
  'section',
  'input',
];
// 共用首轮属性白名单，剔除图片；class 已经由首轮 allowedClasses 校验，二次过滤予以保留。
const SAFE_ATTRIBUTES = {
  ...Object.fromEntries(Object.entries(MARKDOWN_ALLOWED_ATTRIBUTES).filter(([tag]) => tag !== 'img')),
  '*': ['class'],
};
const hash = (s) => createHash('sha256').update(s).digest('hex');
const opaque = (prefix) => prefix + randomBytes(18).toString('base64url');
const json = (value) => JSON.stringify(value);
const parse = (value, fallback = null) => (value == null ? fallback : JSON.parse(value));
const count = (s) => [...s].length;
const own = (obj, key) => Object.hasOwn(obj, key);
export class BriefingError extends UserError {
  constructor(message, status = 400, code = 'invalid_input', extra = {}) {
    super(message, status);
    this.code = code;
    Object.assign(this, extra);
  }
}
const fail = (message, status = 400, code = 'invalid_input', extra) => {
  throw new BriefingError(message, status, code, extra);
};

function checkCitations(input, processed) {
  const field = internalCitationField(input) || (processed && internalCitationField(processed.clean, processed.rendered?.html));
  if (field) fail(`${field} 含未转换的内部引用标记，请核实来源并改为真实 HTTP/HTTPS 链接后再提交`, 400, 'unresolved_citation');
}
function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} 必须是对象`);
}
function whitelist(value, keys, name) {
  object(value, name);
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${name} 包含未允许的字段`);
}
function text(value, name, max, { required = false, trim = true } = {}) {
  if (typeof value !== 'string') fail(`${name} 必须是字符串`);
  if (count(value) > max || /[\u0000]/u.test(value)) fail(`${name} 长度或内容无效`);
  const out = trim ? value.trim() : value;
  if (required && !out) fail(`${name} 不能为空`);
  return out;
}
export function validBriefDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
function iso(value, name) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    fail(`${name} 必须是带时区的 ISO 8601 时间`);
  if (!validBriefDate(value.slice(0, 10))) fail(`${name} 日期无效`);
  const [hh, mm, ss] = value.slice(11, 19).split(':').map(Number);
  const offset = value.match(/([+-])(\d{2}):(\d{2})$/);
  if (
    hh > 23 ||
    mm > 59 ||
    ss > 59 ||
    (offset && (Number(offset[2]) > 23 || Number(offset[3]) > 59)) ||
    !Number.isFinite(Date.parse(value))
  )
    fail(`${name} 时间无效`);
  return value;
}
function sourceUrl(value) {
  const str = text(value, 'sources.url', 2048, {
    required: true,
    trim: false,
  });
  if (/[\u0000-\u0020\u007f-\u009f]/u.test(str)) fail('来源 URL 包含空白或控制字符');
  let url;
  try {
    url = new URL(str);
  } catch {
    fail('来源 URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    fail('来源 URL 必须为无用户信息的 HTTP/HTTPS 地址');
  return str;
}
export function normalizeBriefingInput(input) {
  whitelist(input, INPUT_KEYS, '简报');
  const feed_id = text(input.feed_id, 'feed_id', 128, {
    required: true,
  });
  if (!validBriefDate(input.brief_date)) fail('brief_date 必须是有效 YYYY-MM-DD');
  const title = text(input.title, 'title', 200, {
    required: true,
  });
  const generated_at = iso(input.generated_at, 'generated_at');
  if (
    typeof input.markdown !== 'string' ||
    Buffer.byteLength(input.markdown, 'utf8') > 1024 * 1024 ||
    input.markdown.includes('\u0000') ||
    !input.markdown.trim()
  )
    fail('markdown 必须是非空文本且不超过 1 MiB');
  const markdown = input.markdown.replace(/\r\n/g, '\n');
  let displayText;
  try {
    displayText = sanitizeHtml(
      renderMarkdown(markdown, {
        title,
        removeImages: true,
      }).html,
      {
        allowedTags: SAFE_TAGS,
        allowedAttributes: {},
        exclusiveFilter: (frame) => frame.tag === 'img',
      },
    );
    displayText = sanitizeHtml(displayText, {
      allowedTags: [],
      allowedAttributes: {},
    }).trim();
  } catch {
    fail('正文不能安全渲染');
  }
  if (!displayText) fail('安全渲染后正文无可展示文字');
  const summary = own(input, 'summary') ? text(input.summary, 'summary', 400) : '';
  const tags = own(input, 'tags') ? input.tags : [];
  if (!Array.isArray(tags) || tags.length > 10) fail('tags 必须是最多 10 项的数组');
  const checkedTags = tags.map((tag) => {
    const s = text(tag, 'tag', 24, {
      required: true,
    });
    if (/[,，、\r\n]/u.test(s)) fail('标签不能含分隔符或换行');
    return s;
  });
  const sources = own(input, 'sources') ? input.sources : [];
  if (!Array.isArray(sources) || sources.length > 100) fail('sources 必须是最多 100 项的数组');
  const checkedSources = sources.map((source) => {
    whitelist(source, ['title', 'url'], 'source');
    return {
      title: text(source.title, 'sources.title', 200, {
        required: true,
      }),
      url: sourceUrl(source.url),
    };
  });
  return {
    feed_id,
    brief_date: input.brief_date,
    title,
    generated_at,
    markdown,
    summary,
    tags: checkedTags,
    sources: checkedSources,
    ...(own(input, 'model')
      ? {
          model: text(input.model, 'model', 128),
        }
      : {}),
    ...(own(input, 'run_id')
      ? {
          run_id: text(input.run_id, 'run_id', 128),
        }
      : {}),
  };
}
export function briefingFingerprint(input) {
  return hash(
    json([
      'briefing-input-v1',
      input.title,
      input.markdown,
      input.summary,
      input.tags,
      input.sources.map((s) => [s.title, s.url]),
    ]),
  );
}
// 编辑表单可改的全部字段；用于判断保存的内容与预填内容是否相同（两侧都已规范化后存储）
function editableKey(input) {
  const list = (v) => (Array.isArray(v) ? v : []);
  return json([
    input.title || '',
    input.generated_at || '',
    String(input.markdown || '').replace(/\r\n/g, '\n'),
    input.summary || '',
    list(input.tags),
    list(input.sources).map((s) => [s?.title || '', s?.url || '']),
    input.model || '',
    input.run_id || '',
  ]);
}
const businessDay = (date) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
function canonicalOrigin(value) {
  const origin = trustedSiteOrigin(value);
  return origin && new URL(origin).protocol === 'https:' ? origin : null;
}
/** 同步 SQLite 服务；每次机器写入均在事务内重新验证权限。 */
export function createBriefingStore(
  db,
  { store, publicUrl = '', draftTtlDays = 14, clock = () => new Date(), beforeCommit, onBriefingMutated = null } = {},
) {
  const instant = () => {
    const d = new Date(clock());
    if (!Number.isFinite(d.getTime())) throw new Error('Invalid service clock');
    return d;
  };
  const now = () => instant().toISOString();
  const origin = canonicalOrigin(publicUrl);
  const ttl = Number(draftTtlDays);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('Invalid draft TTL');
  const audit = (actor, action, target, detail) =>
    store?.audit
      ? store.audit(actor, action, target, detail)
      : db.run('INSERT INTO audit(at,actor,action,target,detail) VALUES(:at,:actor,:action,:target,:detail)', {
          at: now(),
          actor: actor || 'admin',
          action,
          target,
          detail: detail ? json(detail) : null,
        });
  const notifyBriefingChange = (briefingId, slug, beforePaths, afterPaths, reason) => {
    if (typeof onBriefingMutated !== 'function') return;
    if (!(beforePaths?.length || afterPaths?.length)) return;
    try { onBriefingMutated({ briefingId, slug, beforePaths, afterPaths, reason }); } catch { /* 缓存刷新为落库后的非阻断副作用 */ }
  };
  const listChannels = () => db.all('SELECT * FROM briefing_channels ORDER BY builtin DESC,created_at,channel_key');
  const channels = () => Object.fromEntries(listChannels().map((row) => [row.channel_key, row.name]));
  const channelFormat = (key) =>
    db.get('SELECT item_format FROM briefing_channels WHERE channel_key=:key', { key: String(key) })?.item_format || ITEM_FORMAT_NONE;
  // 来源选用的条目格式规范；只影响展示时的条目识别与推送回执中的自检，不改动已存内容
  function channelName(value) {
    const name = text(value, '来源名称', 80, { required: true }).normalize('NFKC').replace(/\s+/gu, ' ').trim();
    if (!name || count(name) > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) fail('来源名称长度或内容无效');
    return { name, name_key: name.toLowerCase() };
  }
  function ensureChannel(value, actor) {
    const input = channelName(value),
      existing = db.get('SELECT * FROM briefing_channels WHERE name_key=:name_key', { name_key: input.name_key });
    if (existing) return existing.channel_key;
    const key = opaque('bc_'),
      t = now();
    db.run(
      'INSERT INTO briefing_channels(channel_key,name,name_key,created_at,updated_at) VALUES(:key,:name,:name_key,:t,:t)',
      { key, ...input, t },
    );
    audit(actor, 'briefing.source_create', key, { name: input.name });
    return key;
  }
  // 修改来源设置（名称、条目格式，可只改其一）：先完整校验全部字段，再在同一事务内保存并记录审计，任一项无效时都不生效
  function updateChannel(key, changes = {}, actor = 'admin') {
    const hasName = changes.name !== undefined,
      hasFormat = changes.item_format !== undefined;
    if (hasFormat && !isItemFormat(changes.item_format)) fail('条目格式无效');
    const input = hasName ? channelName(changes.name) : null;
    return db.tx(() => {
      const row = db.get('SELECT * FROM briefing_channels WHERE channel_key=:key', { key: String(key) });
      if (!row) fail('来源不存在', 404, 'not_found');
      const rename = input && input.name !== row.name;
      if (rename && row.builtin) fail('预置来源名称不可修改');
      if (
        rename &&
        db.get('SELECT channel_key FROM briefing_channels WHERE name_key=:name_key AND channel_key<>:key', {
          name_key: input.name_key,
          key: row.channel_key,
        })
      )
        fail('来源名称已存在', 409, 'source_name_exists');
      const format = hasFormat && changes.item_format !== row.item_format ? changes.item_format : null;
      if (!rename && !format) return row.channel_key;
      const t = now();
      if (rename)
        db.run('UPDATE briefing_channels SET name=:name,name_key=:name_key,updated_at=:t WHERE channel_key=:key', { ...input, t, key: row.channel_key });
      if (format)
        db.run('UPDATE briefing_channels SET item_format=:format,updated_at=:t WHERE channel_key=:key', { format, t, key: row.channel_key });
      if (rename) audit(actor, 'briefing.source_rename', row.channel_key, { name: input.name });
      if (format) audit(actor, 'briefing.source_item_format', row.channel_key, { from: row.item_format, to: format });
      return row.channel_key;
    });
  }
  const renameChannel = (key, value, actor = 'admin') => updateChannel(key, { name: value }, actor);
  const setChannelItemFormat = (key, format, actor = 'admin') => updateChannel(key, { item_format: format }, actor);

  function feedTransports(value) {
    if (
      !Array.isArray(value) ||
      !value.length ||
      value.length > 2 ||
      new Set(value).size !== value.length ||
      value.some((v) => !['mcp', 'http'].includes(v))
    )
      fail('请至少选择一种有效推送方式');
    return ['mcp', 'http'].filter((v) => value.includes(v));
  }
  const scanRevision = () => {
    const n = Number(db.getMeta('scan_config_revision'));
    if (!Number.isSafeInteger(n) || n < 1) fail('扫描配置不可读', 503, 'scan_config_error');
    return n;
  };
  function getAutoPublishState() {
    const p = db.getMeta('briefing_auto_publish_paused'),
      r = Number(db.getMeta('briefing_auto_publish_revision'));
    return {
      paused: p !== 'false',
      revision: Number.isSafeInteger(r) && r > 0 ? r : null,
      valid: ['true', 'false'].includes(p) && Number.isSafeInteger(r) && r > 0,
    };
  }
  function setAutoPublishPaused(paused, actor) {
    if (typeof paused !== 'boolean') fail('暂停设置须为布尔值');
    return db.tx(() => {
      db.setMeta('briefing_auto_publish_paused', paused);
      db.setMeta('briefing_auto_publish_revision', Number(db.getMeta('briefing_auto_publish_revision') || 0) + 1);
      audit(actor, 'briefing.auto_pause', null, {
        paused,
      });
      return getAutoPublishState();
    });
  }
  function getFeed(id) {
    const row = db.get('SELECT * FROM briefing_feeds WHERE id=:id', {
      id: String(id),
    });
    return row
      ? {
          ...row,
          feed_id: row.id,
          display_name: row.name,
          channel_name: channels()[row.channel_key],
          item_format: channelFormat(row.channel_key),
          transports: parse(row.transports, []),
        }
      : null;
  }
  function feedInput(input, existing) {
    whitelist(input, ['channel_key', 'name', 'enabled', 'publish_policy', 'transports'], '系列');
    const channel = own(input, 'channel_key') ? input.channel_key : existing?.channel_key;
    if (typeof channel !== 'string' || !own(channels(), channel)) fail('来源无效');
    if (existing && channel !== existing.channel_key) fail('已有系列不能更换来源');
    const name = text(own(input, 'name') ? input.name : existing?.name, 'name', 100, {
      required: true,
    });
    // 同一来源下系列名称不重复（统一全半角、空白与大小写）；只在新建或改名时检查，不影响已有重名系列的其他设置
    const nameKey = (v) => String(v).normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
    if (!existing || nameKey(name) !== nameKey(existing.name)) {
      const dup = db
        .all('SELECT id,name FROM briefing_feeds WHERE channel_key=:channel', { channel })
        .some((f) => f.id !== existing?.id && nameKey(f.name) === nameKey(name));
      if (dup) fail('同一来源下已有同名系列，请换一个名称或选择其他来源', 409, 'duplicate_feed_name');
    }
    const enabled = own(input, 'enabled') ? input.enabled : existing ? !!existing.enabled : true;
    if (typeof enabled !== 'boolean' && enabled !== 0 && enabled !== 1) fail('enabled 必须是布尔值');
    const policy = own(input, 'publish_policy') ? input.publish_policy : (existing?.publish_policy ?? 'manual_review');
    if (!['manual_review', 'auto_first'].includes(policy)) fail('发布策略无效');
    return {
      channel_key: channel,
      name,
      enabled: enabled ? 1 : 0,
      publish_policy: policy,
      transports: json(
        feedTransports(own(input, 'transports') ? input.transports : (existing?.transports ?? ['mcp', 'http'])),
      ),
    };
  }
  function createFeed(input, actor) {
    return db.tx(() => {
      const sourceInput = { ...input };
      if (own(sourceInput, 'channel_name')) {
        if (own(sourceInput, 'channel_key')) fail('请选择已有来源或输入新来源');
        sourceInput.channel_key = ensureChannel(sourceInput.channel_name, actor);
        delete sourceInput.channel_name;
      }
      const row = feedInput(sourceInput),
        id = opaque('bf_'),
        t = now();
      db.run(
        'INSERT INTO briefing_feeds(id,channel_key,name,enabled,publish_policy,transports,created_at,updated_at) VALUES(:id,:channel_key,:name,:enabled,:publish_policy,:transports,:t,:t)',
        {
          ...row,
          id,
          t,
        },
      );
      audit(actor, 'briefing.feed_create', id, {
        channel: row.channel_key,
        policy: row.publish_policy,
        transports: parse(row.transports, []),
      });
      return getFeed(id);
    });
  }
  function updateFeed(id, input, actor) {
    return db.tx(() => {
      const existing = getFeed(id);
      if (!existing) fail('系列不存在', 404, 'not_found');
      const row = feedInput(input, existing);
      db.run(
        'UPDATE briefing_feeds SET name=:name,enabled=:enabled,publish_policy=:publish_policy,transports=:transports,policy_revision=policy_revision+1,updated_at=:t WHERE id=:id',
        {
          name: row.name,
          enabled: row.enabled,
          publish_policy: row.publish_policy,
          transports: row.transports,
          t: now(),
          id: existing.id,
        },
      );
      audit(actor, 'briefing.feed_update', id, {
        enabled: row.enabled,
        policy: row.publish_policy,
        transports: parse(row.transports, []),
      });
      return getFeed(id);
    });
  }
  function listFeeds() {
    return db
      .all(
        `SELECT f.*,(SELECT COUNT(*) FROM briefings b WHERE b.feed_id=f.id AND b.pending_state='pending') AS pending_count,(SELECT COUNT(*) FROM briefings b JOIN briefing_versions v ON v.id=b.current_version_id WHERE b.feed_id=f.id AND v.adoption_method='auto') AS auto_count,(SELECT COUNT(*) FROM briefings b WHERE b.feed_id=f.id AND b.status='published') AS published_count FROM briefing_feeds f ORDER BY f.created_at,f.id`,
      )
      .map((f) => ({
        ...f,
        channel_name: channels()[f.channel_key],
        transports: parse(f.transports, []),
      }));
  }
  function listPublicFeeds() {
    return db.all(`SELECT f.id,f.name,f.channel_key,c.name AS channel_name FROM briefing_feeds f JOIN briefing_channels c ON c.channel_key=f.channel_key
      WHERE EXISTS(SELECT 1 FROM briefings b WHERE b.feed_id=f.id AND b.status='published' AND b.current_version_id IS NOT NULL)
      ORDER BY f.created_at,f.id`);
  }
  function tokenView(row) {
    if (!row) return null;
    const { token_hash, ...rest } = row;
    return {
      ...rest,
      channel_name: channels()[row.channel_key],
      feed_ids: parse(row.feed_ids, []),
      scopes: parse(row.scopes, []),
      transports: parse(row.transports, []),
    };
  }
  const listTokens = () => db.all('SELECT * FROM briefing_tokens ORDER BY created_at DESC,id').map(tokenView);
  function createToken(input, actor) {
    whitelist(input, ['name', 'channel_key', 'feed_ids', 'scopes', 'transports', 'expires_at'], '连接');
    const name = text(input.name, 'name', 100, {
        required: true,
      }),
      channel = text(input.channel_key, 'channel_key', 32, {
        required: true,
      });
    if (!own(channels(), channel)) fail('来源无效');
    const feeds = input.feed_ids,
      scopes = input.scopes,
      transports = input.transports;
    if (
      !Array.isArray(feeds) ||
      !feeds.length ||
      feeds.length > 100 ||
      new Set(feeds).size !== feeds.length ||
      feeds.some((id) => typeof id !== 'string' || getFeed(id)?.channel_key !== channel)
    )
      fail('授权系列无效');
    if (
      !Array.isArray(scopes) ||
      !scopes.length ||
      scopes.some((s) => !SCOPES.includes(s)) ||
      new Set(scopes).size !== scopes.length
    )
      fail('scope 无效');
    if (
      !Array.isArray(transports) ||
      !transports.length ||
      transports.some((s) => !['mcp', 'http'].includes(s)) ||
      new Set(transports).size !== transports.length
    )
      fail('传输用途无效');
    if (
      scopes.includes('briefings:submit') &&
      transports.some((transport) => !feeds.some((id) => getFeed(id).transports.includes(transport)))
    )
      fail('凭据的推送方式必须用于至少一个所选系列');
    const expires_at = own(input, 'expires_at') ? iso(input.expires_at, 'expires_at') : null;
    if (expires_at && Date.parse(expires_at) <= instant().getTime()) fail('令牌期限须在未来');
    const token = opaque('bsf_'),
      id = opaque('bt_');
    return db.tx(() => {
      db.run(
        'INSERT INTO briefing_tokens(id,name,token_hash,prefix,channel_key,feed_ids,scopes,transports,expires_at,created_at) VALUES(:id,:name,:h,:prefix,:channel,:feeds,:scopes,:transports,:expires,:t)',
        {
          id,
          name,
          h: hash(token),
          prefix: token.slice(0, 8),
          channel,
          feeds: json(feeds),
          scopes: json(scopes),
          transports: json(transports),
          expires: expires_at,
          t: now(),
        },
      );
      audit(actor, 'briefing.token_create', id, {
        channel,
        feeds,
      });
      return {
        ...tokenView(
          db.get('SELECT * FROM briefing_tokens WHERE id=:id', {
            id,
          }),
        ),
        token,
      };
    });
  }
  function revokeToken(id, actor) {
    return db.tx(() => {
      const row = db.get('SELECT id FROM briefing_tokens WHERE id=:id', {
        id: String(id),
      });
      if (!row) fail('连接不存在', 404, 'not_found');
      db.run('UPDATE briefing_tokens SET revoked_at=:t WHERE id=:id', {
        id: row.id,
        t: now(),
      });
      audit(actor, 'briefing.token_revoke', row.id);
    });
  }
  function identityForHash(tokenHash, transport, scope, feedId, writing = false) {
    if (!['mcp', 'http'].includes(transport)) fail('传输用途无效', 403, 'invalid_transport');
    const row = db.get('SELECT * FROM briefing_tokens WHERE token_hash=:h', {
      h: tokenHash,
    });
    let identity;
    if (row) {
      if (
        row.disabled_at ||
        row.revoked_at ||
        (row.expires_at &&
          (!Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= instant().getTime()))
      )
        fail('凭据无效或已失效', 401, 'invalid_token');
      const scopes = parse(row.scopes, []),
        feeds = parse(row.feed_ids, []);
      if (!parse(row.transports, []).includes(transport)) fail('凭据不允许此传输用途', 403, 'invalid_transport');
      identity = {
        kind: 'fixed',
        type: 'fixed',
        id: row.id,
        tokenId: row.id,
        tokenHash,
        channelKey: row.channel_key,
        feedIds: feeds,
        scopes,
        transport,
        connectionId: 'fixed:' + row.id,
      };
    } else {
      const access = readBriefingOAuthAccess(db, tokenHash, instant().getTime());
      if (!access) fail('凭据无效或已失效', 401, 'invalid_token');
      const auth = access.grant;
      if (transport !== 'mcp' || !origin || auth.resource !== origin + '/mcp/briefings')
        fail('OAuth 资源或传输用途无效', 403, 'invalid_target');
      identity = {
        kind: 'oauth',
        type: 'oauth',
        id: auth.grant_id,
        grantId: auth.grant_id,
        tokenHash,
        channelKey: auth.channel_key,
        feedIds: parse(auth.feed_ids, []),
        scopes: access.scopes,
        transport,
        resource: auth.resource,
        connectionId: 'oauth:' + auth.grant_id,
      };
    }
    if (scope && !identity.scopes.includes(scope))
      fail('权限不足', 403, 'insufficient_scope', {
        scope,
      });
    if (feedId) {
      const feed = getFeed(feedId);
      if (!feed || feed.channel_key !== identity.channelKey || !identity.feedIds.includes(feed.id))
        fail('系列未授权', 403, 'forbidden_feed');
      if (writing && !feed.enabled) fail('系列已停用', 403, 'feed_disabled');
      if (writing && !feed.transports.includes(transport)) fail('此系列不允许该推送方式', 403, 'invalid_transport');
    }
    return identity;
  }
  // 列出凭据可访问的系列，供机器客户端取得 feed_id；只含授权内、同来源的系列，不含计数或发布策略。
  // 与日期槽查询一样按令牌哈希重读凭据，认证后被吊销、到期或收紧的在途请求不会再得到清单。
  function listAuthorizedFeeds(identity, { transport = 'mcp' } = {}) {
    const current = authorize(identity, transport, undefined, undefined, false);
    if (!['briefings:submit', 'briefings:read-own'].some((scope) => current.scopes.includes(scope)))
      fail('权限不足', 403, 'insufficient_scope', { scope: 'briefings:read-own' });
    const canSubmit = current.scopes.includes('briefings:submit');
    const feeds = current.feedIds
      .map(getFeed)
      .filter((feed) => feed && feed.channel_key === current.channelKey)
      .map((feed) => ({
        feed_id: feed.id,
        name: feed.name,
        source: feed.channel_name || feed.channel_key,
        transports: feed.transports,
        accepts_submissions: canSubmit && Boolean(feed.enabled) && feed.transports.includes(current.transport),
      }));
    return { feeds, current_brief_date: businessDay(instant()) };
  }
  function authenticate(token, transport = 'mcp') {
    if (typeof token !== 'string' || !token || token.length > 1024) fail('缺少有效凭据', 401, 'invalid_token');
    const identity = identityForHash(hash(token), transport);
    if (identity.kind === 'fixed')
      db.run('UPDATE briefing_tokens SET last_used_at=:t WHERE id=:id', {
        t: now(),
        id: identity.tokenId,
      });
    return identity;
  }
  function authorize(identity, transport, scope, feedId, writing) {
    if (!identity || typeof identity.tokenHash !== 'string') fail('缺少有效凭据', 401, 'invalid_token');
    return identityForHash(identity.tokenHash, transport, scope, feedId, writing);
  }
  const raw = (id) =>
    db.get('SELECT * FROM briefings WHERE id=:id', {
      id: String(id),
    }) || null;
  const slot = (feed, date) =>
    db.get('SELECT * FROM briefings WHERE feed_id=:feed AND brief_date=:date', {
      feed,
      date,
    }) || null;
  function getVersion(id, versionId) {
    const row =
      versionId === undefined
        ? db.get('SELECT * FROM briefing_versions WHERE id=:id', {
            id: String(id),
          })
        : db.get('SELECT * FROM briefing_versions WHERE id=:vid AND briefing_id=:id', {
            vid: String(versionId),
            id: String(id),
          });
    return row
      ? {
          ...row,
          markdown: row.content,
          toc: parse(row.toc, []),
          tags: parse(row.tags, []),
          sources: parse(row.sources, []),
          scan_summary: parse(row.scan_summary, {}),
        }
      : null;
  }
  function view(row) {
    if (!row) return null;
    const version = row.current_version_id ? getVersion(row.current_version_id) : null;
    const pending =
      row.pending_raw != null
        ? {
            ...parse(row.pending_meta, {}),
            markdown: row.pending_raw,
            expires_at: row.expires_at,
            revision: row.pending_revision,
            received_at: row.received_at,
          }
        : null;
    const { pending_raw, pending_meta, pending_scan, fingerprints, receive_counts, ...rest } = row;
    const reviewed = version?.reviewed_at && version.reviewed_metadata_revision === row.metadata_revision;
    return {
      ...rest,
      feed: getFeed(row.feed_id),
      current_version: version,
      pending,
      scan: parse(pending_scan, null),
      scan_config_revision: scanRevision(),
      ...(version
        ? {
            title: version.title,
            summary: version.summary,
            tags: version.tags,
            sources: version.sources,
            generated_at: version.generated_at,
            html: version.html,
            words: version.words,
            reviewed_at: reviewed ? version.reviewed_at : null,
            reviewed_by: reviewed ? version.reviewed_by : null,
            adoption_method: version.adoption_method,
          }
        : {
            title: pending?.title || '',
            summary: pending?.summary || '',
            tags: [],
            sources: [],
          }),
    };
  }
  // 公开投影：去掉候选、扫描与运行编号；人工审核信息只在后台展示，前台仅标明上架方式
  function publicView(result) {
    result.pending = null;
    result.scan = null;
    delete result.pending_fingerprint;
    for (const target of [result, result.current_version].filter(Boolean)) {
      for (const key of ['run_id', 'scan_summary', 'reviewed_at', 'reviewed_by', 'reviewed_metadata_revision']) delete target[key];
    }
    return result;
  }
  function get(id) {
    expireById(id);
    return view(raw(id));
  }
  function getBySlug(slug, { publicOnly = false } = {}) {
    const row = db.get('SELECT * FROM briefings WHERE slug=:slug', {
      slug: String(slug),
    });
    if (!row || (publicOnly && row.status !== 'published')) return null;
    const result = view(row);
    return publicOnly ? publicView(result) : result;
  }
  const listVersions = (id) =>
    db
      .all('SELECT id FROM briefing_versions WHERE briefing_id=:id ORDER BY seq DESC', {
        id: String(id),
      })
      .map((r) => getVersion(r.id));
  function cas(row, expected, { pending = false, scan = false } = {}) {
    object(expected, '版本校验');
    const value = (snake, camel) => (own(expected, snake) ? expected[snake] : expected[camel]);
    if (
      value('current_version_id', 'currentVersionId') !== row.current_version_id ||
      Number(value('metadata_revision', 'metadataRevision')) !== row.metadata_revision ||
      (pending && Number(value('pending_revision', 'pendingRevision')) !== row.pending_revision)
    )
      fail('稿件已变更，请重新加载', 409, 'revision_conflict');
    const rev = value('scan_config_revision', 'scanConfigRevision');
    if (scan && (rev === undefined || Number(rev) !== scanRevision()))
      fail('扫描配置已变更，请重新扫描', 409, 'scan_config_changed');
  }
  function expireRow(row, time = instant()) {
    if (row?.pending_state !== 'pending' || !row.expires_at || Date.parse(row.expires_at) > time.getTime())
      return false;
    const fps = parse(row.fingerprints, {});
    if (row.pending_fingerprint && fps[row.pending_fingerprint]) fps[row.pending_fingerprint].state = 'expired';
    db.run(
      `UPDATE briefings SET pending_raw=NULL,pending_meta=NULL,pending_scan=NULL,pending_state='expired',fingerprints=:fps,updated_at=:t WHERE id=:id`,
      {
        id: row.id,
        fps: json(fps),
        t: time.toISOString(),
      },
    );
    return true;
  }
  function expireById(id) {
    db.tx(() => expireRow(raw(id)));
  }
  function purgeExpiredCandidates() {
    return db.tx(() => {
      let n = 0;
      for (const row of db.all("SELECT * FROM briefings WHERE pending_state='pending' AND expires_at<=:t", {
        t: now(),
      }))
        if (expireRow(row)) n++;
      return n;
    });
  }
  function snapshot() {
    return db.tx(() => {
      const rows = db.all('SELECT * FROM rules ORDER BY id'),
        rules = compileRules(rows);
      return {
        revision: scanRevision(),
        rules,
        whitelist: db.all('SELECT value FROM whitelist').map((w) => w.value),
        error: rules.length !== rows.filter((row) => row.enabled).length,
      };
    });
  }
  function fieldValues(input) {
    return [
      ['markdown', input.markdown],
      ['title', input.title],
      ['summary', input.summary],
      ...input.tags.map((v, i) => ['tags.' + i, v]),
      ...input.sources.flatMap((s, i) => [
        ['sources.' + i + '.title', s.title],
        ['sources.' + i + '.url', s.url],
      ]),
      ...(own(input, 'model') ? [['model', input.model]] : []),
      ...(own(input, 'run_id') ? [['run_id', input.run_id]] : []),
    ];
  }
  function setField(target, path, value) {
    const p = path.split('.');
    let obj = target;
    for (const key of p.slice(0, -1)) obj = obj[key];
    obj[p.at(-1)] = value;
  }
  function processInput(input, snap, decisions = {}, manual = false) {
    object(decisions, '处置决定');
    const fields = {},
      hits = [];
    let error = !!snap.error,
      truncated = false,
      masked = 0;
    const clean = structuredClone(input);
    for (const [field, value] of fieldValues(input)) {
      try {
        const result = scan(value, snap.rules, snap.whitelist);
        // 重叠的自动脱敏规则不能掩盖原始的人工处置命中。
        const blocks = scan(
          value,
          snap.rules.filter((rule) => rule.action === 'block'),
          snap.whitelist,
        );
        result.truncated ||= blocks.truncated;
        for (const h of blocks.hits) if (!result.hits.some((old) => old.fp === h.fp)) result.hits.push(h);
        result.hits.sort((a, b) => a.start - b.start || b.end - a.end);
        result.summary = summarize(result.hits);
        const local = {};
        for (const hit of result.hits) {
          const key = field + '|' + hit.fp;
          const chosen = decisions[key] ?? decisions[field]?.[hit.fp] ?? decisions[field]?.[key];
          if (chosen !== undefined && !['mask', 'keep'].includes(chosen)) fail('处置决定无效');
          if (chosen) local[hit.fp] = chosen;
          hits.push({
            ...hit,
            field,
            original_fp: hit.fp,
            fp: key,
            decision: chosen,
          });
        }
        fields[field] = result;
        truncated ||= result.truncated;
        const applied = applyDecisions(value, result.hits, local);
        masked += applied.masked;
        setField(clean, field, applied.content);
      } catch (e) {
        if (e instanceof BriefingError) throw e;
        fields[field] = {
          hits: [],
          summary: {
            total: 0,
          },
          truncated: false,
          error: true,
        };
        error = true;
      }
    }
    let rendered = null,
      validationError = null;
    try {
      // 二次过滤显式限制标签与属性，保留渲染器产生的安全排版。
      const r = renderMarkdown(clean.markdown, {
        title: clean.title,
        removeImages: true,
      });
      const html = sanitizeHtml(r.html, {
        allowedTags: SAFE_TAGS,
        allowedAttributes: SAFE_ATTRIBUTES,
        disallowedTagsMode: 'discard',
        transformTags: {
          a: (tag, attrs) => ({
            tagName: tag,
            attribs: {
              ...attrs,
              ...(/^https?:\/\//i.test(attrs.href || '')
                ? {
                    rel: 'noopener noreferrer nofollow ugc',
                  }
                : {}),
            },
          }),
        },
      });
      const plain = sanitizeHtml(html, {
        allowedTags: [],
        allowedAttributes: {},
      }).trim();
      if (!plain) fail('安全渲染后正文无可展示文字');
      if (!clean.summary) {
        const derived = [...plain.replace(/\s+/g, ' ')].slice(0, 180).join('');
        const derivedScan = scan(derived, snap.rules, snap.whitelist);
        truncated ||= derivedScan.truncated;
        // 自动摘要单独脱敏，正文的人工保留决定不会扩展到摘要。
        clean.summary = applyDecisions(derived, derivedScan.hits, {}).content;
        fields.derived_summary = {
          ...derivedScan,
          summary: summarize(derivedScan.hits),
        };
      }
      normalizeBriefingInput(clean);
      rendered = {
        ...r,
        html,
      };
    } catch (e) {
      validationError = e instanceof BriefingError ? e.code : 'render_error';
    }
    let residual = false;
    for (const [field, value] of fieldValues(clean)) {
      try {
        const res = scan(value, snap.rules, snap.whitelist);
        truncated ||= res.truncated;
        for (const h of res.hits.filter((h) => h.action !== 'warn')) {
          // 人工保留只批准该字段中相同规则、相同文本的具体命中。
          const approved =
            manual &&
            hits.some(
              (orig) =>
                orig.field === field && orig.ruleKey === h.ruleKey && orig.text === h.text && orig.decision === 'keep',
            );
          if (!approved) residual = true;
        }
      } catch {
        error = true;
      }
    }
    const pendingBlocks = hits.filter((h) => h.action === 'block' && !h.decision).length;
    const summary = {
      ...summarize(hits),
      truncated,
      scan_error: error,
      residual,
      validation_error: validationError,
      masked,
    };
    return {
      clean,
      rendered,
      fields,
      hits,
      summary,
      truncated,
      scan_error: error,
      scan_config_revision: snap.revision,
      pendingBlocks,
      safe: !error && !truncated && !residual && !validationError && (!manual || !pendingBlocks),
    };
  }
  function safeSummary(processed) {
    return {
      ...processed.summary,
      scan_config_revision: processed.scan_config_revision,
    };
  }
  function receipt(row, entry, duplicate = false) {
    const res = {
      briefing_id: row.id,
      feed_id: row.feed_id,
      brief_date: row.brief_date,
      submission_status: entry?.state === 'pending' ? 'pending_review' : entry?.state || row.status,
      briefing_status: row.status,
      pending_revision: entry?.state === 'pending' ? entry.revision : null,
      duplicate,
    };
    if (entry?.reason) res.review_reason = entry.reason;
    if (entry?.version_id) {
      const v = getVersion(entry.version_id);
      if (v) res.version_seq = v.seq;
    }
    if (row.status === 'deleted' || row.status === 'retired') res.reason = row.reason || row.status;
    if (entry?.state === 'expired' || entry?.state === 'rejected' || entry?.state === 'superseded')
      res.reason = entry.state;
    if (row.publication_method) res.publication_method = row.publication_method;
    if (origin && row.status === 'published' && entry?.version_id === row.current_version_id)
      res.public_url = origin + '/briefings/' + row.slug;
    if (entry?.scan) res.scan = entry.scan;
    if (entry?.item_check) res.item_check = entry.item_check;
    return res;
  }
  function newSlot(input, t) {
    const id = opaque('b_');
    db.run(
      'INSERT INTO briefings(id,slug,feed_id,brief_date,created_at,updated_at) VALUES(:id,:slug,:feed,:date,:t,:t)',
      {
        id,
        slug: opaque('brief-'),
        feed: input.feed_id,
        date: input.brief_date,
        t,
      },
    );
    return raw(id);
  }
  function createVersion(row, input, processed, method, actor, t, receivedAt) {
    if (!processed.safe || !processed.rendered) fail('内容尚未通过完整检查', 409, 'scan_incomplete');
    // 旧候选与历史版本也须经同一检查，预览仍保留原文供管理员修正。
    checkCitations(input, processed);
    const id = opaque('bv_'),
      seq = row.last_version_seq + 1,
      metaRev = row.metadata_revision + 1;
    db.run(
      `INSERT INTO briefing_versions(id,briefing_id,seq,content,html,toc,title,summary,tags,sources,generated_at,model,run_id,content_sha256,scan_summary,scan_config_revision,adoption_method,reviewed_at,reviewed_by,reviewed_metadata_revision,words,received_at,created_at,created_by) VALUES(:id,:bid,:seq,:content,:html,:toc,:title,:summary,:tags,:sources,:generated,:model,:run,:sha,:scan,:rev,:method,:reviewed,:reviewer,:mrev,:words,:received,:t,:actor)`,
      {
        id,
        bid: row.id,
        seq,
        content: processed.clean.markdown,
        html: processed.rendered.html,
        toc: json(processed.rendered.toc),
        title: processed.clean.title,
        summary: processed.clean.summary,
        tags: json(processed.clean.tags),
        sources: json(processed.clean.sources),
        generated: processed.clean.generated_at,
        model: processed.clean.model ?? null,
        run: processed.clean.run_id ?? null,
        sha: hash(json(processed.clean)),
        scan: json(safeSummary(processed)),
        rev: processed.scan_config_revision,
        method,
        reviewed: method === 'manual' ? t : null,
        reviewer: method === 'manual' ? actor || 'admin' : null,
        mrev: method === 'manual' ? metaRev : null,
        words: processed.rendered.words,
        received: receivedAt,
        t,
        actor: actor || null,
      },
    );
    db.run(
      'UPDATE briefings SET current_version_id=:vid,last_version_seq=:seq,metadata_revision=:mrev,updated_at=:t WHERE id=:id',
      {
        vid: id,
        seq,
        mrev: metaRev,
        t,
        id: row.id,
      },
    );
    return {
      id,
      seq,
    };
  }
  function checkWindow(date, day) {
    if (Math.abs(Date.parse(date + 'T00:00:00Z') - Date.parse(day + 'T00:00:00Z')) > DAY)
      fail('brief_date 超出接收业务日前后一天窗口', 400, 'date_window');
  }
  function checkAbort(signal) {
    if (signal?.aborted) fail('提交已取消', 503, 'request_cancelled');
  }
  function intake(input, identity, { transport = 'mcp', signal } = {}, adminActor = null) {
    const normalized = normalizeBriefingInput(input);
    const machine = adminActor === null;
    if (machine) authorize(identity, transport, 'briefings:submit', normalized.feed_id, true);
    else if (!getFeed(normalized.feed_id)) fail('系列不存在', 404, 'not_found');
    const receivedAt = instant(),
      day = businessDay(receivedAt),
      fp = briefingFingerprint(normalized);
    // 先返回已知输入和墓碑的处置，再检查新提交的日期窗口。
    const early = db.tx(() => {
      const row = slot(normalized.feed_id, normalized.brief_date);
      if (row) expireRow(row);
      const latest = row ? raw(row.id) : null;
      const entry = latest ? parse(latest.fingerprints, {})[fp] : null;
      if (machine) authorize(identity, transport, 'briefings:submit', normalized.feed_id, true);
      if (latest && ['deleted', 'retired'].includes(latest.status)) {
        if (!machine) fail('日期槽须先明确释放', 409, 'intake_closed');
        return receipt(latest, null, true);
      }
      if (entry && (machine || ['pending', 'adopted'].includes(entry.state))) return receipt(latest, entry, true);
      if (machine) {
        if (latest?.intake_closed) fail('此日期槽已关闭接收', 409, 'intake_closed');
        checkWindow(normalized.brief_date, day);
      }
      return null;
    });
    if (early) return early;
    checkAbort(signal);
    // 已知输入仍能恢复原回执；仅对新输入执行新增校验，不改写或清理存量数据。
    checkCitations(normalized);
    const feed = getFeed(normalized.feed_id),
      state = getAutoPublishState(),
      snap = snapshot();
    const processed = processInput(normalized, snap);
    checkCitations(normalized, processed);
    // 按来源选用的格式检查条目，结果随该输入的回执返回（重复提交取回同一结果）
    const itemCheck = processed.rendered
      ? itemCheckSummary(processed.rendered, feed?.item_format)
      : { format: feed?.item_format || ITEM_FORMAT_NONE, recognized: 0, reason: '正文未能渲染', issues: [] };
    if (beforeCommit)
      beforeCommit({
        operation: 'submit',
        input: normalized,
        identity,
        processed,
      });
    checkAbort(signal);
    const write = (forcePending) => {
      let mutation = null;
      const result = db.tx(() => {
        const t = instant();
        checkAbort(signal);
        const activeIdentity = machine
          ? authorize(identity, transport, 'briefings:submit', normalized.feed_id, true)
          : null;
        let row = slot(normalized.feed_id, normalized.brief_date);
        if (row) expireRow(row, t);
        row = row ? raw(row.id) : null;
        if (row && ['deleted', 'retired'].includes(row.status)) {
          if (!machine) fail('日期槽须先明确释放', 409, 'intake_closed');
          return receipt(row, null, true);
        }
        let fps = row ? parse(row.fingerprints, {}) : {},
          entry = fps[fp];
        if (entry && (machine || ['pending', 'adopted'].includes(entry.state))) return receipt(row, entry, true);
        if (machine) {
          if (row?.intake_closed) fail('此日期槽已关闭接收', 409, 'intake_closed');
          checkWindow(normalized.brief_date, day);
        }
        const counts = row ? parse(row.receive_counts, {}) : {};
        if (machine && Number(counts[day] || 0) >= 3)
          fail('此日期槽接收业务日额度已用完', 429, 'daily_quota', {
            retryAfter: Math.max(
              1,
              Math.ceil((Date.parse(day + 'T00:00:00Z') + DAY - 8 * 3600000 - t.getTime()) / 1000),
            ),
          });
        const fresh = !row;
        if (!row) row = newSlot(normalized, t.toISOString());
        if (machine) counts[day] = Number(counts[day] || 0) + 1;
        // 保留近期计数及本请求捕获的业务日，避免跨午夜交错提交丢失计数。
        const cutoff = Date.parse(businessDay(t) + 'T00:00:00Z') - 2 * DAY;
        for (const key of Object.keys(counts))
          if (key !== day && Date.parse(key + 'T00:00:00Z') < cutoff) delete counts[key];
        const currentFeed = getFeed(normalized.feed_id),
          currentState = getAutoPublishState();
        const stable =
          snap.revision === scanRevision() &&
          feed.policy_revision === currentFeed.policy_revision &&
          state.revision === currentState.revision &&
          state.valid &&
          currentState.valid;
        const auto =
          machine &&
          fresh &&
          !forcePending &&
          currentFeed.publish_policy === 'auto_first' &&
          !currentState.paused &&
          stable &&
          processed.safe &&
          processed.summary.byAction.block === 0;
        let reason = forcePending
          ? 'storage_retry'
          : !machine
            ? 'admin_import'
            : !fresh
              ? 'existing_slot_revision'
              : !stable
                ? 'configuration_changed'
                : currentState.paused
                  ? 'global_paused'
                  : currentFeed.publish_policy !== 'auto_first'
                    ? 'manual_policy'
                    : processed.scan_error
                      ? 'scan_error'
                      : processed.truncated
                        ? 'scan_incomplete'
                        : processed.summary.byAction.block
                          ? 'sensitive_decision'
                          : !processed.safe
                            ? 'redaction_validation_failed'
                            : null;
        const beforePaths = auto ? briefingPublicPaths(db, row.id) : [];
        if (auto) {
          const version = createVersion(
            row,
            normalized,
            processed,
            'auto',
            'machine',
            t.toISOString(),
            receivedAt.toISOString(),
          );
          entry = {
            state: 'adopted',
            fingerprint_version: 1,
            version_id: version.id,
            scan: safeSummary(processed),
            // 同一输入首次捕获的自检结果保留不变（如后台补录覆盖了已拒绝的机器输入），重复提交返回原结果
            item_check: fps[fp]?.item_check ?? itemCheck,
            received_at: receivedAt.toISOString(),
          };
          fps[fp] = entry;
          db.run(
            `UPDATE briefings SET status='published',publication_method='auto',published_at=:t,fingerprints=:fps,receive_counts=:counts,received_at=:received,pending_state=NULL,reason=NULL WHERE id=:id`,
            {
              t: t.toISOString(),
              fps: json(fps),
              counts: json(counts),
              received: receivedAt.toISOString(),
              id: row.id,
            },
          );
          audit('machine', 'briefing.auto_adopt', row.id, {
            version: version.id,
            feed: row.feed_id,
            scan_revision: snap.revision,
          });
          const afterPaths = briefingPublicPaths(db, row.id);
          mutation = {
            briefingId: row.id,
            slug: row.slug,
            beforePaths,
            afterPaths,
            reason: 'briefing.auto_publish',
          };
        } else {
          if (row.pending_state === 'pending' && row.pending_fingerprint && fps[row.pending_fingerprint])
            fps[row.pending_fingerprint].state = 'superseded';
          const revision = row.pending_revision + 1;
          entry = {
            state: 'pending',
            fingerprint_version: 1,
            revision,
            reason,
            scan: safeSummary(processed),
            // 同一输入首次捕获的自检结果保留不变（如后台补录覆盖了已拒绝的机器输入），重复提交返回原结果
            item_check: fps[fp]?.item_check ?? itemCheck,
            received_at: receivedAt.toISOString(),
          };
          fps[fp] = entry;
          const { markdown, ...meta } = normalized;
          db.run(
            `UPDATE briefings SET pending_raw=:raw,pending_meta=:meta,pending_fingerprint=:fp,pending_state='pending',pending_scan=:scan,pending_revision=:revision,expires_at=:expires,fingerprints=:fps,receive_counts=:counts,received_at=:received,updated_at=:t,intake_closed=0 WHERE id=:id`,
            {
              raw: markdown,
              meta: json(meta),
              fp,
              scan: json(safeSummary(processed)),
              revision,
              expires: new Date(t.getTime() + ttl * DAY).toISOString(),
              fps: json(fps),
              counts: json(counts),
              received: receivedAt.toISOString(),
              t: t.toISOString(),
              id: row.id,
            },
          );
          audit(adminActor || 'machine', 'briefing.receive', row.id, {
            revision,
            reason,
            feed: row.feed_id,
          });
        }
        if (activeIdentity?.kind === 'fixed')
          db.run('UPDATE briefing_tokens SET last_used_at=:t,received_count=received_count+1 WHERE id=:id', {
            t: t.toISOString(),
            id: activeIdentity.tokenId,
          });
        return receipt(raw(row.id), entry, false);
      });
      if (mutation)
        notifyBriefingChange(
          mutation.briefingId,
          mutation.slug,
          mutation.beforePaths,
          mutation.afterPaths,
          mutation.reason,
        );
      return result;
    };
    try {
      return write(false);
    } catch (e) {
      if (e instanceof BriefingError) throw e;
      // 只有存储错误可退回待审；最终事务仍重验全部权限与额度。
      try {
        return write(true);
      } catch (err) {
        if (err instanceof BriefingError) throw err;
        fail('简报无法安全保存，请稍后重试', 503, 'storage_error');
      }
    }
  }
  const submit = (input, identity, opts) => intake(input, identity, opts);
  const submitAdmin = (input, actor = 'admin') => intake(input, null, {}, actor);
  function getOwnStatus(feed, date, identity, { transport = 'mcp' } = {}) {
    if (!validBriefDate(date)) fail('日期无效');
    authorize(identity, transport, 'briefings:read-own', feed, false);
    const row = slot(feed, date);
    if (!row) fail('日期槽不存在', 404, 'not_found');
    expireById(row.id);
    const latest = raw(row.id);
    return {
      briefing_id: latest.id,
      feed_id: latest.feed_id,
      brief_date: latest.brief_date,
      briefing_status: latest.status,
      pending_revision: latest.pending_state === 'pending' ? latest.pending_revision : null,
      pending_status: latest.pending_state,
      version_seq: latest.current_version_id ? getVersion(latest.current_version_id)?.seq : null,
      publication_method: latest.publication_method,
      ...(latest.reason
        ? {
            reason: latest.reason,
          }
        : {}),
    };
  }
  function previewCandidate(id, expected) {
    expireById(id);
    const row = raw(id);
    if (!row) fail('简报不存在', 404, 'not_found');
    if (row.pending_state !== 'pending' || row.pending_raw == null)
      fail('没有有效待审候选', 409, 'candidate_unavailable');
    if (expected)
      cas(row, expected, {
        pending: true,
      });
    const input = {
      ...parse(row.pending_meta, {}),
      markdown: row.pending_raw,
    };
    const processed = processInput(input, snapshot());
    return {
      briefing: view(row),
      preview: {
        ...processed.clean,
        html: processed.rendered?.html || '',
        toc: processed.rendered?.toc || [],
      },
      fields: processed.fields,
      scan: {
        hits: processed.hits,
        summary: processed.summary,
        truncated: processed.truncated,
        scan_error: processed.scan_error,
        scan_config_revision: processed.scan_config_revision,
      },
      pending_revision: row.pending_revision,
      current_version_id: row.current_version_id,
      metadata_revision: row.metadata_revision,
      scan_config_revision: processed.scan_config_revision,
    };
  }
  function activeRow(id) {
    const row = raw(id);
    if (!row) fail('简报不存在', 404, 'not_found');
    if (['deleted', 'retired'].includes(row.status)) fail('日期槽须先明确释放', 409, 'intake_closed');
    return row;
  }
  function adoptCandidate(id, input = {}, actor = 'admin') {
    expireById(id);
    const row = activeRow(id);
    cas(row, input, {
      pending: true,
      scan: true,
    });
    if (row.pending_state !== 'pending' || row.pending_raw == null)
      fail('没有有效待审候选', 409, 'candidate_unavailable');
    const normalized = {
      ...parse(row.pending_meta, {}),
      markdown: row.pending_raw,
    };
    const snap = snapshot(),
      processed = processInput(normalized, snap, input.decisions || {}, true);
    if (!processed.safe)
      fail(
        processed.pendingBlocks ? '还有敏感信息须明确人工处置' : '内容未通过完整扫描或脱敏校验',
        409,
        'scan_incomplete',
      );
    if (beforeCommit)
      beforeCommit({
        operation: 'adopt',
        input: normalized,
        processed,
      });
    let mutation = null;
    const result = db.tx(() => {
      const current = activeRow(id);
      if (expireRow(current))
        return {
          expired: true,
        };
      cas(current, input, {
        pending: true,
        scan: true,
      });
      if (current.pending_state !== 'pending' || current.pending_raw == null)
        fail('候选已处理', 409, 'candidate_unavailable');
      if (snap.revision !== scanRevision()) fail('扫描配置已变更', 409, 'scan_config_changed');
      const publish = input.publish === true && current.status !== 'unpublished';
      const shouldTrigger = current.status === 'published' || publish;
      const beforePaths = shouldTrigger ? briefingPublicPaths(db, current.id) : [];
      const t = now(),
        version = createVersion(current, normalized, processed, 'manual', actor, t, current.received_at);
      const fps = parse(current.fingerprints, {});
      if (fps[current.pending_fingerprint])
        Object.assign(fps[current.pending_fingerprint], {
          state: 'adopted',
          version_id: version.id,
          reason: undefined,
        });
      db.run(
        `UPDATE briefings SET pending_raw=NULL,pending_meta=NULL,pending_scan=NULL,pending_state='adopted',expires_at=NULL,fingerprints=:fps,updated_at=:t WHERE id=:id`,
        {
          id: current.id,
          fps: json(fps),
          t,
        },
      );
      if (publish)
        db.run("UPDATE briefings SET status='published',publication_method='manual',published_at=:t WHERE id=:id", {
          id: current.id,
          t,
        });
      audit(actor, 'briefing.manual_adopt', current.id, {
        version: version.id,
        publish,
      });
      if (shouldTrigger) {
        const afterPaths = briefingPublicPaths(db, current.id);
        mutation = {
          briefingId: current.id,
          slug: current.slug,
          beforePaths,
          afterPaths,
          reason: 'briefing.adopt',
        };
      }
      return {
        briefing: view(raw(id)),
        version: getVersion(version.id),
      };
    });
    if (result.expired) fail('候选已到期并清理，请重新补录', 409, 'candidate_expired');
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  function rejectCandidate(id, expected, actor = 'admin') {
    const result = db.tx(() => {
      const row = activeRow(id);
      cas(row, expected, {
        pending: true,
      });
      if (expireRow(row))
        return {
          expired: true,
        };
      if (row.pending_state !== 'pending') fail('候选已处理', 409, 'candidate_unavailable');
      const fps = parse(row.fingerprints, {});
      if (fps[row.pending_fingerprint]) fps[row.pending_fingerprint].state = 'rejected';
      db.run(
        "UPDATE briefings SET pending_raw=NULL,pending_meta=NULL,pending_scan=NULL,pending_state='rejected',expires_at=NULL,fingerprints=:fps,intake_closed=:closed,updated_at=:t WHERE id=:id",
        {
          id: row.id,
          fps: json(fps),
          closed: row.current_version_id ? 0 : 1,
          t: now(),
        },
      );
      audit(actor, 'briefing.reject', row.id, {
        revision: row.pending_revision,
      });
      return view(raw(id));
    });
    if (result.expired) fail('候选已到期并清理，请重新补录', 409, 'candidate_expired');
    return result;
  }
  // 编辑表单的预填来源：有待审候选时为候选原文，否则为当前版本（脱敏后正文）
  function editBaseline(row) {
    if (row.pending_state === 'pending' && row.pending_raw != null)
      return { kind: 'pending', input: { ...parse(row.pending_meta, {}), markdown: row.pending_raw } };
    const version = row.current_version_id ? getVersion(row.current_version_id) : null;
    return version ? { kind: 'version', input: version } : null;
  }
  function edit(id, input, expected, actor = 'admin') {
    const normalized = normalizeBriefingInput(input),
      row = activeRow(id);
    cas(row, expected, {
      pending: true,
    });
    if (normalized.feed_id !== row.feed_id || normalized.brief_date !== row.brief_date)
      fail('编辑不能更改系列或归属日');
    // 与编辑表单的预填内容（有待审候选时为候选，否则为当前版本）完全相同时不建立修订，
    // 避免原样保存把已处理完的简报重新变成“修订待审”
    const baseline = editBaseline(row);
    if (baseline && editableKey(normalized) === editableKey(baseline.input))
      return { ...view(row), unchanged: baseline.kind };
    checkCitations(normalized);
    // 编辑仅生成新候选，公开版本的元数据与审核记录保持不变；采用须单独确认。
    const snap = snapshot(),
      processed = processInput(normalized, snap);
    checkCitations(normalized, processed);
    if (beforeCommit)
      beforeCommit({
        operation: 'edit',
        input: normalized,
        processed,
      });
    return db.tx(() => {
      const current = activeRow(id);
      cas(current, expected, {
        pending: true,
      });
      const fp = briefingFingerprint(normalized),
        fps = parse(current.fingerprints, {});
      if (current.pending_fingerprint && fps[current.pending_fingerprint]?.state === 'pending')
        fps[current.pending_fingerprint].state = 'superseded';
      const rev = current.pending_revision + 1,
        t = instant();
      fps[fp] = {
        state: 'pending',
        fingerprint_version: 1,
        revision: rev,
        reason: 'admin_edit',
        scan: safeSummary(processed),
        // 编辑可能复用机器输入的指纹（指纹不含模型、运行标识与生成时间）：保留该输入已捕获的自检结果
        ...(fps[fp]?.item_check ? { item_check: fps[fp].item_check } : {}),
        received_at: t.toISOString(),
      };
      const { markdown, ...meta } = normalized;
      db.run(
        "UPDATE briefings SET pending_raw=:raw,pending_meta=:meta,pending_fingerprint=:fp,pending_state='pending',pending_scan=:scan,pending_revision=:rev,expires_at=:exp,fingerprints=:fps,intake_closed=0,updated_at=:t,received_at=:t WHERE id=:id",
        {
          raw: markdown,
          meta: json(meta),
          fp,
          scan: json(safeSummary(processed)),
          rev,
          exp: new Date(t.getTime() + ttl * DAY).toISOString(),
          fps: json(fps),
          t: t.toISOString(),
          id: current.id,
        },
      );
      audit(actor, 'briefing.edit', current.id, {
        revision: rev,
      });
      return view(raw(id));
    });
  }
  function applyStateChange(id, expected, actor, status) {
    const row = activeRow(id);
    cas(row, expected);
    if (!row.current_version_id) fail('尚无可发布的脱敏版本', 409, 'version_unavailable');
    const shouldTrigger = status === 'published' || row.status === 'published';
    const beforePaths = shouldTrigger ? briefingPublicPaths(db, row.id) : [];
    const revision = row.metadata_revision + 1,
      t = now();
    db.run(
      'UPDATE briefings SET status=:status,metadata_revision=:revision,updated_at=:t,publication_method=:method,published_at=:published WHERE id=:id',
      {
        id: row.id,
        status,
        revision,
        t,
        method: status === 'published' ? 'manual' : row.publication_method,
        published: status === 'published' ? t : row.published_at,
      },
    );
    // 仅切换上架状态：保留已有审核记录，不为未审核版本新增记录。
    db.run(
      'UPDATE briefing_versions SET reviewed_metadata_revision=:revision WHERE id=:id AND reviewed_at IS NOT NULL AND reviewed_metadata_revision=:previous',
      {
        id: row.current_version_id,
        revision,
        previous: row.metadata_revision,
      },
    );
    audit(actor, 'briefing.' + (status === 'published' ? 'publish' : 'unpublish'), row.id, {
      version: row.current_version_id,
    });
    const afterPaths = shouldTrigger ? briefingPublicPaths(db, row.id) : [];
    return {
      result: view(raw(id)),
      mutation: shouldTrigger
        ? {
            briefingId: row.id,
            slug: row.slug,
            beforePaths,
            afterPaths,
            reason: status === 'published' ? 'briefing.publish' : 'briefing.unpublish',
          }
        : null,
    };
  }
  function stateChange(id, expected, actor, status) {
    let mutation = null;
    const result = db.tx(() => {
      const out = applyStateChange(id, expected, actor, status);
      mutation = out.mutation;
      return out.result;
    });
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  function publish(id, expected, actor = 'admin') {
    const row = activeRow(id);
    cas(row, expected, {
      scan: true,
    });
    const version = getVersion(row.current_version_id);
    if (!version) fail('尚无可发布的脱敏版本', 409, 'version_unavailable');
    const snap = snapshot(),
      processed = processInput(versionInput(row, version), snap, expected.decisions || {}, true);
    if (!processed.safe || json(processed.clean) !== json(versionInput(row, version)))
      fail('当前版本须先完成扫描与人工处置并采用', 409, 'scan_incomplete');
    if (beforeCommit)
      beforeCommit({
        operation: 'publish',
        processed,
      });
    let mutation = null;
    const result = db.tx(() => {
      cas(activeRow(id), expected, {
        scan: true,
      });
      if (snap.revision !== scanRevision()) fail('扫描配置已变更', 409, 'scan_config_changed');
      const out = applyStateChange(id, expected, actor, 'published');
      mutation = out.mutation;
      return out.result;
    });
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  const unpublish = (id, expected, actor) => stateChange(id, expected, actor, 'unpublished');
  function deleteBriefing(id, expected, actor = 'admin') {
    let mutation = null;
    const result = db.tx(() => {
      const row = raw(id);
      if (!row) fail('简报不存在', 404, 'not_found');
      cas(row, expected, {
        pending: true,
      });
      const publishedBefore = row.status === 'published';
      const beforePaths = publishedBefore ? briefingPublicPaths(db, row.id) : [];
      const fps = parse(row.fingerprints, {});
      for (const value of Object.values(fps)) {
        value.state = 'deleted';
        delete value.version_id;
        delete value.scan;
        delete value.reason;
      }
      db.run(
        "UPDATE briefings SET status='deleted',intake_closed=1,current_version_id=NULL,pending_raw=NULL,pending_meta=NULL,pending_scan=NULL,pending_fingerprint=NULL,pending_state=NULL,pending_revision=pending_revision+1,metadata_revision=metadata_revision+1,expires_at=NULL,fingerprints=:fps,publication_method=NULL,published_at=NULL,reason='deleted',updated_at=:t WHERE id=:id",
        {
          id: row.id,
          fps: json(fps),
          t: now(),
        },
      );
      db.run('DELETE FROM briefing_versions WHERE briefing_id=:id', {
        id: row.id,
      });
      audit(actor, 'briefing.delete', row.id);
      if (publishedBefore)
        mutation = {
          briefingId: row.id,
          slug: row.slug,
          beforePaths,
          afterPaths: [],
          reason: 'briefing.delete',
        };
      return view(raw(id));
    });
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  function releaseSlot(id, expected, actor = 'admin') {
    return db.tx(() => {
      const row = raw(id);
      if (!row) fail('简报不存在', 404, 'not_found');
      cas(row, expected, {
        pending: true,
      });
      if (
        !['deleted', 'retired'].includes(row.status) &&
        !(row.status === 'draft' && row.intake_closed && row.pending_state === 'rejected')
      )
        fail('只能释放删除、退役或已拒绝初稿的日期槽', 409, 'slot_active');
      db.run(
        "UPDATE briefings SET status='draft',intake_closed=0,pending_revision=pending_revision+1,metadata_revision=metadata_revision+1,pending_state=NULL,pending_fingerprint=NULL,fingerprints='{}',reason=NULL,updated_at=:t WHERE id=:id",
        {
          id: row.id,
          t: now(),
        },
      );
      audit(actor, 'briefing.release', row.id, {
        late_submissions_may_be_received: true,
      });
      return view(raw(id));
    });
  }
  function correctDate(id, date, expected, actor = 'admin') {
    if (!validBriefDate(date)) fail('归属日无效');
    let mutation = null;
    const result = db.tx(() => {
      const row = activeRow(id);
      cas(row, expected, {
        pending: true,
      });
      if (date === row.brief_date) fail('归属日未变更');
      if (slot(row.feed_id, date)) fail('目标归属日已有日期槽，不能覆盖', 409, 'date_slot_exists');
      const published = row.status === 'published';
      const beforePaths = published ? briefingPublicPaths(db, row.id) : [];
      const t = now(),
        meta = parse(row.pending_meta, null),
        fps = parse(row.fingerprints, {});
      if (meta) meta.brief_date = date;
      if (row.pending_state === 'pending' && fps[row.pending_fingerprint])
        fps[row.pending_fingerprint].revision = row.pending_revision + 1;
      db.run(
        'UPDATE briefings SET brief_date=:date,pending_meta=:meta,fingerprints=:fps,pending_revision=pending_revision+1,metadata_revision=metadata_revision+1,updated_at=:t WHERE id=:id',
        {
          date,
          meta: meta ? json(meta) : null,
          fps: json(fps),
          t,
          id: row.id,
        },
      );
      const tomb = newSlot(
        {
          feed_id: row.feed_id,
          brief_date: row.brief_date,
        },
        t,
      );
      db.run(
        "UPDATE briefings SET status='retired',intake_closed=1,reason='date_corrected',pending_revision=:pr,metadata_revision=:mr,receive_counts=:counts WHERE id=:id",
        {
          id: tomb.id,
          pr: row.pending_revision + 1,
          mr: row.metadata_revision + 1,
          counts: row.receive_counts,
        },
      );
      if (row.current_version_id)
        db.run('UPDATE briefing_versions SET reviewed_metadata_revision=NULL WHERE id=:id', {
          id: row.current_version_id,
        });
      audit(actor, 'briefing.correct_date', row.id, {
        from: row.brief_date,
        to: date,
      });
      if (published) {
        const afterPaths = briefingPublicPaths(db, row.id);
        mutation = {
          briefingId: row.id,
          slug: row.slug,
          beforePaths,
          afterPaths,
          reason: 'briefing.date',
        };
      }
      return view(raw(id));
    });
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  function versionInput(row, version) {
    return {
      feed_id: row.feed_id,
      brief_date: row.brief_date,
      title: version.title,
      generated_at: version.generated_at,
      markdown: version.content,
      summary: version.summary,
      tags: version.tags,
      sources: version.sources,
      ...(version.model != null
        ? {
            model: version.model,
          }
        : {}),
      ...(version.run_id != null
        ? {
            run_id: version.run_id,
          }
        : {}),
    };
  }
  function previewVersion(id, versionId) {
    const row = activeRow(id),
      version = getVersion(id, versionId);
    if (!version) fail('历史版本不存在', 404, 'not_found');
    const processed = processInput(versionInput(row, version), snapshot());
    return {
      briefing: view(row),
      version,
      preview: {
        ...processed.clean,
        html: processed.rendered?.html || '',
        toc: processed.rendered?.toc || [],
      },
      fields: processed.fields,
      scan: {
        hits: processed.hits,
        summary: processed.summary,
        truncated: processed.truncated,
        scan_error: processed.scan_error,
        scan_config_revision: processed.scan_config_revision,
      },
      pending_revision: row.pending_revision,
      current_version_id: row.current_version_id,
      metadata_revision: row.metadata_revision,
      scan_config_revision: processed.scan_config_revision,
    };
  }
  function reviewVersion(id, expected, actor = 'admin') {
    const row = activeRow(id);
    cas(row, expected, {
      scan: true,
    });
    const version = getVersion(row.current_version_id);
    if (!version) fail('当前版本不存在', 409, 'version_unavailable');
    const snap = snapshot(),
      processed = processInput(versionInput(row, version), snap, expected.decisions || {}, true);
    if (!processed.safe || json(processed.clean) !== json(versionInput(row, version)))
      fail('须先编辑并采用完整脱敏版本', 409, 'scan_incomplete');
    if (beforeCommit)
      beforeCommit({
        operation: 'review',
        processed,
      });
    return db.tx(() => {
      const current = activeRow(id);
      cas(current, expected, {
        scan: true,
      });
      if (snap.revision !== scanRevision()) fail('扫描配置已变更', 409, 'scan_config_changed');
      db.run(
        'UPDATE briefing_versions SET reviewed_at=:t,reviewed_by=:actor,reviewed_metadata_revision=:rev WHERE id=:id',
        {
          t: now(),
          actor,
          rev: current.metadata_revision,
          id: version.id,
        },
      );
      audit(actor, 'briefing.review', id, {
        version: version.id,
      });
      return view(raw(id));
    });
  }
  function restoreVersion(id, versionId, expected, actor = 'admin') {
    const row = activeRow(id);
    cas(row, expected, {
      pending: true,
      scan: true,
    });
    const version = getVersion(id, versionId);
    if (!version) fail('历史版本不存在', 404, 'not_found');
    const input = normalizeBriefingInput(versionInput(row, version)),
      snap = snapshot(),
      processed = processInput(input, snap, expected.decisions || {}, true);
    if (!processed.safe) fail('历史内容须完成扫描与人工处置', 409, 'scan_incomplete');
    if (beforeCommit)
      beforeCommit({
        operation: 'restore',
        processed,
      });
    let mutation = null;
    const result = db.tx(() => {
      const current = activeRow(id);
      cas(current, expected, {
        pending: true,
        scan: true,
      });
      if (snap.revision !== scanRevision()) fail('扫描配置已变更', 409, 'scan_config_changed');
      const published = current.status === 'published';
      const beforePaths = published ? briefingPublicPaths(db, current.id) : [];
      const v = createVersion(current, input, processed, 'manual', actor, now(), current.received_at);
      audit(actor, 'briefing.restore', id, {
        source_version: versionId,
        version: v.id,
      });
      if (published) {
        const afterPaths = briefingPublicPaths(db, current.id);
        mutation = {
          briefingId: current.id,
          slug: current.slug,
          beforePaths,
          afterPaths,
          reason: 'briefing.restore',
        };
      }
      return view(raw(id));
    });
    if (mutation)
      notifyBriefingChange(
        mutation.briefingId,
        mutation.slug,
        mutation.beforePaths,
        mutation.afterPaths,
        mutation.reason,
      );
    return result;
  }
  function list({
    publicOnly = false,
    channel,
    feed,
    feed_id,
    dateFrom,
    dateTo,
    tag,
    q,
    page = 1,
    limit = 20,
    status,
  } = {}) {
    if (!publicOnly) purgeExpiredCandidates();
    const conditions = [],
      params = {};
    if (publicOnly) conditions.push("b.status='published'");
    else if (status === 'pending') conditions.push("b.pending_state='pending'");
    else if (status) {
      if (!['draft', 'published', 'unpublished', 'deleted', 'retired'].includes(status)) fail('状态无效');
      conditions.push('b.status=:status');
      params.status = status;
    }
    if (channel) {
      conditions.push('f.channel_key=:channel');
      params.channel = channel;
    }
    if (feed || feed_id) {
      conditions.push('b.feed_id=:feed');
      params.feed = feed || feed_id;
    }
    for (const [key, value, op] of [
      ['from', dateFrom, '>='],
      ['to', dateTo, '<='],
    ])
      if (value) {
        if (!validBriefDate(value)) fail('日期筛选无效');
        conditions.push(`b.brief_date${op}:${key}`);
        params[key] = value;
      }
    if (tag) {
      conditions.push('EXISTS(SELECT 1 FROM json_each(v.tags) jt WHERE jt.value=:tag)');
      params.tag = tag;
    }
    if (q) {
      const value = text(q, 'q', 200, {
        required: true,
      });
      conditions.push(
        "(v.title LIKE :q ESCAPE '\\' OR v.summary LIKE :q ESCAPE '\\' OR v.content LIKE :q ESCAPE '\\')",
      );
      params.q = '%' + value.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '',
      from =
        'FROM briefings b JOIN briefing_feeds f ON f.id=b.feed_id LEFT JOIN briefing_versions v ON v.id=b.current_version_id';
    const total = db.get(`SELECT COUNT(*) AS n ${from} ${where}`, params).n;
    page = Number(page);
    limit = Number(limit);
    if (!Number.isInteger(page) || page < 1) page = 1;
    if (!Number.isInteger(limit) || limit < 1) limit = 20;
    limit = Math.min(limit, 100);
    page = Math.min(page, Math.max(1, Math.ceil(total / limit)));
    const rows = db.all(
      `SELECT b.* ${from} ${where} ORDER BY b.brief_date DESC,julianday(v.generated_at) DESC,b.id DESC LIMIT :limit OFFSET :offset`,
      {
        ...params,
        limit,
        offset: (page - 1) * limit,
      },
    );
    const items = rows.map((row) => {
      const result = view(row);
      return publicOnly ? publicView(result) : result;
    });
    return {
      items,
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  }
  // sitemap 只读规范地址，不走公开列表的分页或逐篇详情装配。
  // lastmod 取当前公开版本的创建时间：updated_at 会随待审候选与管理操作变化，
  // published_at 在每次重新上架时都会被覆盖，都不能代表公开正文的更新时间。
  function sitemapEntries() {
    return db.all(`SELECT b.slug, v.created_at AS lastmod FROM briefings b
      JOIN briefing_versions v ON v.id=b.current_version_id AND v.briefing_id=b.id
      WHERE b.status='published' ORDER BY b.brief_date DESC, b.id DESC LIMIT 50000`);
  }

  const pendingCount = () =>
    db.get("SELECT COUNT(*) AS n FROM briefings WHERE pending_state='pending' AND expires_at>:t", {
      t: now(),
    }).n;
  function invalidateAfterRestore(actor = 'admin') {
    return db.tx(() => {
      const count = Number(
        db.run('UPDATE briefing_tokens SET disabled_at=:t', {
          t: now(),
        }).changes,
      );
      setAutoPublishPaused(true, actor);
      audit(actor, 'briefing.restore_invalidate', null, {
        fixed_tokens: count,
      });
      return {
        fixed_tokens: count,
        paused: true,
      };
    });
  }
  return {
    db,
    channels,
    listChannels,
    renameChannel,
    setChannelItemFormat,
    updateChannel,
    getFeed,
    listAuthorizedFeeds,
    listFeeds,
    listPublicFeeds,
    createFeed,
    updateFeed,
    listTokens,
    createToken,
    revokeToken,
    authenticate,
    submit,
    submitAdmin,
    getOwnStatus,
    get,
    list,
    sitemapEntries,
    getBySlug,
    getVersion,
    listVersions,
    previewCandidate,
    previewVersion,
    adoptCandidate,
    rejectCandidate,
    edit,
    publish,
    unpublish,
    deleteBriefing,
    releaseSlot,
    correctDate,
    reviewVersion,
    restoreVersion,
    purgeExpiredCandidates,
    pendingCount,
    getAutoPublishState,
    setAutoPublishPaused,
    invalidateAfterRestore,
    listPublic: (filters) =>
      list({
        ...filters,
        publicOnly: true,
      }),
    getPublic: (slug) =>
      getBySlug(slug, {
        publicOnly: true,
      }),
    listAdmin: (filters) =>
      list({
        ...filters,
        publicOnly: false,
      }),
    getAdmin: get,
    getSettings: getAutoPublishState,
    scanCandidate: previewCandidate,
    editCandidate: edit,
    confirmReview: reviewVersion,
    delete: deleteBriefing,
    release: releaseSlot,
  };
}

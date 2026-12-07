// 简报条目只读派生：从当前公开版本的目录（toc）与已清洗 HTML 抽取新闻条目。
// 条目不是推送、审核或版本单位；识别不确定时整篇回退（返回 null），由调用方展示原卡片。
import { isPublicHttpsUrl, normalizeSourceUrl } from './source-url.js';

// 条目格式规范：新闻标题所在的正文标题级别、补充条目前缀、原文链接标签清单（完整匹配）。
// 每个来源在后台选择启用标准格式或不识别（briefing_channels.item_format），新增来源默认用标准格式。
// 标准格式与提示词模板（src/content/briefing-format.js）一一对应；规范的写法一旦发布不再改动，
// 需要不同写法时新增一个带版本号的规范，已选用旧规范的来源不受影响。
export const ITEM_FORMATS = {
  // strict：自检按提示词模板要求完整的“来源 · 日期 · 类型”与三档评级写法（展示仍按宽松规则识别）
  standard_v1: { name: '标准格式 v1', level: 3, sourceLabels: ['原文链接'], strict: true },
};
// 只读兼容的旧写法：不可在后台选择，也不用于推送回执与后台自检，只在按所选格式识别不了时用于展示已有简报。
// chatgpt_legacy：ChatGPT 改用标准格式之前的二级标题写法（另认“补遗｜”条目）。与标准格式互斥——标准格式遇到
// 二级编号标题即判为不符，旧写法没有二级编号标题就识别不出条目——同一篇不会两种都成立。
export const LEGACY_FORMATS = {
  chatgpt_legacy: { name: '旧 ChatGPT 格式', level: 2, supplement: /^补遗\s*[｜|]\s*/, sourceLabels: ['一手来源', '原文', '一手研究'] },
};
export const DEFAULT_ITEM_FORMAT = 'standard_v1';
// 不识别条目：列表与详情页按原卡片展示
export const ITEM_FORMAT_NONE = 'none';
export const ITEM_FORMAT_CHOICES = [...Object.entries(ITEM_FORMATS).map(([key, f]) => ({ key, name: f.name })), { key: ITEM_FORMAT_NONE, name: '不识别条目' }];
export const isItemFormat = (key) => key === ITEM_FORMAT_NONE || Object.hasOwn(ITEM_FORMATS, String(key || ''));
// 单篇条目数超过该值视为格式异常
const MAX_ITEMS = 20;
const NUMBERED = /^(\d{1,2})[.．、]\s*(\S[\s\S]*)$/;
// 来源括号中需要随条目展示的限定语（影响理解，不能随来源括号一起丢掉）
const QUALIFIERS = ['推断', '厂商自述', '窗口边缘补录'];
// 来源括号中可识别的来源类型；出现清单外的片段时无法确认其含义，整组括号保留在标题中
const SOURCE_TYPES = new Set(['官方发布', '官方公告', '官方文档', '媒体报道', '独立研究', '引用独立研究', '学术论文', '厂商自述', '社区文章', '厂商成员观点', '窗口边缘补录']);
// 议题入口可接受的条目锚点长度上限：锚点由完整标题生成，入口生成与新建路由共用此上限
export const TOPIC_ITEM_ID_MAX = 1024;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" };
const decode = (s) => String(s).replace(/&(amp|lt|gt|quot|apos|#39|#x27);/g, (_, k) => ENTITIES[k]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const ruleFor = (format) => {
  const key = String(format || '');
  return Object.hasOwn(ITEM_FORMATS, key) ? ITEM_FORMATS[key] : Object.hasOwn(LEGACY_FORMATS, key) ? LEGACY_FORMATS[key] : null;
};
// 简报所属来源选用的格式：来自系列关联的来源设置
export const briefingFormat = (b) => b?.feed?.item_format || b?.item_format || '';

// 已清洗 HTML 中各标题锚点对应的实际级别；toc.level 是相对层级，不能直接当作 h2/h3
function headingLevels(html) {
  const levels = new Map();
  for (const m of String(html || '').matchAll(/<h([1-6])\s[^>]*?\bid="([^"]*)"/g)) {
    const id = decode(m[2]);
    if (!levels.has(id)) levels.set(id, Number(m[1]));
  }
  return levels;
}

// 标题末尾的一组全角或半角括号（允许嵌套）；返回括号内文字与其起点
function trailingGroup(text) {
  const s = text.trimEnd();
  if (!/[）)]$/.test(s)) return null;
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    if (c === '）' || c === ')') depth++;
    else if (c === '（' || c === '(') {
      depth--;
      if (depth === 0) return i === 0 ? null : { inner: s.slice(i + 1, -1).trim(), start: i };
    }
  }
  return null;
}
// 评级括号只认“P1”或“P1 值得阅读”这类完整写法，夹带其他片段（如“P1 值得阅读 · 厂商自述”）时不去掉
const isRating = (inner) => /^P[0-3](?:\s+(?:必读|值得阅读|可选|参考))?$/.test(inner);
// 片段拆为括号外主体与各组括号内的附注（附注内部的更深层括号保留在附注文字中）
function splitNotes(seg) {
  let outer = '', note = '', depth = 0;
  const notes = [];
  for (const c of seg) {
    if (c === '（' || c === '(') { if (depth++ > 0) note += c; }
    else if (c === '）' || c === ')') {
      if (depth === 0) return null;
      if (--depth === 0) { notes.push(note.trim()); note = ''; } else note += c;
    } else if (depth) note += c;
    else outer += c;
  }
  return depth ? null : { outer: outer.trim(), notes };
}
// 来源括号的固定格式：每个小句都须被下列格式完整匹配，有任何未匹配的文字即无法确认其含义。
// 不使用关键词搜索，混在署名或时间说明中的“未经独立核实”“尚不可用于生产”等不会被当作元信息删除。
const re = (src) => new RegExp(`^(?:${src})$`, 'iu');
const ORG = String.raw`[A-Za-z0-9][A-Za-z0-9 .&/+'’-]{0,39}`;
// 署名：首字母大写的拉丁字母人名，或 2–4 个汉字的中文人名；作者不在列表展示，原文保留在议题说明与悬停提示中
const PERSON = String.raw`(?:[A-Z][\p{L}'’.-]*(?:\s+[A-Z][\p{L}'’.-]*)*|\p{Script=Han}{2,4})`;
const BYLINE = new RegExp(String.raw`^作者\s*(?:${ORG}\s*的\s*)?${PERSON}(?:\s*、\s*${PERSON})*$`, 'u');
const ROLE = String.raw`${ORG}\s*(?:员工|技术负责人|负责人|维护者|文档审阅者|审阅者|工程师|研究员|联合创始人|创始人|Ambassador|CTO|CEO)`;
const TIME = String.raw`(?:\d{4}-\d{2}-\d{2}\s+)?(?:\d{1,2}:\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm))`;
const ZONE = String.raw`(?:太平洋|东部|西部|中部|北京|UTC)(?:时间)?`;
const NOTE_CLAUSES = [
  BYLINE,
  re(String.raw`(?:页面列明为\s*)?${ROLE}(?:\s*、\s*${ROLE})*`),
  re(String.raw`Member Post|Sponsored|成员文章|赞助文章|${ORG}\s*赞助文章|文章标注由\s*${ORG}\s*赞助`),
  re(String.raw`(?:原文元数据|原文页面显示|原文|页面标注|页面显示)\s*${TIME}(?:\s*(?:UTC|GMT))?`),
  re(String.raw`北京时间`),
  re(String.raw`(?:[A-Za-z]+\s+){0,3}published_at\s*为\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z`),
  re(String.raw`(?:页面|原文)?(?:未标|仅标注?|未给出)(?:时区|时刻|日期)|时区未(?:写明|标注)|未能取得\s*API\s*时间戳确认`),
  re(String.raw`按${ZONE}(?:或${ZONE})?折算均?落在窗口内`),
];
// 来源名不限语言、不做判断：去掉来源括号后原样作为“来源”标记展示，这一位置的文字不会丢失
const SOURCE_NAME_MAX = 60;
const clauses = (text) => text.split(/[，,；;]/).map((c) => c.trim());
const noteIsMeta = (note) => clauses(note).every((c) => c && NOTE_CLAUSES.some((r) => r.test(c)));
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2})?$/;
// 来源括号：“来源 · 日期 · 类型”。删除前逐项完整匹配：日期项只含日期与时刻，其后为已知来源类型、限定语或单个署名，
// 来源名后只能跟署名小句，所有括号附注的每个小句都须是固定的时间或署名格式；任一处未完整匹配则整组保留。
// 可删除时返回来源名（原样展示），否则返回 null；只有日期的括号返回空字符串
// 按括号外的“·”拆分来源括号各项
function topLevelParts(inner) {
  const parts = [];
  let depth = 0, cur = '';
  for (const c of inner) {
    if (c === '（' || c === '(') depth++;
    else if (c === '）' || c === ')') depth = Math.max(0, depth - 1);
    if (!depth && (c === '·' || c === '•')) { parts.push(cur.trim()); cur = ''; } else cur += c;
  }
  parts.push(cur.trim());
  return parts;
}
// 只作限定、不算来源类型的词（“厂商自述”既是类型也随标题展示为限定语，算类型）
const PURE_QUALIFIERS = ['推断', '窗口边缘补录'];
// 已识别的来源括号是否带来源类型（日期之后至少一项含已知类型词）
function hasSourceType(meta) {
  return topLevelParts(meta).slice(2).some((part) => {
    const outer = splitNotes(part)?.outer || '';
    return outer.replace(/^来源类型\s*[：:]\s*/, '').split(/[/／，,、]\s*/).some((w) => SOURCE_TYPES.has(w.trim()) && !PURE_QUALIFIERS.includes(w.trim()));
  });
}
// 标准格式只认三档评级的完整写法
const STANDARD_RATINGS = new Set(['P0 必读', 'P1 值得阅读', 'P2 可选']);
function sourceMeta(inner) {
  const parts = topLevelParts(inner);
  const segs = parts.map(splitNotes);
  if (segs.some((x) => !x || !x.outer) || segs.some((x) => !x.notes.every(noteIsMeta))) return null;
  // 只有日期（可带时刻）的括号视为日期后缀
  if (segs.length === 1) return DATE_ONLY.test(segs[0].outer) ? '' : null;
  if (!DATE_ONLY.test(segs[1].outer)) return null;
  const [name, ...bylines] = clauses(segs[0].outer);
  if (!name || [...name].length > SOURCE_NAME_MAX || !bylines.every((c) => BYLINE.test(c))) return null;
  const rest = segs.slice(2).every(({ outer }) => {
    if (outer.startsWith('作者')) return BYLINE.test(outer);
    const words = outer.replace(/^来源类型\s*[：:]\s*/, '').split(/[/／，,、]\s*/).map((w) => w.trim()).filter(Boolean);
    return words.length > 0 && words.every((w) => SOURCE_TYPES.has(w) || QUALIFIERS.includes(w));
  });
  return rest ? name : null;
}

/**
 * 显示标题：去掉末尾的评级与来源括号（另存为属性），前面的限定语括号保留；来源名单独返回供展示
 * @returns {{ title: string, rating: string, meta: string, source: string, qualifiers: string[] }}
 */
export function cleanItemTitle(text) {
  let title = String(text || '').trim();
  let rating = '', meta = '', source = '';
  for (let n = 0; n < 2; n++) {
    const g = trailingGroup(title);
    if (!g) break;
    const name = !meta ? sourceMeta(g.inner) : null;
    if (!rating && isRating(g.inner)) rating = g.inner.replace(/\s+/g, ' ');
    else if (name !== null) { meta = g.inner; source = name; }
    else break;
    title = title.slice(0, g.start).trimEnd();
  }
  const qualifiers = QUALIFIERS.filter((q) => meta.includes(q) && !title.includes(q));
  return { title, rating, meta, source, qualifiers };
}

const hashes = (level) => '#'.repeat(level);
const itemLabel = (it) => it.supplement ? `补遗“${it.title}”` : `第 ${it.number} 条`;

/**
 * 按格式规范检查简报版本：返回识别出的条目，识别不了时给出原因（整篇回退原卡片），
 * 识别出的条目另列写法问题（来源括号未识别、缺少评级或原文链接），供后台与推送回执提示
 * @param {object} version 版本（需含 toc 与 html）
 * @param {string} format 格式规范键（ITEM_FORMATS 之一或 none）
 * @returns {{ format: string, items: Array|null, reason: string, issues: string[] }}
 */
export function checkItems(version, format) {
  const rule = ruleFor(format);
  const done = (reason, items = null, issues = []) => ({ format: rule ? format : ITEM_FORMAT_NONE, items, reason, issues });
  if (!rule) return done('该来源未启用条目识别');
  const toc = Array.isArray(version?.toc) ? version.toc : null;
  if (!toc || typeof version.html !== 'string') return done('缺少目录或正文');
  const levels = headingLevels(version.html);
  const items = [];
  for (const entry of toc) {
    const id = typeof entry?.id === 'string' ? entry.id : '';
    const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
    const level = levels.get(id);
    // 目录与正文不一致说明格式超出预期，整篇回退
    if (!id || !text || !level) return done('目录与正文标题不一致');
    const numbered = text.match(NUMBERED);
    const supplement = !numbered && rule.supplement?.test(text);
    if (!numbered && !supplement) continue;
    // 比条目级别更高的编号标题意味着结构与规则不符；更低级别的编号标题是条目内的分析小标题，忽略
    if (level < rule.level && numbered) return done(`编号标题“${text.slice(0, 40)}”使用了 ${hashes(level)}，条目应使用 ${hashes(rule.level)}`);
    if (level !== rule.level) continue;
    const body = numbered ? numbered[2] : text.replace(rule.supplement, '');
    const cleaned = cleanItemTitle(body);
    if (!cleaned.title) return done(`编号标题“${text.slice(0, 40)}”去掉序号与括号后为空`);
    items.push({ id, number: numbered ? Number(numbered[1]) : null, supplement: !!supplement, original: body.trim(), ...cleaned });
  }
  const numbers = items.filter((it) => it.number !== null).map((it) => it.number);
  if (!numbers.length) return done(`没有 ${hashes(rule.level)} 级编号标题（写作“${hashes(rule.level)} 1. 标题”）`);
  if (items.length > MAX_ITEMS) return done(`条目超过 ${MAX_ITEMS} 条`);
  // 编号须从 1 起连续；分析小标题若与条目同级并带编号，会打断序列而整篇回退
  const gap = numbers.findIndex((n, i) => n !== i + 1);
  if (gap >= 0) return done(`编号须从 1 起连续，第 ${gap + 1} 个编号标题的序号是 ${numbers[gap]}${gap ? `（前一个是 ${numbers[gap - 1]}）` : ''}`);
  const issues = [];
  for (const it of items) {
    if (!it.meta && /[（(][^（）()]*·/.test(it.title)) issues.push(`${itemLabel(it)}的来源括号未识别，整段留在标题中`);
    else if (rule.strict && !it.meta) issues.push(`${itemLabel(it)}缺少来源括号（来源 · 日期 · 类型）`);
    else if (rule.strict && !it.source) issues.push(`${itemLabel(it)}的来源括号只有日期，缺少来源与类型`);
    else if (rule.strict && !hasSourceType(it.meta)) issues.push(`${itemLabel(it)}的来源括号缺少类型`);
    if (!it.rating) issues.push(`${itemLabel(it)}缺少评级括号`);
    else if (rule.strict && !STANDARD_RATINGS.has(it.rating)) issues.push(`${itemLabel(it)}的评级“${it.rating}”应改为（P0 必读）（P1 值得阅读）（P2 可选）之一`);
    if (!itemSource(version, format, it.id)) issues.push(`${itemLabel(it)}没有“${rule.sourceLabels[0]}”标签后的链接`);
  }
  return done('', items, issues);
}

/**
 * 展示用的条目识别：先按来源所选格式；识别不了且来源未设为不识别时，再按旧写法兼容读取已有简报
 * @returns {{ items: Array|null, format: string, legacy: boolean, check: object }} check 为按所选格式的严格检查结果
 */
export function readItems(version, format) {
  const check = checkItems(version, format);
  if (check.items || !Object.hasOwn(ITEM_FORMATS, String(format || ''))) return { items: check.items, format: check.format, legacy: false, check };
  for (const key of Object.keys(LEGACY_FORMATS)) {
    const old = checkItems(version, key);
    if (old.items) return { items: old.items, format: key, legacy: true, check };
  }
  return { items: null, format: check.format, legacy: false, check };
}

/**
 * 从简报版本抽取展示用条目（含旧写法兼容读取）
 * @param {object} version 版本（需含 toc 与 html）
 * @param {string} format 来源所选格式
 * @returns {Array<{ id, number, supplement, title, rating, meta, qualifiers }>|null} 识别不确定时返回 null
 */
export function extractItems(version, format) {
  return readItems(version, format).items;
}

/** 推送回执与后台展示用的自检摘要：识别条数、回退原因与写法问题（最多 20 条） */
export function itemCheckSummary(version, format) {
  const r = checkItems(version, format);
  return { format: r.format, recognized: r.items?.length || 0, ...(r.reason ? { reason: r.reason } : {}), issues: r.issues.slice(0, 20) };
}

/**
 * 某条目的原文链接匹配：范围止于下一个同级或更高级标题，只认来源标签后的第一个链接。
 * 返回 { href, end }（end 为该链接 `</a>` 结束后的位置，供在原文链接后插入入口），未找到返回 null。
 */
export function itemSourceMatch(version, format, itemId) {
  const rule = ruleFor(format);
  const html = String(version?.html || '');
  if (!rule) return null;
  const open = new RegExp(`<h(${rule.level})\\s[^>]*?\\bid="${escapeRe(itemId.replace(/&/g, '&amp;').replace(/"/g, '&quot;'))}"[^>]*>`).exec(html);
  if (!open) return null;
  const after = html.slice(open.index + open[0].length);
  const next = after.search(new RegExp(`<h[1-${rule.level}][\\s>]`));
  const section = next < 0 ? after : after.slice(0, next);
  const labels = rule.sourceLabels.map(escapeRe).join('|');
  // 标签须完整匹配并跟冒号：“原文”不会匹配“原文链接”或“一手原文”
  const re = new RegExp(`(?:^|>|\\s)(?:${labels})\\s*(?:[：:]\\s*</(?:strong|b)>|</(?:strong|b)>\\s*[：:]|[：:])\\s*<a\\s[^>]*?href="([^"]*)"`);
  const m = re.exec(section);
  if (!m) return null;
  let href;
  try {
    const url = new URL(decode(m[1]));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    href = url.href;
  } catch { return null; }
  // 在匹配的 <a> 后找闭合标签，作为插入位置
  const anchorClose = section.indexOf('</a>', m.index + m[0].length);
  const end = anchorClose < 0 ? open.index + open[0].length + m.index + m[0].length
    : open.index + open[0].length + anchorClose + 4;
  return { href, end };
}

/** 某条目的原文链接；范围止于下一个同级或更高级标题，只认来源标签后的第一个链接 */
export function itemSource(version, format, itemId) {
  return itemSourceMatch(version, format, itemId)?.href || '';
}

/** 列表卡片与议题入口共用的条目链接：带 i= 参数（供访问统计识别条目）并以锚点定位 */
export function itemHref(slug, itemId, { param = true } = {}) {
  const base = `/briefings/${encodeURIComponent(slug)}`;
  return `${base}${param ? `?i=${encodeURIComponent(itemId)}` : ''}#${encodeURIComponent(itemId)}`;
}

const chars = (s) => [...String(s)];
const clip = (s, n) => chars(s).length <= n ? s : n <= 0 ? '' : chars(s).slice(0, n - 1).join('') + '…';
const SOURCE_TOO_LONG = '原文链接：地址过长未预填，请在简报中查看';
const LINK_TOO_LONG = '简报链接：地址过长未预填，请从科技资讯页面进入该条目';

/**
 * 议题说明：链接整行保留或整行替换为提示，绝不截成半截地址；超长时先压缩系列，再压缩来源信息与条目文字，
 * 仍放不下再依次省略原文链接、简报链接
 */
function draftBody(series, item, meta, links, max) {
  const build = (s, t, m, ls) => [`资讯来源：${s}`, `条目：${t}`, ...(meta ? [`来源信息：${m}`] : []), ...ls, '', ''].join('\n');
  const [briefingLine, sourceLine] = links;
  const options = [
    [briefingLine, sourceLine],
    [briefingLine, sourceLine && SOURCE_TOO_LONG],
    [LINK_TOO_LONG, sourceLine && SOURCE_TOO_LONG],
  ].map((ls) => ls.filter(Boolean));
  const len = (x) => chars(x).length;
  for (const ls of options) {
    const room = max - len(build('', '', '', ls));
    if (len(series) + len(item) + len(meta) <= room) return build(series, item, meta, ls);
    // 系列最多占两成；条目与来源信息按原长度比例分配余下空间，每段至少留出省略号的位置
    if (room < 3) continue;
    const s = Math.min(len(series), Math.max(1, Math.floor(room * 0.2)));
    const left = room - s;
    const m = meta ? Math.min(len(meta), Math.max(1, Math.floor(left * len(meta) / (len(item) + len(meta))))) : 0;
    return build(clip(series, s), clip(item, left - m), clip(meta, m), ls);
  }
  return clip(build(series, item, meta, []), max);
}

/**
 * 由简报条目生成议题草稿：标题取条目显示标题，说明附简报链接与原文链接；只用于预填，提交仍走议题校验与审核
 * @param {object} briefing 已上架简报（公开投影）
 * @param {string} itemId 条目锚点
 * @param {{ origin: string, titleMax: number, bodyMax: number }} opts
 * @returns {{ title: string, body: string }|null}
 */
export function topicDraft(briefing, itemId, { origin = '', titleMax = 80, bodyMax = 1000 } = {}) {
  const v = briefing?.current_version;
  const read = v ? readItems(v, briefingFormat(briefing)) : null;
  const it = read?.items?.find((x) => x.id === itemId);
  if (!it) return null;
  const source = itemSource(v, read.format, it.id);
  const channel = briefing?.feed?.channel_key || briefing?.channel_key;
  const series = [briefing.feed?.channel_name || channel, briefing.feed?.name, briefing.brief_date].filter(Boolean).join(' · ');
  const item = `${it.title}${it.qualifiers.length ? `（${it.qualifiers.join('，')}）` : ''}`;
  // 锚点只含字母、数字与连字符，直接写入可读链接；百分号编码会让中文锚点成倍变长
  const links = [`简报链接：${origin}/briefings/${encodeURIComponent(briefing.slug)}#${it.id}`, source ? `原文链接：${source}` : ''];
  // 被去掉的来源括号原文写入“来源信息”，日期、类型、作者与附注均不丢失
  return { title: clip(it.title, titleMax), body: draftBody(series, item, it.meta, links, bodyMax) };
}

/**
 * 由简报条目派生翻译解读任务（前台只读预填 + 服务端权威来源冻结）。
 * 条目不存在、无原文链接或原文不是公开 HTTPS 时返回 null（不开放自由输入 URL）。
 */
export function interpretationDraft(briefing, itemId, { origin = '', titleMax = 80 } = {}) {
  const v = briefing?.current_version;
  const read = v ? readItems(v, briefingFormat(briefing)) : null;
  const it = read?.items?.find((x) => x.id === itemId);
  if (!it) return null;
  const match = itemSourceMatch(v, read.format, it.id);
  if (!match || !isPublicHttpsUrl(match.href)) return null;
  const sourceUrlNorm = normalizeSourceUrl(match.href);
  if (!sourceUrlNorm) return null;
  const channel = briefing?.feed?.channel_key || briefing?.channel_key;
  const series = [briefing.feed?.channel_name || channel, briefing.feed?.name, briefing.brief_date].filter(Boolean).join(' · ');
  const itemMeta = `${it.title}${it.qualifiers.length ? `（${it.qualifiers.join('，')}）` : ''}`;
  return {
    title: clip(it.title, titleMax),
    sourceUrl: match.href,
    sourceUrlNorm,
    sourceItemKey: `${briefing.slug}#${it.id}`,
    briefingSlug: briefing.slug,
    briefingTitle: titleOfBriefing(briefing),
    briefingSeries: series,
    briefingUrl: origin ? `${origin}/briefings/${encodeURIComponent(briefing.slug)}#${it.id}` : '',
    itemId: it.id,
    itemTitle: it.title,
    itemMeta,
  };
}

function titleOfBriefing(briefing) {
  return briefing?.title || briefing?.current_version?.title || [briefing?.feed?.name, briefing?.brief_date].filter(Boolean).join(' · ');
}

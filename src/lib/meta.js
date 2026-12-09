// 报告元数据提取：标题、版本号、日期、摘要、归并键
import { withoutHistory, frontMatterKeepsHistory } from './doc-history.js';
import { parseFrontMatter } from './front-matter.js';

// 文件名末尾的版本后缀：-v1.4 / _v1_6_1 / v8 / _v1_3_final_contract_2_0_frozen
const FILE_VERSION_RE = /[-_ ]?v(\d+(?:[._]\d+)*)(?:[-_][A-Za-z0-9_.-]*)?$/i;

export function stripExt(name) {
  return String(name || '').replace(/^.*[\\/]/, '').replace(/\.(md|markdown|txt)$/i, '');
}

// 归并键：同一报告不同版本的文件名去掉版本后缀后应一致
export function sourceKeyFromName(name) {
  const base = stripExt(name).normalize('NFC').trim();
  const stripped = base.replace(FILE_VERSION_RE, '').replace(/[-_ ]+$/, '').trim();
  return stripped || base;
}

export function versionFromName(name) {
  const m = stripExt(name).match(FILE_VERSION_RE);
  return m ? 'v' + m[1].replace(/_/g, '.') : null;
}

// 生成 URL 友好的 slug，保留中文，去掉空白与标点
export function slugify(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s/\\?#%&=+:;,.'"`!@$^*()[\]{}<>|~，。、；：？！（）【】《》“”‘’·]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'report';
}

// 去掉行内 Markdown 标记得到纯文本
export function plainText(md) {
  return String(md || '')
    // 内联 data 图片载荷不是可读正文：避免污染摘要、标题与检索片段
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function normVersion(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = s.match(/v?\s*(\d+(?:\.\d+){0,3})/i);
  return m ? 'v' + m[1] : null;
}

function normDate(d) {
  if (!d) return null;
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  // 中文日期常带空格（“2026 年 10 月 29 日”），分隔符两侧允许空白
  const m = String(d).match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

// 标题归一化：判断正文首个 h1 是否与报告标题重复（渲染与元数据提取共用）
export function normTitle(s) {
  return plainText(s).replace(/[\s（）()]/g, '').toLowerCase();
}

// 标题末尾的版本号（如 “… v5.4” “…（v1.4）”）在站点里单独展示，这里去掉
function cleanTitle(t) {
  return String(t || '')
    .replace(/\s*[（(]\s*v\d+(?:\.\d+)*[^)）]*[)）]\s*$/i, '')
    .replace(/[\s_-]*v\d+(?:\.\d+)*\s*$/i, '')
    .trim();
}

const VERSION_PATTERNS = [
  /^\|\s*(?:\*\*)?(?:版本|版本号|文档版本|Version)(?:\*\*)?\s*\|\s*(?:\*\*)?\s*(v?\d+(?:\.\d+){0,3})/im,
  /(?:\*\*)?(?:版本|版本号|文档版本)(?:\*\*)?\s*[：:]\s*(?:\*\*)?\s*(v?\d+(?:\.\d+){0,3})/,
  /^\s*(?:>\s*)?Version\s*[:：]\s*(v?\d+(?:\.\d+){0,3})/im,
  /版本\s+(v\d+(?:\.\d+){0,3})/,
];
const DATE_PATTERNS = [
  /^\|\s*(?:\*\*)?(?:更新日期|更新时间|日期|发布日期|定稿日期)(?:\*\*)?\s*\|\s*(?:\*\*)?\s*(\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2})/im,
  /(?:更新日期|更新时间|发布日期|定稿日期|日期)(?:\*\*)?\s*[：:]\s*(?:\*\*)?\s*(\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2})/,
  /版本[^\n]{0,24}?(\d{4}-\d{1,2}-\d{1,2})/,
];

function firstMatch(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return null;
}

// 摘要：优先取“摘要/概述”类章节的首段，否则取正文第一段有实际内容的段落
// 跳过目录章节、元信息块（多行“键：值”）、表格、代码块与列表
const SUMMARY_HEADING_RE = /^#{1,4}\s+(?:[〇一二三四五六七八九十\d]+[、.．]\s*)?(?:执行摘要|决策摘要|内容摘要|摘要|概述|概要|引言|TL;?DR|Summary|Abstract)/i;
const TOC_HEADING_RE = /^#{1,4}\s+(?:目录|目\s+录|Contents|Table of Contents)\s*$/i;

function splitBlocks(body) {
  const blocks = [];
  let inFence = false;
  let inToc = false;
  let buf = [];
  let heading = null;
  const flush = () => {
    if (buf.length) blocks.push({ heading, lines: buf });
    buf = [];
  };
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) { flush(); inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^#{1,6}\s/.test(t)) {
      flush();
      heading = t;
      inToc = TOC_HEADING_RE.test(t);
      continue;
    }
    if (inToc) continue;
    if (!t || /^\|/.test(t) || /^[-*_]{3,}$/.test(t) || /^<[^>]+>$/.test(t) || /^([-*+]|\d+\.)\s+/.test(t)) {
      flush();
      continue;
    }
    buf.push(t.replace(/^(?:>\s?)+/, ''));
  }
  flush();
  return blocks;
}

function isMetaBlock(lines) {
  const kv = lines.filter((l) => /^\**[^：:，。]{1,10}[：:]\**/.test(l) && [...plainText(l)].length < 60);
  if (lines.length >= 2 && kv.length >= Math.ceil(lines.length * 0.6)) return true;
  const text = plainText(lines.join(' '));
  return /(版本|日期|更新)\s*[：:|｜]?/.test(text) && /\d{4}[-/.]\d{1,2}/.test(text) && text.length < 120;
}

function extractSummary(body) {
  const blocks = splitBlocks(body).filter((b) => b.lines.some((l) => l.trim()));
  // 单行元信息（含“版本/日期”与日期值的短行）先剔除，再判断剩余内容
  const metaLine = (l) => {
    const t = plainText(l);
    return /(版本|日期|状态)\s*[：:|｜]/.test(t) && /\d{4}[-/.]\d{1,2}|v\d/.test(t) && t.length < 120;
  };
  const good = (b) => {
    const lines = b.lines.filter((l) => !metaLine(l));
    if (!lines.length || isMetaBlock(lines)) return '';
    const s = plainText(lines.join(' '));
    return s.length >= 20 ? s : '';
  };
  for (const b of blocks) {
    if (b.heading && SUMMARY_HEADING_RE.test(b.heading)) {
      const s = good(b);
      if (s) return s;
    }
  }
  for (const b of blocks) {
    const s = good(b);
    if (s) return s;
  }
  return '';
}

function truncate(s, n) {
  const chars = [...s];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : s;
}

function toList(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  return String(v).split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 从 Markdown 原文与文件名提取元数据
 * 支持可选 front matter：title / version / date / summary / tags / category / slug / history（keep 表示整篇保留更新历史）
 */
export function extractMeta(rawMd, fileName = '', { history } = {}) {
  let fm = {};
  let body = String(rawMd || '');
  try {
    const parsed = parseFrontMatter(body);
    fm = parsed.data;
    body = parsed.content;
  } catch {
    // front matter 解析失败时按普通正文处理
  }
  const h1 = body.match(/^#\s+(.+?)\s*#*\s*$/m);
  const baseName = stripExt(fileName);
  const title = cleanTitle(fm.title || (h1 && plainText(h1[1])) || baseName) || '未命名报告';

  // 版本号、日期与摘要只从前台可见的正文提取（与渲染采用同一规则与同一标题预处理）：历史放在文首时，不取其中的旧版本号、旧日期或历史条目
  const visible = frontMatterKeepsHistory(fm) ? body : withoutHistory(body, history, { title, norm: normTitle });
  const head = visible.split(/\r?\n/).slice(0, 60).join('\n');
  const label = normVersion(fm.version) || normVersion(firstMatch(head, VERSION_PATTERNS)) || versionFromName(fileName);
  const docDate = normDate(fm.date) || normDate(firstMatch(head, DATE_PATTERNS));
  const summary = truncate(plainText(fm.summary || fm.description || '') || extractSummary(visible), 160);
  const sourceKey = fileName ? sourceKeyFromName(fileName) : title;
  // 分类是否有效由 store 按当前类型表判断
  const category = fm.category ? String(fm.category).trim() : null;

  return {
    title,
    label,
    docDate,
    summary,
    sourceKey,
    slug: fm.slug ? slugify(fm.slug) : slugify(sourceKey),
    tags: toList(fm.tags),
    category,
  };
}

// 字数：中日韩字符逐字计，拉丁文按词计，跳过代码块与内联图片载荷
export function countWords(md) {
  const text = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, ' ');
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) || []).length;
  const latin = (text.replace(/[㐀-鿿豈-﫿]/g, ' ').match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || []).length;
  return cjk + latin;
}

// 标签建议：标题命中权重高，正文按出现次数计分；上传时报告未带标签才使用，后台可修改
export const TAG_DICT = [
  ['人工智能', /人工智能|\bAI\b/gi],
  ['智能体', /智能体|AI Agent/g],
  ['大模型', /大模型|\bLLM\b/g],
  ['可观测性', /可观测|OpenTelemetry|\bOTel\b|链路追踪|\bTrace\b/g],
  ['GitOps', /GitOps|Argo ?CD/gi],
  ['Kubernetes', /Kubernetes|\bK8s\b/gi],
  ['模型网关', /模型网关|AI Gateway|LLM Gateway/gi],
  ['限流', /限流|Rate Limit/gi],
  ['故障分析', /故障分析|复现方案|故障复盘/g],
  ['容器平台', /容器平台/g],
  ['镜像仓库', /Harbor|镜像仓库/g],
  ['网络', /Keep-Alive|HAProxy|TCP 连接|负载均衡/gi],
  ['架构决策', /架构决策|\bADR\b/g],
  ['数据治理', /数据契约|数据治理/g],
  ['安全合规', /合规要求|监管合规|权限治理|数据安全/g],
];

// extra：本地配置中的补充词表 [{ tag, pattern }]（内部项目名等不入库的词条）
export function suggestTags(title, body, { max = 4, extra = [] } = {}) {
  const t = String(title || '');
  // 图片 base64 载荷不是正文语义：先剥离，避免数 MB 随机字符触发错误标签。
  const b = String(body || '').replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, ' ');
  const scored = [];
  const dict = [...TAG_DICT];
  for (const e of extra) {
    try { dict.push([String(e.tag), new RegExp(String(e.pattern), 'gi')]); } catch { /* 忽略写错的正则 */ }
  }
  for (const [tag, re] of dict) {
    const inTitle = (t.match(new RegExp(re.source, re.flags)) || []).length;
    const inBody = (b.match(new RegExp(re.source, re.flags)) || []).length;
    const score = inTitle * 20 + inBody;
    if (inTitle || inBody >= 12) scored.push([tag, score]);
  }
  return scored.sort((a, b2) => b2[1] - a[1]).slice(0, max).map(([tag]) => tag);
}

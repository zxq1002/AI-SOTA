// 敏感信息检测与脱敏
import { createHash } from 'node:crypto';
import { BUILTIN_BY_KEY } from './rules-builtin.js';
import { inlineImageProtectedRanges, inlineImageDataUriRanges, intersectsRanges } from './inline-images.js';

const MAX_HITS = 5000;
export const ACTIONS = ['mask', 'block', 'warn'];
export const ACTION_LABEL = { mask: '自动脱敏', block: '人工确认', warn: '仅提示' };

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 解析 `{m}`、`{m,}`、`{m,n}`，返回结束位置与是否为可变次数。固定次数 `{m}`（含 `{m,m}`）
// 不视为可变量词：((\d{4})-){3}\d{4} 等固定长度存量规则应保持兼容。
function braceQuantifier(pattern, start) {
  let i = start + 1;
  if (i >= pattern.length || pattern[i] < '0' || pattern[i] > '9') return null;
  let lower = '';
  while (i < pattern.length && pattern[i] >= '0' && pattern[i] <= '9') lower += pattern[i++];
  if (pattern[i] === '}') return { end: i + 1, variable: false };
  if (pattern[i] !== ',') return null;
  i++;
  let upper = '';
  while (i < pattern.length && pattern[i] >= '0' && pattern[i] <= '9') upper += pattern[i++];
  if (pattern[i] !== '}') return null;
  const variable = upper === '' || Number(upper) !== Number(lower);
  return { end: i + 1, variable };
}

function quantifierAfter(pattern, start) {
  let i = start;
  while (i < pattern.length && /\s/.test(pattern[i])) i++;
  const ch = pattern[i];
  if (ch === '+' || ch === '*') return { end: i + 1, variable: true };
  if (ch === '{') {
    const brace = braceQuantifier(pattern, i);
    if (brace) return { end: brace.end, variable: brace.variable };
  }
  return null;
}

// 线性扫描正则结构，识别嵌套量词、重复可选分支与反向引用。
// 不使用正则去解析正则，避免对用户提交的 500 字符表达式产生多项式回溯。
function regexStructureIssue(pattern) {
  const groups = [];
  let inClass = false;
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const top = groups[groups.length - 1];
    if (escaped) {
      if (!inClass && ch >= '1' && ch <= '9') return 'backref';
      if (top) {
        top.content += '\\' + ch;
        top.branches[top.branches.length - 1] += '\\' + ch;
      }
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (top) {
        top.content += ch;
        top.branches[top.branches.length - 1] += ch;
      }
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      if (top) {
        top.content += ch;
        top.branches[top.branches.length - 1] += ch;
      }
      continue;
    }
    if (ch === '(') {
      if (top) {
        top.content += ch;
        top.branches[top.branches.length - 1] += ch;
      }
      groups.push({ hasQuantifier: false, content: '', branches: [''] });
      continue;
    }
    if (ch === ')') {
      const group = groups.pop();
      if (!group) continue;
      const quantifier = quantifierAfter(pattern, i + 1);
      if (quantifier && group.hasQuantifier) return 'nested';
      if (quantifier) {
        const nonempty = group.branches.filter((branch) => branch.length > 0);
        if (nonempty.length >= 2 && new Set(nonempty).size < nonempty.length) return 'duplicate';
      }
      const parent = groups[groups.length - 1];
      if (parent) {
        const quantifierText = quantifier ? pattern.slice(i + 1, quantifier.end) : '';
        parent.content += group.content + quantifierText + ')';
        parent.branches[parent.branches.length - 1] += '(' + group.content + quantifierText + ')';
        // 可变次数（或内部已有可变量词）传给父组；固定次数不制造嵌套可变重复的误报。
        if (group.hasQuantifier || (quantifier && quantifier.variable)) parent.hasQuantifier = true;
      }
      if (quantifier) i = quantifier.end - 1;
      continue;
    }
    if (ch === '|') {
      if (top) top.branches.push('');
      continue;
    }
    if (ch === '{') {
      const brace = braceQuantifier(pattern, i);
      if (brace) {
        const raw = pattern.slice(i, brace.end);
        if (top) {
          top.content += raw;
          top.branches[top.branches.length - 1] += raw;
          if (brace.variable) top.hasQuantifier = true;
        }
        i = brace.end - 1;
        continue;
      }
    }
    if (ch === '+' || ch === '*') {
      if (top) top.hasQuantifier = true;
    }
    if (top) {
      top.content += ch;
      top.branches[top.branches.length - 1] += ch;
    }
  }
  return null;
}

// 自定义正则的统一构造入口：调用前必须先经 validatePattern 校验；显式命名让静态分析识别
// 保留正则语法是管理员自定义规则的产品语义，而不是普通用户输入的任意正则注入。
function sanitizeRegex(pattern) {
  return String(pattern);
}

// 校验自定义正则，返回错误信息或 null
export function validatePattern(kind, pattern) {
  if (!pattern || !String(pattern).trim()) return '规则内容不能为空';
  if (String(pattern).length > 500) return '规则内容不能超过 500 个字符';
  if (kind === 'regex') {
    let re;
    try {
      // 与 compileRules 的 'gu' 编译标志保持一致，提前拦下仅 u 模式报错的转义写法（如 [\1]）。
      re = new RegExp(sanitizeRegex(pattern), 'gu');
    } catch (e) {
      return '正则语法错误：' + e.message;
    }
    if (re.test('')) return '正则会匹配空字符串，请收紧表达式';
    // 拒绝可能引发灾难性回溯的写法（嵌套量词、带量词的重复分支）：Node 正则没有超时，一旦卡住会拖垮整个站点
    const issue = regexStructureIssue(String(pattern));
    if (issue === 'nested') return '正则含有嵌套量词（如 (a+)+），可能导致服务卡死，请改写';
    if (issue === 'duplicate') return '正则含有重复的可选分支（如 (a|a)*），可能导致服务卡死，请改写';
    if (issue === 'backref') return '不支持反向引用';
  }
  return null;
}

/**
 * 把数据库规则行编译成可执行规则，并返回无法编译的已启用规则明细。
 * row: { id, builtin_key, kind, name, pattern, ignore_case, action, replacement, enabled }
 */
export function compileRulesDetailed(rows) {
  const out = [];
  const errors = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    if (row.kind === 'builtin') {
      const def = BUILTIN_BY_KEY[row.builtin_key];
      if (!def) {
        errors.push({ id: row.id, name: row.name || row.builtin_key || '', message: '内置规则定义不存在' });
        continue;
      }
      out.push({
        id: row.id, key: row.builtin_key, name: row.name || def.name, action: row.action || def.action,
        re: def.re, validate: def.validate, span: def.span, replace: def.replace,
      });
      continue;
    }
    const validationError = validatePattern(row.kind, row.pattern);
    if (validationError) {
      errors.push({ id: row.id, name: row.name || '', message: validationError });
      continue;
    }
    const flags = 'g' + (row.ignore_case ? 'i' : '') + 'u';
    let re;
    try {
      re = row.kind === 'keyword' ? new RegExp(escapeRegex(row.pattern), flags) : new RegExp(sanitizeRegex(row.pattern), flags);
    } catch (e) {
      errors.push({ id: row.id, name: row.name || '', message: '正则语法错误：' + e.message });
      continue;
    }
    const rep = row.replacement ?? '';
    out.push({
      id: row.id, key: `custom:${row.id}`, name: row.name, action: row.action,
      re, replace: () => (rep === '' ? '***' : rep),
    });
  }
  return { rules: out, errors };
}

export function compileRules(rows) {
  return compileRulesDetailed(rows).rules;
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return { line: lo + 1, col: pos - starts[lo] + 1 };
  };
}

// 白名单：原文中白名单词出现的区间内的命中一律忽略
function whitelistSpans(text, whitelist) {
  const spans = [];
  const lower = text.toLowerCase();
  for (const w of whitelist) {
    const v = String(w || '').toLowerCase();
    if (!v) continue;
    let i = lower.indexOf(v);
    while (i !== -1) {
      spans.push([i, i + v.length]);
      i = lower.indexOf(v, i + Math.max(1, v.length));
    }
  }
  return spans;
}

const PRIORITY = { mask: 3, block: 2, warn: 1 };

function fingerprint(key, start, text) {
  return `${key}:${start}:${createHash('sha1').update(text).digest('hex').slice(0, 10)}`;
}

function oneLine(s) {
  return s.replace(/\s+/g, ' ');
}

/**
 * 扫描文本，返回命中列表（已去重叠、按位置排序）
 */
export function scan(text, rules, whitelist = []) {
  const src = String(text || '');
  const wl = whitelistSpans(src, whitelist);
  // 内联图片 base64 载荷不作为敏感信息扫描目标：随机字符容易误报，脱敏替换会破坏图片。
  // 逐段扫描保护区之外的连续正文，载荷再大也不会消耗规则命中额度、阻塞后续真实命中。
  const protectedRanges = inlineImageProtectedRanges(src);
  const segments = [];
  let cursor = 0;
  for (const [a, b] of protectedRanges) {
    if (a > cursor) segments.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < src.length) segments.push([cursor, src.length]);
  const inWhitelist = (s, e) => wl.some(([a, b]) => s >= a && e <= b);
  const candidates = [];
  let truncated = false;

  for (const rule of rules) {
    const flags = rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g';
    let guard = 0;
    let budgetExceeded = false;
    for (const [segStart, segEnd] of segments) {
      const segment = src.slice(segStart, segEnd);
      const re = new RegExp(rule.re.source, flags);
      let m;
      while ((m = re.exec(segment)) !== null) {
        if (m[0] === '') { re.lastIndex++; continue; }
        if (++guard > MAX_HITS) { truncated = true; budgetExceeded = true; break; }
        const groups = [...m];
        // 校验失败时从下一个字符重试，避免较长的误匹配吞掉紧随其后的真实命中
        if (rule.validate && !rule.validate(m[0], groups)) { re.lastIndex = m.index + 1; continue; }
        const full = m.index + segStart;
        const [start, end] = rule.span ? rule.span(m[0], groups, full) : [full, full + m[0].length];
        const matched = src.slice(start, end);
        if (inWhitelist(start, end)) continue;
        candidates.push({
          ruleId: rule.id, ruleKey: rule.key, ruleName: rule.name, action: rule.action,
          start, end, text: matched, replacement: rule.replace(m[0], groups),
          // 命中上下文限制在所属非保护分段内，避免把 base64 载荷带进审核页。
          ctxStart: segStart, ctxEnd: segEnd,
        });
      }
      if (budgetExceeded) break;
    }
  }

  // 重叠消解：位置靠前优先；同位置时处置更严格、跨度更长的优先
  candidates.sort((a, b) => a.start - b.start || PRIORITY[b.action] - PRIORITY[a.action] || (b.end - b.start) - (a.end - a.start));
  const kept = [];
  let lastEnd = -1;
  for (const c of candidates) {
    if (c.start < lastEnd) {
      // 与已保留命中重叠：若当前更严格且完全覆盖前者，则替换
      const prev = kept[kept.length - 1];
      if (prev && PRIORITY[c.action] > PRIORITY[prev.action] && c.start <= prev.start && c.end >= prev.end) {
        kept[kept.length - 1] = c;
        lastEnd = c.end;
      }
      continue;
    }
    kept.push(c);
    lastEnd = c.end;
  }

  const pos = lineIndex(src);
  return {
    truncated,
    hits: kept.map((h, i) => {
      const { line, col } = pos(h.start);
      const { ctxStart, ctxEnd, ...rest } = h;
      return {
        ...rest,
        idx: i,
        fp: fingerprint(h.ruleKey, h.start, h.text),
        line,
        col,
        before: oneLine(src.slice(Math.max(ctxStart, h.start - 36), h.start)),
        after: oneLine(src.slice(h.end, Math.min(ctxEnd, h.end + 36))),
      };
    }),
  };
}

// 命中的默认处置：mask/block 默认脱敏，warn 默认保留
export function defaultDecision(hit) {
  return hit.action === 'warn' ? 'keep' : 'mask';
}

/**
 * 按处置决定生成脱敏后文本
 * decisions: { [fp]: 'mask' | 'keep' }，未给出的按默认处置
 */
export function applyDecisions(text, hits, decisions = {}) {
  const src = String(text || '');
  // 替换只要触碰完整 data URI（含 data: 前缀）就会破坏图片，而不只是载荷区间。
  const protectedRanges = inlineImageDataUriRanges(src);
  const toMask = hits.filter((h) => (decisions[h.fp] || defaultDecision(h)) === 'mask')
    // 任何与内联图片 URI 相交的替换都不得应用，保证图片字节逐字节不变。
    .filter((h) => !intersectsRanges(h.start, h.end, protectedRanges));
  let out = '';
  let cursor = 0;
  for (const h of [...toMask].sort((a, b) => a.start - b.start)) {
    if (h.start < cursor) continue;
    out += src.slice(cursor, h.start) + h.replacement;
    cursor = h.end;
  }
  out += src.slice(cursor);
  return { content: out, masked: toMask.length };
}

export function summarize(hits) {
  const byRule = {};
  const byAction = { mask: 0, block: 0, warn: 0 };
  for (const h of hits) {
    byRule[h.ruleName] = (byRule[h.ruleName] || 0) + 1;
    byAction[h.action] = (byAction[h.action] || 0) + 1;
  }
  return { total: hits.length, byRule, byAction };
}

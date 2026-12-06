// 原文 URL 规范化与公开 HTTPS 校验（科技资讯翻译解读的抓取与去重键）。
// 仅用于服务端：只放行公开 HTTPS、默认端口、无用户凭据、合法公网 FQDN；
// 规范化结果用于去重（移除 fragment、追踪参数，稳定排序查询参数与尾部斜杠）。
import { isIP } from 'node:net';

const MAX_URL_LENGTH = 2048;
const TRACKING_KEYS = /^(?:utm_.*|fbclid|gclid|dclid|msclkid|spm|yclid|mc_cid|mc_eid)$/i;
const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal', '.test', '.invalid', '.example', '.lan', '.home', '.arpa'];
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;

// 合法公网域名：拒绝 IP 字面量、单标签主机与保留/内部后缀；不做 DNS 解析（抓取侧按解析后 IP 再校验）。
export function isPublicHostname(host) {
  const name = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!name || name.length > 253 || isIP(name)) return false;
  if (BLOCKED_SUFFIXES.some((suffix) => name === suffix.slice(1) || name.endsWith(suffix))) return false;
  const labels = name.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => LABEL.test(label))) return false;
  return TLD.test(labels[labels.length - 1]);
}

function parseHttps(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if ((url.port || '443') !== '443') return null;
  if (!isPublicHostname(url.hostname)) return null;
  return url;
}

/** 规范化原文 URL；非法或非公开 HTTPS 返回空字符串。 */
export function normalizeSourceUrl(raw) {
  const url = parseHttps(raw);
  if (!url) return '';
  const params = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (!TRACKING_KEYS.test(key)) params.push([key, value]);
  }
  params.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  let path = url.pathname || '/';
  if (path.length > 1) path = path.replace(/\/+$/, '') || '/';
  const query = new URLSearchParams(params).toString();
  return `https://${url.hostname.toLowerCase()}${path}${query ? `?${query}` : ''}`;
}

/** 是否为可抓取的公开 HTTPS 地址（规范化通过即视为合法）。 */
export function isPublicHttpsUrl(raw) {
  return normalizeSourceUrl(raw) !== '';
}

/** 原文去 fragment 的抓取地址（保留查询参数原样），非法时返回空字符串。 */
export function sourceUrlForFetch(raw) {
  const url = parseHttps(raw);
  if (!url) return '';
  url.hash = '';
  return url.href;
}

function stripFrontMatter(lines) {
  if (lines.length < 2) return lines;
  if (!/^---\s*$/.test(lines[0])) return lines;
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line));
  return end > 0 ? lines.slice(end + 1) : lines;
}

/**
 * 从报告正文唯一识别原文出处：只看文首引用块或前 20 个非空行，
 * 仅当其中恰好出现一个可规范化公开 HTTPS URL 时返回该规范化 URL，否则返回空字符串。
 */
export function extractReportSourceUrl(markdown) {
  const text = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return '';
  const lines = stripFrontMatter(text.split('\n'));
  const head = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    // 代码块内的 URL 不作为文首出处候选
    if (/^\s*(```|~~~)/.test(line)) break;
    head.push(line);
    if (head.length >= 20) break;
  }
  const found = new Set();
  for (const line of head) {
    for (const match of line.matchAll(/https:\/\/[^\s<>"'`）)\]】]+/gi)) {
      const normalized = normalizeSourceUrl(match[0].replace(/[.,;:!?]+$/, ''));
      if (normalized) found.add(normalized);
    }
  }
  return found.size === 1 ? [...found][0] : '';
}

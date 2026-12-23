// 报告列表页 NEW / HOT 图片标识：仅依据报告自身字段实时判定，供前后台列表模板共用
import { html } from '../lib/html.js';

export const NEW_WINDOW_MS = 24 * 60 * 60 * 1000;

// 首次上架时间在当前服务器时间最近 24 小时内（0 <= now - published_at < 24h）
export function isNewReport(report, nowMs = Date.now()) {
  if (!report || report.status !== 'published') return false;
  if (typeof report.published_at !== 'string' || report.published_at.trim() === '') return false;
  const pubMs = Date.parse(report.published_at);
  if (!Number.isFinite(pubMs) || !Number.isFinite(nowMs)) return false;
  const diff = nowMs - pubMs;
  return diff >= 0 && diff < NEW_WINDOW_MS;
}

// 展示层二次兜底：仅已上架且 hot = 1 的报告显示 HOT
export function isHotReport(report) {
  return Boolean(report && report.status === 'published' && Number(report.hot) === 1);
}

// 固定顺序先 NEW 后 HOT；均不满足时不输出空容器节点
export function reportBadges(report, { assetVer = '1', nowMs = Date.now(), compact = false } = {}) {
  const badges = [];
  if (isNewReport(report, nowMs)) {
    badges.push(html`<img class="report-badge report-badge-new" src="/static/img/report-new.svg?v=${assetVer}" alt="新发布" width="46" height="18" decoding="async">`);
  }
  if (isHotReport(report)) {
    badges.push(html`<img class="report-badge report-badge-hot" src="/static/img/report-hot.svg?v=${assetVer}" alt="热门报告" width="46" height="18" decoding="async">`);
  }
  if (!badges.length) return '';
  return html`<span class="report-badges${compact ? ' is-compact' : ''}">${badges}</span>`;
}

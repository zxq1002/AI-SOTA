// 报告类型图标库：24×24 网格、1.6 线宽的描边图标，颜色跟随文字色（currentColor）
// “讨论组共识”图标沿用三角测定标志，三个测距圆使用品牌三色，随亮暗主题切换
import { raw } from '../lib/html.js';

export const CAT_ICONS = {
  consensus: {
    name: '三角测定',
    body: '<circle cx="12" cy="12" r="10.2"/><circle class="ci-claude" cx="12" cy="8.6" r="4.6"/><circle class="ci-codex" cx="9" cy="13.8" r="4.6"/><circle class="ci-agy" cx="15" cy="13.8" r="4.6"/><circle cx="12" cy="12" r=".9" fill="currentColor" stroke="none"/>',
  },
  research: {
    name: '文档与放大镜',
    body: '<path d="M6 3h8l4 4v6"/><path d="M14 3v4h4"/><path d="M6 3v18h6"/><circle cx="16" cy="17" r="3.2"/><path d="m18.4 19.4 2.6 2.6"/><path d="M9 9h4M9 12.5h3"/>',
  },
  interpret: {
    name: '对话气泡',
    body: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 4v-4A2.5 2.5 0 0 1 4 13.5z"/><path d="M8.5 8h7M8.5 11.5h4.5"/>',
  },
  document: {
    name: '文档',
    body: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 11h6M9 14.5h6M9 18h3.5"/>',
  },
  book: {
    name: '书籍',
    body: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H11v17H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M20 4.5A1.5 1.5 0 0 0 18.5 3H13v17h5.5a1.5 1.5 0 0 0 1.5-1.5z"/>',
  },
  chart: {
    name: '图表',
    body: '<path d="M4 3v18h17"/><path d="M8 16v-4M12 16V8M16 16v-6M20 16V6"/>',
  },
  lightbulb: {
    name: '灯泡',
    body: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>',
  },
  shield: {
    name: '盾牌',
    body: '<path d="M12 3 5 6v5.5c0 4.3 3 8 7 9.5 4-1.5 7-5.2 7-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  },
  review: {
    name: '复盘清单',
    body: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1"/><path d="m8.5 11 1.5 1.5 3-3M8.5 16.5h7"/>',
  },
  compass: {
    name: '指南针',
    body: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  },
  gear: {
    name: '齿轮',
    body: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v2.5M12 19v2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M2.5 12H5M19 12h2.5M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8"/>',
  },
  flask: {
    name: '实验',
    body: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3"/><path d="M7.5 15h9"/>',
  },
};

export const DEFAULT_ICON = 'document';

export function isIconKey(k) {
  return Object.prototype.hasOwnProperty.call(CAT_ICONS, k);
}

/**
 * @param {string} key 图标键，无效时用默认文档图标
 * @param {object} o { size, cls, title }
 */
export function catIcon(key, { size = 20, cls = '', title = '' } = {}) {
  const ic = CAT_ICONS[isIconKey(key) ? key : DEFAULT_ICON];
  const a11y = title ? `role="img" aria-label="${title.replace(/"/g, '&quot;')}"` : 'aria-hidden="true"';
  return raw(`<svg class="cat-ico${cls ? ' ' + cls : ''}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" ${a11y} focusable="false">${ic.body}</svg>`);
}

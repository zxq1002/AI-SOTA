// 极简 HTML 模板：插值默认转义，只有 raw() 包裹的内容原样输出

export class Raw {
  constructor(s) { this.s = String(s); }
  toString() { return this.s; }
}

export const raw = (s) => new Raw(s ?? '');

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

function renderValue(v) {
  if (v === null || v === undefined || v === false || v === true) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(renderValue).join('');
  return esc(v);
}

export function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += renderValue(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// 议题动态消息：短消息原样；长消息（超 120 字或含换行）折叠为首行预览，展开后按原始换行显示
const EVENT_INLINE_MAX = 120;
export function eventMessage(message) {
  const text = String(message ?? '');
  if (!text) return '';
  if (text.length <= EVENT_INLINE_MAX && !text.includes('\n')) return text;
  const firstLine = text.split('\n')[0].trim();
  const preview = firstLine.length > EVENT_INLINE_MAX ? `${firstLine.slice(0, EVENT_INLINE_MAX)}…` : firstLine;
  return html`${preview} <details class="evt-fold"><summary>展开全文（${text.length} 字）</summary><div class="evt-msg">${text}</div></details>`;
}

// 格式化日期（UTC ISO → 本地可读）；服务端统一按 Asia/Shanghai 展示
const fmtDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});
const fmtDateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

export function day(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return fmtDate.format(d).replace(/\//g, '-');
}

export function dateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return fmtDateTime.format(d).replace(/\//g, '-');
}

// 报告类型选择：差异化审稿口径（strategy / research / implementation），与 services/topics.js 的白名单一致
import { html, raw } from '../lib/html.js';
import { REPORT_TYPES, REPORT_TYPE_DEFAULT } from '../services/topics.js';

export function reportTypeField({ value }) {
  // 预填传入值；空值（未设置）与旧任务的 NULL 均显示默认尺度
  const v = Object.hasOwn(REPORT_TYPES, value) ? value : REPORT_TYPE_DEFAULT;
  return html`<div class="field">
    <label for="report-type">报告类型</label>
    <select id="report-type" name="reportType">${Object.entries(REPORT_TYPES).map(([key, label]) => html`<option value="${key}"${key === v ? raw(' selected') : ''}>${label}</option>`)}</select>
    <span class="hint">决定审稿与写作口径：务虚研讨重推荐方向、排序理由与适用边界；技术调研重对比口径、来源与验证边界；实施方案重依赖、步骤、验收与回退。留空按技术调研处理。</span>
  </div>`;
}

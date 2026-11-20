// 报告类型选择：差异化审稿口径（strategy / research / implementation），与 services/topics.js 的白名单一致
import { html, raw } from '../lib/html.js';
import { REPORT_TYPES, REPORT_TYPE_DEFAULT } from '../services/topics.js';

/**
 * @param {object} p
 * @param {string | null} p.value 当前值；未传、空串与 NULL 均按未设置处理
 *   （重提校验失败重渲染时，用户提交的「未设置」是空串，不能被当成已选 research 预填）
 * @param {boolean} [p.legacy] 旧议题（report_type 为 NULL）的审批与重提表单：提供「未设置」选项，
 *   提交空值沿用旧任务规约（不套用类型审稿尺度）；显式选择类型则为旧议题采用新尺度
 */
export function reportTypeField({ value, legacy = false }) {
  const unset = value === null || value === undefined || value === '';
  const v = !unset && Object.hasOwn(REPORT_TYPES, value) ? value : REPORT_TYPE_DEFAULT;
  return html`<div class="field">
    <label for="report-type">报告类型</label>
    <select id="report-type" name="reportType">
      ${legacy && unset ? html`<option value="" selected>未设置（沿用旧任务规约）</option>` : ''}
      ${Object.entries(REPORT_TYPES).map(([key, label]) => html`<option value="${key}"${key === v && !(legacy && unset) ? raw(' selected') : ''}>${label}</option>`)}
    </select>
    <span class="hint">决定审稿与写作口径：务虚研讨重推荐方向、排序理由与适用边界；技术调研重对比口径、来源与验证边界；实施方案重依赖、步骤、验收与回退。${legacy ? '旧议题保持「未设置」即沿用原有规约，不套用类型要求。' : '留空按技术调研处理。'}</span>
  </div>`;
}

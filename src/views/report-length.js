import { html, raw } from '../lib/html.js';
import { REPORT_BODY_MIN, REPORT_BODY_USER_MAX, validReportBodyMaxWords } from '../lib/report-length.js';

export function reportLengthField({ value, max = REPORT_BODY_USER_MAX, required = true, originalWords = null }) {
  const lower = originalWords !== null && value !== '' && Number(value) < originalWords;
  return html`<div class="field">
    <label for="report-body-max-words">报告正文最多字数</label>
    <input id="report-body-max-words" name="reportBodyMaxWords" type="number" min="${REPORT_BODY_MIN}" max="${max}" step="1" value="${value ?? ''}"${required ? raw(' required') : ''}${originalWords !== null ? raw(` data-report-length-original="${originalWords}"`) : ''} aria-describedby="report-length-hint${originalWords !== null ? ' report-length-warning' : ''}">
    <span class="hint" id="report-length-hint">上限可选 ${REPORT_BODY_MIN}～${max} 字，仅统计正文，不含附录；无需写满。中文逐字、英文及数字按词计，代码与图表源码不计。</span>
    ${originalWords !== null ? html`<p class="hint">本次送审原稿正文为 ${originalWords} 字。${!validReportBodyMaxWords(originalWords, max) ? '原稿字数超出可选范围，请明确选择合法上限后提交；不会自动截取为边界值。' : '默认以上述字数为上限，尽量保持原有篇幅。'}</p>
      <p class="flash warn" id="report-length-warning" role="status" data-report-length-warning${lower ? '' : raw(' hidden')}>当前上限小于原报告正文 ${originalWords} 字，再次审议将需要压缩正文，请确认符合预期。</p>` : ''}
  </div>`;
}

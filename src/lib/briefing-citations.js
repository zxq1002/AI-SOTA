// 仅识别会话内部引用包装，不按 turn 编号或整个 Unicode 私用区拦截，避免误伤技术内容。
import sanitizeHtml from 'sanitize-html';

const INTERNAL_CITATION = /\uE200(?:cite|filecite)(?=\uE202|\uE201|\s|$)/u;

function hasInternalCitation(value) {
  return typeof value === 'string' && (INTERNAL_CITATION.test(value) || INTERNAL_CITATION.test(
    sanitizeHtml(value, { allowedTags: [], allowedAttributes: {} }),
  ));
}

// 同时检查原始字段和实际渲染结果，覆盖 HTML 实体、内联标签或 Markdown 排版拼出的标记。
// 只返回字段名，不把引用编号或正文片段带入接口错误与日志。
export function internalCitationField(input, renderedHtml = '') {
  // 优先定位正文：由正文自动派生的摘要可能含同一个标记，不能误报为用户提交了脏摘要。
  if (hasInternalCitation(input.markdown) || hasInternalCitation(renderedHtml)) return 'markdown';
  const fields = [
    ['title', input.title], ['summary', input.summary], ['model', input.model],
    ...(input.tags || []).map((value) => ['tags', value]),
    ...(input.sources || []).flatMap((source) => [['sources.title', source.title], ['sources.url', source.url]]),
  ];
  for (const [field, value] of fields) if (hasInternalCitation(value)) return field;
  return '';
}

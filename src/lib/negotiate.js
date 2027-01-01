// 解析 Accept 范围（最多 32 段），沿用 RFC 9110 权重规则。
function parseAcceptRanges(accept) {
  return String(accept || '').split(',').slice(0, 32).map((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(';').map((s) => s.trim());
    // qvalue 只接受 0–1、至多三位小数（RFC 9110 §12.4.2）；写了 q 但格式非法的范围按 0 处理
    const q = params.find((p) => p.startsWith('q='));
    const weight = q === undefined ? 1 : /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q.slice(2)) ? Number(q.slice(2)) : 0;
    return { type, q: weight };
  }).filter((r) => r.type);
}

function prefersType(accept, target) {
  const ranges = parseAcceptRanges(accept);
  const wanted = ranges.find((r) => r.type === target);
  if (!wanted || wanted.q <= 0) return false;
  const html = ranges.find((r) => r.type === 'text/html') || ranges.find((r) => r.type === 'text/*') || ranges.find((r) => r.type === '*/*');
  return wanted.q >= (html ? html.q : 0);
}

// 内容协商：AI 代理以 Accept: text/markdown 请求时返回 Markdown，浏览器与未明确要求的客户端仍得到 HTML。
//
// 只有 Accept 中显式列出 text/markdown（q > 0），且其权重不低于 HTML 时才选 Markdown；
// HTML 的权重取 text/html、text/* 与 */* 中最具体的一项（RFC 9110 §12.5.1），未列出时为 0。
// 仅凭 */* 或 text/* 不会得到 Markdown，避免改变现有客户端的行为。
export function prefersMarkdown(accept) {
  return prefersType(accept, 'text/markdown');
}

// 后台异步提交协商：仅当 Accept 显式列出 application/json（q > 0）且不低于 HTML 偏好时返回 JSON；
// 浏览器默认导航与空 Accept 不会命中，保证原生表单提交仍走 303 + 作用域 Flash 回退。
export function prefersJson(accept) {
  return prefersType(accept, 'application/json');
}

// RFC 8187 扩展参数值：attr-char 之外的字符一律百分号编码。encodeURIComponent 保留的 ' ( ) * 不属于 attr-char，
// 其中单引号还是字符集与语言标签的分隔符，须补充编码
const extValue = (s) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// Link 响应头（RFC 8288）：多个链接以逗号合并为一个头
export function linkHeader(links) {
  return links.filter(Boolean).map(({ href, rel, type, title }) => {
    const attrs = [`rel="${rel}"`, type ? `type="${type}"` : '', title ? `title*=UTF-8''${extValue(title)}` : ''].filter(Boolean);
    return `<${href}>; ${attrs.join('; ')}`;
  }).join(', ');
}

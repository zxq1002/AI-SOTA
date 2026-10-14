// 内容协商：AI 代理以 Accept: text/markdown 请求时返回 Markdown，浏览器与未明确要求的客户端仍得到 HTML。
//
// 只有 Accept 中显式列出 text/markdown（q > 0），且其权重不低于 HTML 时才选 Markdown；
// HTML 的权重取 text/html、text/* 与 */* 中最具体的一项（RFC 9110 §12.5.1），未列出时为 0。
// 仅凭 */* 或 text/* 不会得到 Markdown，避免改变现有客户端的行为。
export function prefersMarkdown(accept) {
  const ranges = String(accept || '').split(',').slice(0, 32).map((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(';').map((s) => s.trim());
    // qvalue 只接受 0–1、至多三位小数（RFC 9110 §12.4.2）；写了 q 但格式非法的范围按 0 处理
    const q = params.find((p) => p.startsWith('q='));
    const weight = q === undefined ? 1 : /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(q.slice(2)) ? Number(q.slice(2)) : 0;
    return { type, q: weight };
  }).filter((r) => r.type);
  const md = ranges.find((r) => r.type === 'text/markdown');
  if (!md || md.q <= 0) return false;
  const html = ranges.find((r) => r.type === 'text/html') || ranges.find((r) => r.type === 'text/*') || ranges.find((r) => r.type === '*/*');
  return md.q >= (html ? html.q : 0);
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

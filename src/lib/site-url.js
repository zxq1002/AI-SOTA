// 邮件只使用显式配置的站点源地址，不接受请求 Host 或历史议题字段。
export function trustedSiteOrigin(publicUrl) {
  if (typeof publicUrl !== 'string' || !publicUrl.trim()) return '';
  try {
    const url = new URL(publicUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch { return ''; }
}

// HTML 与下载表示共用规范地址规则：路径由页面生成，不使用请求 Host。
export function canonicalUrl(publicUrl, path) {
  const origin = trustedSiteOrigin(publicUrl);
  return origin && path ? `${origin}${path}` : '';
}

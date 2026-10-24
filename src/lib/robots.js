// robots.txt：爬取规则、内容信号（Content Signals）与 sitemap 引用
//
// 内容信号按 Content Signals Policy（https://contentsignals.org/）声明本站对内容用途的偏好：
// 允许建立搜索索引（search）与 AI 实时读取引用（ai-input，如检索增强生成、AI 搜索回答），不允许用于训练或微调模型（ai-train）。
// 信号只表达偏好与权利保留，不构成技术限制；未声明的用途按政策视为既不授予也不限制，因此三项均显式声明。
export const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=no';

// 政策正文按原文以注释放在文件开头（与 contentsignals.org 生成的 robots.txt 一致），爬虫解析规则时忽略注释
const POLICY = [
  'As a condition of accessing this website, you agree to abide by the following content signals:',
  '(a) If a content-signal = yes, you may collect content for the corresponding use.',
  '(b) If a content-signal = no, you may not collect content for the corresponding use.',
  '(c) If the website operator does not include a content signal for a corresponding use, the website operator neither grants nor restricts permission via content signal with respect to the corresponding use.',
  '',
  'The content signals and their meanings are:',
  '',
  "search: building a search index and providing search results (e.g., returning hyperlinks and short excerpts from your website's contents). Search does not include providing AI-generated search summaries.",
  'ai-input: inputting content into one or more AI models (e.g., retrieval augmented generation, grounding, or other real-time taking of content for generative AI search answers).',
  'ai-train: training or fine-tuning AI models.',
  '',
  'ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN UNION DIRECTIVE 2019/790 ON COPYRIGHT AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.',
];

/**
 * @param {{ origin?: string }} opts origin 为显式配置的站点源地址；为空时不输出 Sitemap 行
 */
export function robotsTxt({ origin } = {}) {
  return [
    ...POLICY.map((l) => (l ? `# ${l}` : '#')),
    '',
    'User-agent: *',
    `Content-Signal: ${CONTENT_SIGNAL}`,
    'Disallow: /admin',
    'Disallow: /api',
    'Disallow: /internal',
    'Disallow: /topics/',
    'Disallow: /mcp/',
    'Disallow: /briefings-api/',
    'Disallow: /oauth/',
    // 订阅验证码页与退订页的地址含订阅标识或令牌
    'Disallow: /subscribe/',
    'Disallow: /unsubscribe/',
    ...(origin ? ['', `Sitemap: ${origin}/sitemap.xml`] : []),
    '',
  ].join('\n');
}

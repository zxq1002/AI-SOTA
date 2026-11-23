// 报告发布 MCP 的工具注册表与工具定义（决策 4：服务通用、工具按分类注册）。
// 本表是代码配置而非后台动态数据：后台新增的分类没有对应规约模块与工具，不出现 MCP 发布通道
// （「有规约才有发布通道」的编译期保证）。未来扩散 = 注册表加条目 + 该分类规约模块 + 新工具，
// 内核与既有客户端零改动。
export const REPORT_MCP_TOOL_REGISTRY = [
  // v1 仅报告解读：规约与发布工具按分类成对注册
  { category: 'interpretation', spec: 'report-format-spec', tools: ['get_interpretation_format_spec', 'publish_interpretation_report'] },
  // 跨分类的通用工具不归属任何分类条目
  { category: null, tools: ['get_report_status'] },
];

export const REPORT_MCP_TOOL_SCOPES = {
  get_interpretation_format_spec: 'reports:read',
  publish_interpretation_report: 'reports:publish',
  get_report_status: 'reports:read',
};

const str = (maxLength) => ({ type: 'string', maxLength });
const failureSchema = {
  type: 'object',
  required: ['ok', 'error'],
  properties: {
    ok: { const: false },
    error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' } } },
  },
};
// 输出不禁止额外字段：MCP 客户端会缓存连接时取得的工具定义，回执新增字段对旧客户端保持兼容；
// 实际输出由执行层按白名单构造。
const resultSchema = (properties) => ({ type: 'object', properties, anyOf: [{ type: 'object' }, failureSchema] });

export const REPORT_MCP_TOOLS = [
  {
    name: 'get_interpretation_format_spec',
    title: '查询报告解读格式规约',
    description:
      'Read the deployed interpretation-report format specification (bilingual en/zh fence pairs, bold rules, template, self-check list) before writing the Markdown. The spec always matches the site version. Run the machine rules and checklist before publishing.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: resultSchema({
      category: { const: 'interpretation' },
      spec_version: { type: 'string' },
      digest: { type: 'string' },
      spec_markdown: { type: 'string' },
      machine_rules: { type: 'object' },
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'publish_interpretation_report',
    title: '发布报告解读',
    description:
      'Publish one interpretation-category report from Markdown. When the site switch is on and the sensitive scan is clean, the report publishes immediately; scan hits or an explicit draft=true route it to administrator review. A slug that matches an existing report only updates that report when it is an interpretation report and not private; an omitted slug always creates a new report. Identical content from the same client while its draft is pending returns the original receipt. The receipt carries a non-blocking format_check of en/zh fence pairing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: {
        content: { ...str(1024 * 1024), minLength: 1, description: 'Nonempty Markdown, at most 1 MiB of UTF-8.' },
        filename: { ...str(200), minLength: 1 },
        slug: { ...str(200), minLength: 1, description: 'Optional existing report slug; becomes a new version of that report.' },
        title: { ...str(200), minLength: 1 },
        tags: { type: 'array', maxItems: 10, items: { ...str(24), minLength: 1 } },
        note: { ...str(200), minLength: 1 },
        notify: { type: 'boolean', description: 'Notify subscribers for this version, default true.' },
        draft: { type: 'boolean', description: 'Explicitly send to administrator review regardless of the site switch.' },
      },
    },
    outputSchema: resultSchema({
      status: { type: 'string' },
      report_id: { type: 'integer' },
      slug: { type: 'string' },
      title: { type: 'string' },
      published: { type: 'boolean' },
      version: { type: 'object' },
      url: { type: 'string' },
      scan_summary: { type: 'object' },
      format_check: { type: 'object' },
      draft_id: { type: 'string' },
      review_url: { type: 'string' },
      mcp_reason: { type: 'string' },
      duplicate: { type: 'boolean' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_report_status',
    title: '查询报告发布状态',
    description:
      'Read publication status metadata (no body content). Pass report (a slug or numeric id) for public published reports only - private or unpublished reports return not_found. Pass draft_id for a pending MCP draft or its terminal outcome; only drafts this client submitted are visible (published / unpublished / discarded).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // 发布回执返回整型 report_id；字符串（slug 或数字串）与整数都接受
        report: { anyOf: [{ type: 'integer', minimum: 1 }, { ...str(256), minLength: 1 }] },
        draft_id: { ...str(64), minLength: 1 },
      },
    },
    outputSchema: resultSchema({
      report_id: { type: 'integer' },
      slug: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string' },
      visibility: { type: 'string' },
      current_version: { type: 'object' },
      url: { type: 'string' },
      pending_draft: { type: 'object' },
      draft: { type: 'object' },
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// 报告解读（interpretation 分类）发布的格式规约内嵌副本：生产镜像不含 docs/，
// MCP 工具 get_interpretation_format_spec 经本模块返回当前部署版本的规约全文与机器可读要点，
// 保证生成端与站点永远同版（R1）。正文与 docs/report-bilingual-format.md 逐字一致，由
// test/report-publish-guards.test.js 的同步测试守护；规约更新须同时改两处。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const body = readFileSync(new URL('./report-format-spec.md', import.meta.url), 'utf8');

export const REPORT_FORMAT_SPEC_MARKDOWN = body.replace(/\r\n/g, '\n');
export const REPORT_FORMAT_SPEC_DIGEST = createHash('sha256').update(REPORT_FORMAT_SPEC_MARKDOWN, 'utf8').digest('hex');

// 供生成端发布前程序化自检（R2）：与服务端 format_check 的围栏配对统计口径一致
export const REPORT_FORMAT_MACHINE_RULES = {
  category: 'interpretation',
  fence_pairs: '成对 ```en 围栏紧跟 ```zh 围栏（中间只允许空行）；数量相等且严格交替，不成对时降级为普通代码块',
  bold_flanking: '加粗收尾 ** 后须为全角标点或空格；**…（English）**汉字 建议改为 **中文**（English）',
  version_bump: '重发同一报告时 front matter/文首版本号升一位（如 v1.0 → v1.1）',
  tags: 'front matter 带 2～4 个领域标签',
  checklist: [
    'en/zh 围栏配对完整且严格交替',
    '两侧结构对齐（同级标题、同数量列表项、表格行列对应）',
    '块内标题用 ###/####（不进页面目录），章节 ## 写在块外',
    '无交互 HTML（button/onclick/script/内联样式会被过滤）',
    '块内不用脚注与引用式链接，改行内链接与行内括注',
    '重发时版本号已升位',
  ],
};

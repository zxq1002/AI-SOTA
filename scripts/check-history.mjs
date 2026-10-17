// 部署前核对：按站点地址拉取全部公开报告原文，列出前台将隐藏的版本与更新历史章节
// 用法：node scripts/check-history.mjs https://站点地址      （仅公开报告；私密、未上架报告请在部署后用 node src/tasks.js history-check）
//       node scripts/check-history.mjs 报告1.md 报告2.md      （本地文件）
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { formatAudit } from '../src/lib/history-audit.js';
import { extractMeta } from '../src/lib/meta.js';

const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法：node scripts/check-history.mjs <站点地址 | Markdown 文件…>');
  process.exit(2);
}
const items = [];
if (/^https?:\/\//.test(args[0])) {
  const base = args[0].replace(/\/+$/, '');
  const get = async (url) => {
    const res = await fetch(url, { headers: { accept: 'text/markdown' } });
    if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
    return res.text();
  };
  const index = await get(`${base}/`);
  // 首页 Markdown 列出全部公开报告：- [标题](地址) 与“Markdown 原文：…/raw.md”
  const entries = [...index.matchAll(/^- \[(.+?)\]\((\S+?)\)\n(?:  - .*\n)*?  - Markdown 原文：(\S+)$/gm)];
  if (!entries.length) throw new Error('首页未列出报告，请确认站点地址与版本（需 v1.16.0 起的 Markdown 内容协商）');
  for (const [, title, , raw] of entries) {
    const url = raw.startsWith('http') ? raw : base + raw;
    items.push({ title: title.replace(/\\([\\[\]])/g, '$1'), content: await get(url) });
  }
} else {
  for (const f of args) {
    const content = readFileSync(f, 'utf8');
    items.push({ title: extractMeta(content, basename(f)).title, content, note: basename(f) });
  }
}
console.log(formatAudit(items));

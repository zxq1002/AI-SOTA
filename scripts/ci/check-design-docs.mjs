#!/usr/bin/env node
/**
 * Design PR 方案文档专项检查。
 *
 * check-pre-merge.mjs 只扫描 docs/ 顶层，本脚本补齐 docs/plans/*.md 的盲区：
 * - 头部版本与 package.json 一致；
 * - 头部日期与 CHANGELOG.md 最新条目一致；
 * - 不含 TODO/TBD/XXXX 等未闭合占位符；
 * - 文件名必须是 issue-<N>-<slug>.md。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.GITHUB_WORKSPACE || process.cwd();
const HEADER_RE = /^>\s*版本 v(\d+\.\d+\.\d+) · 更新日期 (\d{4}-\d{2}-\d{2})/m;
const PLACEHOLDERS = [
  { re: /TODO\s*[:：]\s*(?:待更新|待补充|待完善|待定)/i, name: '未填写的 TODO 占位符' },
  { re: /\b(?:TBD|XXXX)\b/, name: '未确定的临时占位标记 (TBD/XXXX)' },
  { re: /\{\{[A-Z0-9_]+\}\}/, name: '未替换的模板占位符' },
];

export function projectVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
}

export function changelogDate() {
  const text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  const latest = [...text.matchAll(/^\| (v\d+\.\d+\.\d+) \| (\d{4}-\d{2}-\d{2}) \|/gm)][0];
  if (!latest) throw new Error('CHANGELOG.md 未找到最新版本条目');
  return latest[2];
}

export function checkDesignDoc(file, text, { version, date } = {}) {
  const errors = [];
  if (!/^docs\/plans\/issue-\d+-[^/]+\.md$/.test(file)) {
    errors.push(`${file}：方案文档必须命名为 docs/plans/issue-<N>-<slug>.md`);
  }
  if (!text.trim()) errors.push(`${file}：文件为空`);
  if (text.length > 200 * 1024) errors.push(`${file}：文件超过 200KB`);
  const head = text.split('\n').slice(0, 10).join('\n');
  const match = head.match(HEADER_RE);
  if (!match) {
    errors.push(`${file}：前 10 行缺少「> 版本 vX.Y.Z · 更新日期 YYYY-MM-DD」头部声明`);
  } else {
    if (version && match[1] !== version) errors.push(`${file}：头部版本 ${match[1]} 与 package.json ${version} 不一致`);
    if (date && match[2] !== date) errors.push(`${file}：头部日期 ${match[2]} 与 CHANGELOG 最新日期 ${date} 不一致`);
  }
  if (!text.split('\n')[0].startsWith('# ')) errors.push(`${file}：首行必须是 Markdown 一级标题`);
  for (const { re, name } of PLACEHOLDERS) {
    const hit = text.match(re);
    if (hit) {
      const line = text.slice(0, hit.index).split('\n').length;
      errors.push(`${file}:${line}：存在${name}`);
    }
  }
  return errors;
}

export function checkFiles(files) {
  const plans = files.filter((file) => /^docs\/plans\/.*\.md$/.test(file));
  if (!plans.length) return { checked: 0, errors: [] };
  const version = projectVersion();
  const date = changelogDate();
  const errors = [];
  for (const file of plans) {
    const full = join(ROOT, file);
    if (!existsSync(full)) {
      errors.push(`${file}：文件不存在`);
      continue;
    }
    errors.push(...checkDesignDoc(file, readFileSync(full, 'utf8'), { version, date }));
  }
  return { checked: plans.length, errors };
}

function main() {
  const args = process.argv.slice(2);
  const fromIndex = args.indexOf('--files-from');
  let files;
  if (fromIndex >= 0) {
    const listFile = args[fromIndex + 1];
    if (!listFile) {
      console.error('--files-from 缺少文件路径');
      process.exitCode = 1;
      return;
    }
    files = readFileSync(listFile, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } else {
    files = args.filter((arg) => !arg.startsWith('--'));
  }
  if (!files.length) {
    console.log('未指定方案文档，跳过');
    return;
  }
  const { checked, errors } = checkFiles(files);
  if (errors.length) {
    console.error('Design PR 方案文档检查未通过：');
    for (const error of errors) console.error(`  ✗ ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Design PR 方案文档检查通过（${checked} 篇）`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();

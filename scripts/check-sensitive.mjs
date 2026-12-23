#!/usr/bin/env node
// 提交前敏感信息检查
//   node scripts/check-sensitive.mjs --staged   检查暂存区（pre-commit 钩子使用）
//   node scripts/check-sensitive.mjs --all      检查全部已跟踪文件（pre-push 钩子与 npm run check:sensitive 使用）
// 拦截三类内容：不允许入库的路径与文件类型、真实凭据、本地敏感词
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILTIN_RULES } from '../src/lib/rules-builtin.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv.includes('--all') ? 'all' : 'staged';
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// 1. 不允许入库的路径与类型
export const FORBIDDEN = [
  [/^(data|backups|reports)\//, '数据、备份或报告目录'],
  [/\.(db|db-wal|db-shm|sqlite3?)$/i, '数据库文件'],
  [/(^|\/)\.env(\..+)?$/, '环境变量文件'],
  [/(^|\/)(deploy\.env|\.deploy\.env)$/, '部署配置'],
  [/(^|\/)site\.local\.json$/, '本地配置（敏感关键词）'],
  [/(^|\/)\.sensitive-words$/, '本地敏感词表'],
  [/(^|\/)\.api-key\..+$/, '本地 API 密钥文件'],
  [/\.(pem|key|p12|pfx)$/i, '私钥或证书'],
  [/(^|\/)id_(rsa|ed25519)/, 'SSH 私钥'],
  [/\.(html?|pdf|docx?|pptx|xlsx)$/i, '报告类文件'],
];
// 项目文档：根目录 README、CHANGELOG，docs/ 下一层的文档，设计方案与流水线提示词，字体许可说明；
// 其他 Markdown 视为报告文件。例外：src/content/report-format-spec.md 为随镜像部署的格式规约副本
// （与 .gitignore 的放行规则保持一致）。
const MD_ALLOWED = new Set(['README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'public/fonts/README.md', 'src/content/report-format-spec.md']);
export const isProjectDoc = (f) => MD_ALLOWED.has(f)
  || /^docs\/[^/]+\.md$/.test(f)
  || /^docs\/plans\/[^/]+\.md$/.test(f)
  || /^\.github\/prompts\/[^/]+\.md$/.test(f);

// 2. 真实凭据：复用站点的内置规则；test/ 下是构造样例，不查这一类
const SECRET_KEYS = ['private_key', 'cloud_access_key', 'vcs_token', 'llm_api_key', 'slack_token', 'jwt', 'url_credential'];
const SECRET_RULES = BUILTIN_RULES.filter((r) => SECRET_KEYS.includes(r.key));
const SECRET_ALLOW = ['AKIAIOSFODNN7EXAMPLE'];

// 3. 本地敏感词：site.local.json 中的关键词 + .sensitive-words（每行一个，# 开头为注释）
function loadWords() {
  const words = new Set();
  for (const p of ['deploy/site.local.json', 'site.local.json']) {
    const f = join(ROOT, p);
    if (!existsSync(f)) continue;
    try {
      const cfg = JSON.parse(readFileSync(f, 'utf8'));
      for (const k of cfg.keywordRules || []) if (k.pattern) words.add(String(k.pattern));
    } catch { /* 格式错误时忽略 */ }
  }
  const sw = join(ROOT, '.sensitive-words');
  if (existsSync(sw)) {
    for (const line of readFileSync(sw, 'utf8').split(/\r?\n/)) {
      const w = line.trim();
      if (w && !w.startsWith('#')) words.add(w);
    }
  }
  return [...words];
}

// 排除 40 位十六进制 Git 提交哈希与 88 位 Base64 SRI sha512 完整性哈希，
// 避免短 ASCII 敏感词在随机摘要中偶发误报；SECRET_RULES 仍检查原文。
export function maskOpaqueHashesForWordScan(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{40}\b/g, ' '.repeat(40))
    .replace(/\bsha512-[a-z0-9+/]{86}==/g, (m) => ' '.repeat(m.length));
}

function main() {
  const files = (mode === 'staged'
    ? git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z')
    : git('ls-files', '-z')).split('\0').filter(Boolean);
  const read = (f) => (mode === 'staged' ? git('show', `:${f}`) : readFileSync(join(ROOT, f), 'utf8'));
  const words = loadWords();
  const problems = [];

  const mask = (s) => (s.length <= 4 ? '*'.repeat(s.length) : s.slice(0, 2) + '*'.repeat(Math.min(8, s.length - 4)) + s.slice(-2));
  const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

  for (const f of files) {
    const hit = FORBIDDEN.find(([re]) => re.test(f));
    if (hit) { problems.push(`${f}：${hit[1]}不允许入库`); continue; }
    if (/\.md$/i.test(f) && !isProjectDoc(f)) { problems.push(`${f}：项目文档以外的 Markdown 视为报告文件，不允许入库`); continue; }
    if (/\.(ttf|otf|woff2?|png|jpe?g|gif|ico|webp)$/i.test(f)) continue;
    let text;
    try { text = read(f); } catch { continue; }
    if (text.includes('\0')) continue;
    if (!f.startsWith('test/')) {
      for (const rule of SECRET_RULES) {
        const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
        let m;
        while ((m = re.exec(text)) !== null) {
          if (rule.validate && !rule.validate(m[0], [...m])) continue;
          if (SECRET_ALLOW.some((a) => m[0].includes(a))) continue;
          problems.push(`${f}:${lineOf(text, m.index)}：疑似${rule.name}（${mask(m[0])}）`);
        }
      }
    }
    const wordText = maskOpaqueHashesForWordScan(text);
    for (const w of words) {
      const i = wordText.indexOf(w.toLowerCase());
      if (i >= 0) problems.push(`${f}:${lineOf(text, i)}：含本地敏感词“${mask(w)}”`);
    }
  }

  if (problems.length) {
    console.error(`敏感信息检查未通过（${mode === 'staged' ? '暂存区' : '全部已跟踪文件'}，${problems.length} 处）：`);
    for (const p of problems.slice(0, 50)) console.error('  ' + p);
    if (problems.length > 50) console.error(`  …另有 ${problems.length - 50} 处`);
    console.error('请移除上述内容后再提交；报告、敏感词与环境配置应放在本地配置或服务器上，见 docs/security.md 第 3 节。');
    process.exit(1);
  }
  console.log(`敏感信息检查通过（${files.length} 个文件，本地敏感词 ${words.length} 个）`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();

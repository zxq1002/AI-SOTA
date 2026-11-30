#!/usr/bin/env node
// 报告发布命令行工具（零依赖，Node.js ≥ 18）
// 用法见 printHelp()
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';

const CONFIG_PATH = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ai-report-site', 'config.json');
// 本地报告目录只从个人配置文件读取（不写进代码），格式：
// "sources": [{ "path": "~/报告目录", "depth": 1, "category": "external" }]
const DEFAULT_SOURCES = [];
// 讨论过程文件，不作为报告
const PROCESS_FILE_RE = /^(prompt|context|synthesis|task|state|summary|deliverable|run-round|README)|council-r\d|review-r\d|\.rendered\.md$|审阅意见|复审意见|审查意见|核验结论|核对意见|收口意见|处置矩阵|确认意见|复核确认/i;

const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c('1'), dim = c('2'), red = c('31'), green = c('32'), yellow = c('33'), cyan = c('36');

function expand(p) {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
}

function loadConfig() {
  let cfg = {};
  if (existsSync(CONFIG_PATH)) {
    try { cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { /* 忽略损坏的配置 */ }
  }
  return {
    url: (process.env.REPORT_SITE_URL || cfg.url || '').replace(/\/+$/, ''),
    token: process.env.REPORT_SITE_TOKEN || cfg.token || '',
    sources: cfg.sources || DEFAULT_SOURCES,
    raw: cfg,
  };
}

function saveConfig(cfg) {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
  chmodSync(CONFIG_PATH, 0o600);
}

// 与服务端一致：文件名去掉版本后缀作为归并键
const FILE_VERSION_RE = /[-_ ]?v(\d+(?:[._]\d+)*)(?:[-_][A-Za-z0-9_.-]*)?$/i;
function stripExt(name) { return basename(name).replace(/\.(md|markdown|txt)$/i, ''); }
function sourceKey(name) {
  const base = stripExt(name).normalize('NFC').trim();
  return base.replace(FILE_VERSION_RE, '').replace(/[-_ ]+$/, '').trim() || base;
}
function versionOf(name) {
  const m = stripExt(name).match(FILE_VERSION_RE);
  return m ? m[1].replace(/_/g, '.') : '';
}
function cmpVersion(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
function normalize(text) {
  return text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
}
function sha256(s) { return createHash('sha256').update(s).digest('hex'); }

// 按配置的 sources 推断分类：文件位于哪个目录下就用该目录的 category
function inferCategory(file, sources) {
  const abs = resolve(file);
  for (const s of sources) if (s.category && abs.startsWith(resolve(expand(s.path)))) return s.category;
  return undefined;
}

let warnedHttp = false;
// 非本机地址使用明文 HTTP 时提醒：令牌会以明文传输
function warnPlainHttp(url) {
  if (warnedHttp) return;
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
      warnedHttp = true;
      console.error(yellow(`注意：${u.host} 使用明文 HTTP，发布令牌与报告内容可能被截获，建议改用 HTTPS`));
    }
  } catch { /* 地址格式错误由 fetch 报告 */ }
}

async function api(cfg, method, path, body) {
  if (!cfg.url || !cfg.token) {
    throw new Error(`尚未配置站点地址或令牌，请先运行：publish.sh login <站点地址> <令牌>`);
  }
  warnPlainHttp(cfg.url);
  let res;
  try {
    res = await fetch(cfg.url + path, {
      method,
      headers: { Authorization: `Bearer ${cfg.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`无法连接 ${cfg.url}：${e.cause ? e.cause.code || e.cause.message : e.message}`);
  }
  let data = {};
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (!res.ok && res.status !== 202) throw new Error(`${res.status} ${data.error || res.statusText}`);
  return { status: res.status, data };
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { opts._.push(a); continue; }
    const [k, v] = a.slice(2).split('=');
    const flags = ['draft', 'no-publish', 'no-notify', 'private', 'new', 'yes', 'all', 'help', 'json', 'group-primary'];
    if (flags.includes(k)) opts[k] = true;
    else opts[k] = v !== undefined ? v : argv[++i];
  }
  return opts;
}

function printHits(hits, summary) {
  if (!summary || !summary.total) return;
  const parts = [];
  if (summary.byAction.mask) parts.push(green(`自动脱敏 ${summary.byAction.mask}`));
  if (summary.byAction.block) parts.push(red(`人工确认 ${summary.byAction.block}`));
  if (summary.byAction.warn) parts.push(yellow(`仅提示 ${summary.byAction.warn}`));
  console.log(`  敏感信息：${parts.join('，')}`);
  for (const h of hits.slice(0, 12)) {
    const color = h.action === 'block' ? red : h.action === 'warn' ? yellow : green;
    const text = h.text.length > 40 ? h.text.slice(0, 40) + '…' : h.text;
    console.log(dim(`    第 ${h.line} 行  `) + color(h.rule) + dim(`  ${text}`));
  }
  if (hits.length > 12) console.log(dim(`    …另有 ${hits.length - 12} 处`));
}

async function publishFile(cfg, file, opts) {
  const abs = resolve(expand(file));
  if (!existsSync(abs)) throw new Error(`文件不存在：${file}`);
  if (!/\.(md|markdown)$/i.test(abs)) throw new Error(`只支持 Markdown 文件：${file}`);
  const content = normalize(readFileSync(abs, 'utf8'));
  const body = {
    filename: basename(abs),
    content,
    category: opts.category || inferCategory(abs, cfg.sources),
    tags: opts.tags,
    slug: opts.slug,
    note: opts.note,
    draft: !!opts.draft,
    publish: !opts['no-publish'],
    // 只在指定 --no-notify 时发送，未指定时站点默认通知订阅者
    notify: opts['no-notify'] ? false : undefined,
    visibility: opts.private ? 'private' : undefined,
    target: opts.new ? 'new' : undefined,
    group: opts.group,
    groupOrder: opts['group-order'] ? Number(opts['group-order']) : undefined,
    groupPrimary: opts['group-primary'] ? true : undefined,
  };
  const { status, data } = await api(cfg, 'POST', '/api/v1/publish', body);
  console.log(bold(basename(abs)));
  if (status === 202) {
    console.log(yellow(`  已转入待审核${data.reason === 'needs-review' ? '：存在须人工确认的敏感信息' : ''}`));
    printHits(data.hits || [], data.summary);
    console.log(`  请在后台审核：${cyan(data.reviewUrl)}`);
    return { pending: true };
  }
  const verb = { created: '已创建', updated: '已更新', unchanged: '内容未变化' }[data.status];
  console.log(green(`  ${verb}`) + `  ${data.title}  ${data.label || ''} r${data.seq}  ${data.published ? green('已上架') : yellow('未上架')}`);
  if (data.masked) console.log(`  已脱敏 ${data.masked} 处`);
  printHits(data.hits || [], data.summary);
  console.log(`  ${cyan(data.url)}`);
  if (data.shortUrl) console.log(`  短链接 ${cyan(data.shortUrl)}`);
  return { ok: true };
}

// 收集本地报告：同一归并键只保留版本号最高的文件
function collectLocal(sources, onlyDirs) {
  const list = onlyDirs && onlyDirs.length ? onlyDirs.map((p) => ({ path: p, depth: 1 })) : sources;
  const files = [];
  const walk = (dir, depth, category) => {
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth > 1) walk(p, depth - 1, category); continue; }
      if (!/\.md$/i.test(name) || PROCESS_FILE_RE.test(name)) continue;
      files.push({ path: p, name, key: sourceKey(name), ver: versionOf(name), mtime: st.mtimeMs, category });
    }
  };
  for (const s of list) walk(resolve(expand(s.path)), s.depth || 1, s.category);
  const best = new Map();
  for (const f of files) {
    const cur = best.get(f.key);
    if (!cur || cmpVersion(f.ver || '0', cur.ver || '0') > 0 || (f.ver === cur.ver && f.mtime > cur.mtime)) best.set(f.key, f);
  }
  return [...best.values()].sort((a, b) => b.mtime - a.mtime);
}

async function statusRows(cfg, dirs) {
  if (!(dirs && dirs.length) && !cfg.sources.length) {
    throw new Error(`尚未配置本地报告目录：请在 ${CONFIG_PATH} 的 sources 中添加，或在命令后直接写目录`);
  }
  const local = collectLocal(cfg.sources, dirs);
  const { data } = await api(cfg, 'GET', '/api/v1/reports');
  const byKey = new Map(data.reports.map((r) => [r.sourceKey, r]));
  return local.map((f) => {
    const sha = sha256(normalize(readFileSync(f.path, 'utf8')));
    const r = byKey.get(f.key);
    let state;
    if (!r) state = 'new';
    else if (r.currentSourceSha === sha) state = 'current';
    else if (r.sourceShas.includes(sha)) state = 'older';
    else state = 'changed';
    return { ...f, sha, report: r, state };
  });
}

const STATE_TEXT = {
  new: () => yellow('未发布'),
  changed: () => cyan('有更新'),
  current: () => green('已同步'),
  older: () => dim('本地较旧'),
};

function printStatus(rows) {
  rows.forEach((r, i) => {
    const site = r.report ? `${r.report.label || ''} r${r.report.seq} ${r.report.status === 'published' ? '已上架' : r.report.status === 'unpublished' ? '已下架' : '未上架'}` : '';
    console.log(`${String(i + 1).padStart(3)}  ${STATE_TEXT[r.state]().padEnd(tty ? 14 : 5)}  ${r.name}  ${dim(site)}`);
  });
}

function printHelp() {
  console.log(`报告发布工具

用法：
  publish.sh login <站点地址> <令牌>     保存站点地址和发布令牌（令牌在后台“设置 → 发布令牌”页创建）
  publish.sh <文件.md> [更多文件] [选项]   发布报告；同名报告（忽略版本号）自动作为新版本
  publish.sh scan <文件.md>              只做敏感信息检查，不发布
  publish.sh status [目录…]              对比本地报告与站点的发布状态
  publish.sh pick [目录…]                列出本地报告，按编号选择后发布
  publish.sh unpublish <链接标识>        下架报告
  publish.sh republish <链接标识>        重新上架报告

发布选项：
  --category 类型标识               分类，如 discussion、research、interpretation（未指定时按 sources 中目录的 category）
  --tags 标签1,标签2               标签（不指定时，新报告按内容自动建议）
  --slug 标识                      指定链接标识；也用于匹配已有报告
  --new                            强制作为新报告，不匹配已有报告
  --note 备注                      版本备注；通知订阅者时作为邮件中的“更新说明”
  --group 分组名称或标识            加入关联分组（不存在则新建），配合 --group-order 指定组内顺序
  --group-primary                  设为该分组的主报告（首页分组呈现时代表整组）
  --private                        新报告设为私密（口令在后台设置）
  --draft                          只上传到待审核，不直接生成版本
  --no-publish                     生成版本但不上架（已上架的报告不受影响）
  --no-notify                      本次新版本不邮件通知订阅者（默认通知；配合 --draft 时作为审核页的默认选项）

环境变量 REPORT_SITE_URL、REPORT_SITE_TOKEN 可覆盖配置文件 ${CONFIG_PATH}
本地报告目录在配置文件的 sources 中设置，例如：
  "sources": [{ "path": "~/报告目录", "depth": 1, "category": "research" }]
depth 为扫描层级；category 为该目录下报告的默认分类`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cmd = opts._[0];
  const cfg = loadConfig();

  if (!cmd || opts.help || cmd === 'help') return printHelp();

  if (cmd === 'login') {
    const [, url, token] = opts._;
    if (!url || !token) throw new Error('用法：publish.sh login <站点地址> <令牌>');
    const next = { ...cfg.raw, url: url.replace(/\/+$/, ''), token };
    const { data } = await api({ url: next.url, token }, 'GET', '/api/v1/ping');
    saveConfig(next);
    console.log(green(`已连接「${data.site}」`) + dim(`（程序版本 ${data.version}），配置已保存到 ${CONFIG_PATH}`));
    return;
  }

  if (cmd === 'scan') {
    const files = opts._.slice(1);
    if (!files.length) throw new Error('用法：publish.sh scan <文件.md>');
    for (const f of files) {
      const content = normalize(readFileSync(resolve(expand(f)), 'utf8'));
      const { data } = await api(cfg, 'POST', '/api/v1/scan', { content });
      console.log(bold(basename(f)));
      if (!data.summary.total) console.log(green('  未发现敏感信息'));
      printHits(data.hits, data.summary);
    }
    return;
  }

  if (cmd === 'status') {
    const rows = await statusRows(cfg, opts._.slice(1));
    if (!rows.length) return console.log('没有找到本地报告');
    printStatus(rows);
    return;
  }

  if (cmd === 'pick') {
    const rows = await statusRows(cfg, opts._.slice(1));
    if (!rows.length) return console.log('没有找到本地报告');
    printStatus(rows);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = (await rl.question('\n输入要发布的编号（空格分隔，a 表示全部“未发布/有更新”，回车取消）：')).trim();
    rl.close();
    if (!ans) return;
    const picked = ans === 'a'
      ? rows.filter((r) => r.state === 'new' || r.state === 'changed')
      : ans.split(/[\s,，]+/).map(Number).filter((n) => n >= 1 && n <= rows.length).map((n) => rows[n - 1]);
    let failed = 0;
    for (const r of picked) {
      try {
        await publishFile(cfg, r.path, { ...opts, category: opts.category || r.category });
      } catch (e) {
        failed++;
        console.error(red(`${r.name}：${e.message}`));
      }
    }
    if (failed) process.exitCode = 1;
    return;
  }

  if (cmd === 'unpublish' || cmd === 'republish') {
    const slug = opts._[1];
    if (!slug) throw new Error(`用法：publish.sh ${cmd} <链接标识>`);
    const { data } = await api(cfg, 'POST', `/api/v1/reports/${encodeURIComponent(slug)}/status`, { status: cmd === 'unpublish' ? 'unpublished' : 'published' });
    console.log(green(`${data.slug}：${data.status === 'published' ? '已上架' : '已下架'}`));
    return;
  }

  // 默认：发布文件
  const files = cmd === 'publish' ? opts._.slice(1) : opts._;
  let failed = 0;
  let pending = 0;
  for (const f of files) {
    try {
      const r = await publishFile(cfg, f, opts);
      if (r.pending) pending++;
    } catch (e) {
      failed++;
      console.error(red(`${basename(f)}：${e.message}`));
    }
  }
  if (failed) process.exitCode = 1;
  else if (pending) process.exitCode = 3;
}

main().catch((e) => {
  console.error(red(e.message));
  process.exit(1);
});

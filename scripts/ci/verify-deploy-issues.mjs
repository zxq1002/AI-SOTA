#!/usr/bin/env node
/**
 * 部署后独立健康核验与精准关单（纯 Node.js 零 npm 依赖）。
 *
 * 设计要点（对应 docs/tri-agent-dev-workflow.md §7）：
 * 1. 不把 deploy/deploy.sh 退出 0 当作关单依据；独立实测生产 /healthz。
 * 2. DISCUSS_ENABLED=true 时再独立确认讨论执行器 systemd 服务处于 active。
 * 3. 任一健康项未确认，所有关联 Issue 保持打开并回写原因。
 * 4. 健康全部确认后，逐个 Issue 校验：存在已合并到 main 的关联 Code PR，
 *    且其 merge_commit_sha 是本次 deployed_sha 的祖先；不满足则保持打开并说明。
 * 5. 任何 API/网络异常都按「未确认」处理（Fail-Safe），绝不静默关单。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseManagedMarker } from './tri-agent-lib.mjs';

const ALLOWED_ENV_KEYS = new Set(['DEPLOY_HOST', 'DEPLOY_PORT', 'DOMAIN', 'CHECK_URL', 'PUBLIC_URL', 'DISCUSS_ENABLED']);

export function parseDeployEnv(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ALLOWED_ENV_KEYS.has(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function resolveSiteUrl({ deployEnv = {}, override = '' } = {}) {
  const clean = (value) => String(value || '').trim().replace(/\/+$/, '');
  const candidate = clean(override) || clean(deployEnv.CHECK_URL) || clean(deployEnv.PUBLIC_URL);
  if (candidate) {
    if (!/^https?:\/\/[^/\s]+/i.test(candidate)) return { url: null, error: `站点地址不是合法 HTTP(S) URL：${candidate}` };
    return { url: candidate, error: null };
  }
  const domain = clean(deployEnv.DOMAIN);
  if (!domain) return { url: null, error: 'DEPLOY_ENV 未配置 DOMAIN / CHECK_URL，且未提供 site_url' };
  if (domain.startsWith(':')) return { url: null, error: 'DOMAIN 为纯端口占位（缺少主机名），且未提供 site_url' };
  if (/^https?:\/\//i.test(domain)) return { url: domain, error: null };
  if (domain.includes('/')) return { url: null, error: `DOMAIN 不允许包含路径：${domain}` };
  return { url: `https://${domain}`, error: null };
}

export function parseIssueNumbers(input) {
  return [...new Set(
    String(input || '')
      .split(/[\s,，]+/)
      .map((part) => Number(part.replace(/^#/, '')))
      .filter((value) => Number.isInteger(value) && value > 0),
  )];
}

export function referencesIssue(body, issueNumber) {
  return new RegExp(`\\bRelates to:?\\s+#${issueNumber}\\b`, 'i').test(String(body || ''));
}

export function timelineSourceMatchesRepo(sourceIssue, repo) {
  const url = sourceIssue?.repository_url;
  if (!url) return false;
  return String(url).replace(/\/+$/, '').endsWith(`/repos/${repo}`);
}

export function selectLinkedCodePrs({ issueNumber, pullRequests = [], baseRef = 'main' }) {
  return (pullRequests || []).filter((pr) => {
    if (!pr || pr.merged !== true) return false;
    if (!/^[0-9a-f]{40}$/.test(String(pr.merge_commit_sha || ''))) return false;
    if ((pr.base?.ref || pr.baseRefName) !== baseRef) return false;
    if (!referencesIssue(pr.body, issueNumber)) return false;
    // Design PR 也合入 main 且正文含 Relates to #N；不能作为 Code PR 触发关单。
    const marker = parseManagedMarker(pr.body);
    if (marker.present) {
      if (marker.error || marker.marker?.phase !== 'code') return false;
    }
    if (/^design\/issue-\d+/.test(pr.head?.ref || '')) return false;
    return true;
  });
}

export function evaluateIssue({ issueNumber, pullRequests, deployedSha, isAncestor }) {
  const linked = selectLinkedCodePrs({ issueNumber, pullRequests });
  if (!linked.length) {
    return {
      close: false,
      reason: '未找到已合并到 main 且正文包含「Relates to #N」的关联 Code PR',
      linked: [],
    };
  }
  const included = linked.filter((pr) => isAncestor(pr.merge_commit_sha, deployedSha));
  if (!included.length) {
    return {
      close: false,
      reason: `关联 Code PR ${linked.map((pr) => `#${pr.number}`).join('、')} 的合并提交均不在本次部署提交内`,
      linked,
    };
  }
  return { close: true, reason: '', linked, pr: included[0] };
}

export async function checkHttpHealth({ url, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
  if (!url) return { ok: false, error: '未配置站点地址' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${url.replace(/\/+$/, '')}/healthz`, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'ai-sota-deploy-verify' },
    });
    return { ok: response.status === 200, status: response.status };
  } catch (error) {
    return { ok: false, error: error.name === 'AbortError' ? '请求超时' : error.message };
  } finally {
    clearTimeout(timer);
  }
}

export function checkWorkerHealth({ target, port, keyPath, execImpl = execFileSync }) {
  if (!target) return { ok: false, error: '缺少 DEPLOY_HOST，无法核验执行器' };
  const key = keyPath || join(homedir(), '.ssh/id_ed25519');
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    ...(existsSync(key) ? ['-i', key] : []),
    ...(port ? ['-p', String(port)] : []),
    target,
    'systemctl is-active ai-sota-discuss',
  ];
  try {
    const out = execImpl('ssh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).trim();
    return { ok: out === 'active', status: out };
  } catch (error) {
    const detail = error.stderr ? String(error.stderr).trim().split('\n').slice(-1)[0] : error.message;
    return { ok: false, error: detail };
  }
}

export function isAncestor(mergeSha, deployedSha) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', mergeSha, deployedSha], { cwd: process.env.GITHUB_WORKSPACE || process.cwd(), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function fetchLinkedPullRequests(api, repo, issueNumber) {
  const numbers = new Set();
  for (let page = 1; page <= 10; page++) {
    const events = await api(`/repos/${repo}/issues/${issueNumber}/timeline?per_page=100&page=${page}`, {
      accept: 'application/vnd.github+json',
    });
    for (const event of events || []) {
      if (event?.event === 'cross-referenced' && event?.source?.issue?.pull_request) {
        // 只接受当前仓库的跨引用，避免其他仓库同号 PR 被误当成本仓库关联 PR。
        if (timelineSourceMatchesRepo(event.source.issue, repo)) numbers.add(event.source.issue.number);
      }
    }
    if (!events || events.length < 100) break;
  }
  const pullRequests = [];
  for (const number of numbers) {
    try {
      pullRequests.push(await api(`/repos/${repo}/pulls/${number}`));
    } catch {
      // 读取失败的 PR 不参与包含性判定（Fail-Safe）
    }
  }
  return pullRequests;
}

export async function resolveLinkedIssue({ api, repo, issueNumber, deployedSha, isAncestor: checkAncestor = isAncestor }) {
  const evaluate = (pullRequests) => evaluateIssue({ issueNumber, pullRequests, deployedSha, isAncestor: checkAncestor });
  let result = evaluate(await fetchLinkedPullRequests(api, repo, issueNumber));
  if (result.close) return result;

  // 正文中的普通引用未必出现在时间线里。列表用 merged_at 区分已合并与仅关闭的 PR。
  const candidates = new Map(result.linked.map((pr) => [pr.number, pr]));
  for (let page = 1; ; page++) {
    const rows = await api(`/repos/${repo}/pulls?state=closed&base=main&per_page=100&page=${page}`);
    for (const pr of rows) {
      if (pr.merged_at && referencesIssue(pr.body, issueNumber) && !candidates.has(pr.number)) {
        candidates.set(pr.number, { ...pr, merged: true });
      }
    }
    result = evaluate([...candidates.values()]);
    if (result.close || rows.length < 100) return result;
  }
}

function makeApi() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error('缺少 GH_TOKEN / GITHUB_TOKEN');
  return async (path, { method = 'GET', body, accept } = {}) => {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: accept || 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'ai-sota-deploy-verify',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} 失败（HTTP ${response.status}）：${data?.message || ''}`);
    return data;
  };
}

function issueComment({ issueNumber, deployedSha, version, runUrl, health, result }) {
  const lines = [
    '### 部署完成核验',
    '',
    `- 部署提交：\`${deployedSha}\``,
    `- 站点版本：\`v${version}\``,
    `- 外部 \`/healthz\`：${health.http.ok ? `HTTP ${health.http.status}` : `未确认（${health.http.error || health.http.status || '无响应'}）`}`,
  ];
  if (health.worker.skipped) lines.push('- 讨论执行器：未启用（DISCUSS_ENABLED != true），跳过');
  else lines.push(`- 讨论执行器：${health.worker.ok ? 'active' : `未确认（${health.worker.error || health.worker.status || '未知'}）`}`);
  if (runUrl) lines.push(`- 运行记录：${runUrl}`);
  lines.push('');
  if (result?.close) {
    lines.push(`关联 Code PR #${result.pr.number} 的合并提交 \`${result.pr.merge_commit_sha}\` 已包含在本次部署中，自动关闭本 Issue。`);
  } else {
    lines.push(`**保持打开**：${result?.reason || '生产健康待人工核验'}`);
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repo = process.env.GITHUB_REPOSITORY;
  const deployedSha = process.env.DEPLOYED_SHA;
  const issueNumbers = parseIssueNumbers(process.env.ISSUE_NUMBERS);
  if (!repo || !deployedSha) throw new Error('缺少 GITHUB_REPOSITORY / DEPLOYED_SHA');
  if (!issueNumbers.length) {
    console.log('未提供关联 Issue，跳过关单核验');
    return;
  }
  const version = JSON.parse(readFileSync(join(process.env.GITHUB_WORKSPACE || process.cwd(), 'package.json'), 'utf8')).version;
  const deployEnv = parseDeployEnv(process.env.DEPLOY_ENV || '');
  const site = resolveSiteUrl({ deployEnv, override: process.env.SITE_URL || '' });
  const health = {
    http: site.url ? await checkHttpHealth({ url: site.url }) : { ok: false, error: site.error },
    worker: deployEnv.DISCUSS_ENABLED === 'true'
      ? checkWorkerHealth({ target: deployEnv.DEPLOY_HOST, port: deployEnv.DEPLOY_PORT })
      : { ok: true, skipped: true },
  };
  const healthy = health.http.ok && health.worker.ok;
  const runUrl = process.env.RUN_URL || '';
  const api = dryRun ? null : makeApi();

  if (!healthy) {
    console.error('::warning::生产健康未确认，所有关联 Issue 保持打开');
    if (!health.http.ok) console.error(`::warning::外部 /healthz 未确认：${health.http.error || health.http.status || '无响应'}`);
    if (!health.worker.ok) console.error(`::warning::讨论执行器健康未确认：${health.worker.error || health.worker.status || '未知'}`);
    for (const issueNumber of issueNumbers) {
      const body = issueComment({
        issueNumber,
        deployedSha,
        version,
        runUrl,
        health,
        result: { close: false, reason: '生产健康待人工核验，未执行关单' },
      });
      if (dryRun) {
        console.log(`[dry-run] 评论 #${issueNumber}：\n${body}`);
        continue;
      }
      try {
        await api(`/repos/${repo}/issues/${issueNumber}/comments`, { method: 'POST', body: { body } });
      } catch (error) {
        console.error(`❌ 回写 Issue #${issueNumber} 的待核验原因失败，保持打开：${error.message}`);
      }
    }
    return;
  }

  for (const issueNumber of issueNumbers) {
    let result;
    try {
      result = await resolveLinkedIssue({ api, repo, issueNumber, deployedSha });
    } catch (error) {
      result = { close: false, reason: `读取关联 PR 失败：${error.message}` };
    }
    const body = issueComment({ issueNumber, deployedSha, version, runUrl, health, result });
    if (dryRun) {
      console.log(`[dry-run] #${issueNumber} close=${result.close}：\n${body}`);
      continue;
    }
    try {
      await api(`/repos/${repo}/issues/${issueNumber}/comments`, { method: 'POST', body: { body } });
      if (result.close) {
        await api(`/repos/${repo}/issues/${issueNumber}`, { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } });
        console.log(`✅ 已关闭 Issue #${issueNumber}`);
      } else {
        console.log(`::warning::保持 Issue #${issueNumber} 打开：${result.reason}`);
      }
    } catch (error) {
      console.error(`❌ 回写 Issue #${issueNumber} 失败，保持打开：${error.message}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}

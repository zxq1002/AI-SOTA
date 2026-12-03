#!/usr/bin/env node
/**
 * 部署后独立健康核验与精准关单（纯 Node.js 零 npm 依赖）。
 *
 * 设计要点（对应 docs/tri-agent-dev-workflow.md §7）：
 * 1. 不把 deploy/deploy.sh 退出 0 当作关单依据；独立实测生产 /healthz。
 * 2. 受控发布确认实际镜像提交、维护解除回执及服务健康后才进入关单。
 * 3. 任一健康项未确认，所有关联 Issue 保持打开并回写原因。
 * 4. 健康全部确认后，逐个 Issue 校验：存在已合并到 main 的关联 Code PR，
 *    且至少一个合并提交包含于 deployed_sha，其余须已包含或可证明免部署。
 * 5. 任何 API/网络异常都按「未确认」处理（Fail-Safe），绝不静默关单。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubApi, REQUIRE_DEPLOY_LABEL } from './tri-agent-lib.mjs';
import {
  classifyPull, deployRules, isDesignDeliveryPr, isRelatedIssuePr, listDeliveryPages, requireDeployLabel,
} from './tri-agent-delivery.mjs';

export { referencesIssue } from './tri-agent-delivery.mjs';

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
  const validate = (raw) => {
    if (!/^https?:\/\/[^/\s]+/i.test(raw) || /[\s"'`$\\{}[\]\x00-\x1f\x7f]/.test(raw)) {
      return { url: null, error: `站点地址不是合法 HTTP(S) URL：${raw}` };
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return { url: null, error: `站点地址无法解析为 HTTP(S) URL：${raw}` };
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { url: null, error: `站点核验 URL 不能包含凭据、查询或片段：${raw}` };
    }
    return { url: raw, error: null };
  };
  const candidate = clean(override) || clean(deployEnv.CHECK_URL) || clean(deployEnv.PUBLIC_URL);
  if (candidate) return validate(candidate);
  const domain = clean(deployEnv.DOMAIN);
  if (!domain) return { url: null, error: 'DEPLOY_ENV 未配置 DOMAIN / CHECK_URL，且未提供 site_url' };
  if (domain.startsWith(':')) return { url: null, error: 'DOMAIN 为纯端口占位（缺少主机名），且未提供 site_url' };
  if (/^https?:\/\//i.test(domain)) return validate(domain);
  if (domain.includes('/')) return { url: null, error: `DOMAIN 不允许包含路径：${domain}` };
  return validate(`https://${domain}`);
}

export function parseIssueNumbers(input) {
  return [...new Set(
    String(input || '')
      .split(/[\s,，]+/)
      .map((part) => Number(part.replace(/^#/, '')))
      .filter((value) => Number.isInteger(value) && value > 0),
  )];
}

export function timelineSourceMatchesRepo(sourceIssue, repo) {
  const url = sourceIssue?.repository_url;
  if (!url) return false;
  return String(url).replace(/\/+$/, '').endsWith(`/repos/${repo}`);
}

function relatedCodePr(pr, issueNumber, repo) {
  return pr?.merged === true && !isDesignDeliveryPr(pr)
    && isRelatedIssuePr(pr, issueNumber, repo);
}

export function selectLinkedCodePrs({ issueNumber, pullRequests = [], repo }) {
  return pullRequests.filter((pr) => relatedCodePr(pr, issueNumber, repo)
    && /^[0-9a-f]{40}$/.test(String(pr.merge_commit_sha || '')));
}

export function evaluateIssue({ issueNumber, pullRequests, deployedSha, isAncestor, repo, exempt = [] }) {
  const linked = selectLinkedCodePrs({ issueNumber, pullRequests, repo });
  if (!linked.length) {
    return { close: false, reason: '未找到已合并到 main 的关联 Code PR', linked };
  }
  const included = linked.filter((pr) => isAncestor(pr.merge_commit_sha, deployedSha));
  if (!included.length) {
    return { close: false, reason: `关联 Code PR ${linked.map((pr) => `#${pr.number}`).join('、')} 的合并提交均不在本次部署提交内`, linked };
  }
  const pending = linked.filter((pr) => !included.includes(pr) && !exempt.includes(pr.number));
  if (pending.length) {
    return {
      close: false,
      reason: `关联 Code PR ${pending.map((pr) => `#${pr.number}`).join('、')} 未包含在本次部署中且无法确认免部署`,
      linked, pending,
    };
  }
  return { close: true, reason: '', linked, pr: included[0], exempt };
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
  const readPage = (page) => api(`/repos/${repo}/issues/${issueNumber}/timeline?per_page=100&page=${page}`);
  // 时间线事件可能没有数字 id；以自身页长确认完整性，解析关联候选时再校验 PR 编号。
  const pageDigests = new Set();
  for (let page = 1; ; page++) {
    const events = await readPage(page);
    if (!Array.isArray(events) || events.length > 100) throw new Error('Issue 时间线分页响应不完整');
    const digest = JSON.stringify(events);
    if (pageDigests.has(digest)) throw new Error('Issue 时间线出现重复页');
    pageDigests.add(digest);
    for (const event of events) {
      const source = event?.source?.issue;
      if (event?.event === 'cross-referenced' && source?.pull_request && timelineSourceMatchesRepo(source, repo)) {
        if (!Number.isSafeInteger(source.number) || source.number < 1) throw new Error('Issue 时间线关联 PR 编号无效');
        numbers.add(source.number);
      }
    }
    if (events.length < 100) break;
  }
  const pulls = [];
  for (const number of numbers) {
    const pr = await api(`/repos/${repo}/pulls/${number}`);
    if (pr?.number !== number) throw new Error('时间线关联 PR 身份无法确认');
    pulls.push(pr);
  }
  return pulls;
}

export async function resolveLinkedIssue({ api, repo, issueNumber, deployedSha, config, getPullFiles, isAncestor: checkAncestor = isAncestor }) {
  // 普通正文引用未必出现在时间线。必须读完两个来源再核对包含性。
  const candidates = new Map((await fetchLinkedPullRequests(api, repo, issueNumber)).map((pr) => [pr.number, pr]));
  const readPage = (page) => api(`/repos/${repo}/pulls?state=all&base=main&per_page=100&page=${page}`);
  for await (const rows of listDeliveryPages(readPage)) {
    for (const pr of rows) {
      if (pr.merged_at) candidates.set(pr.number, { ...pr, merged: true });
      else if (pr.state === 'open') candidates.set(pr.number, pr);
    }
  }
  const pullRequests = [...candidates.values()];
  if (pullRequests.some((pr) => pr.state === 'open' && !isDesignDeliveryPr(pr) && isRelatedIssuePr(pr, issueNumber, repo))) {
    return { close: false, reason: '仍有打开的关联 Code PR，尚无完整交付' };
  }
  if (pullRequests.some((pr) => relatedCodePr(pr, issueNumber, repo)
      && !/^[0-9a-f]{40}$/.test(String(pr.merge_commit_sha || '')))) {
    return { close: false, reason: '关联 Code PR 合并提交无法确认' };
  }
  const input = { issueNumber, pullRequests, deployedSha, isAncestor: checkAncestor, repo };
  const result = evaluateIssue(input);
  if (!result.pending) return result;

  const rules = deployRules(config);
  const exempt = [];
  for (const candidate of result.pending) {
    try {
      const pr = await api(`/repos/${repo}/pulls/${candidate.number}`);
      if (pr?.number !== candidate.number || pr.merge_commit_sha !== candidate.merge_commit_sha || !relatedCodePr(pr, issueNumber, repo)) continue;
      if (await classifyPull({ repo, request: (method, path, options) => api(path, { ...options, method }) },
        pr, await getPullFiles(pr.number), rules) === 'no-deploy') exempt.push(pr.number);
    } catch {
      // 没有完整文件或无法证明免部署的 PR 仍保留为阻塞项。
    }
  }
  return evaluateIssue({ ...input, exempt });
}

// 评论之后重新收集关联 PR，随后最后读取 Issue 状态和标签。
export async function closeVerifiedIssue({ api, repo, issueNumber, resolve, automatic, verifyRelease }) {
  const result = await resolve();
  if (!result.close) return result;
  if (verifyRelease) await verifyRelease();
  const path = `/repos/${repo}/issues/${issueNumber}`;
  const issue = await api(path);
  if (issue?.number !== issueNumber || issue.state !== 'open' || issue.pull_request) {
    return { close: false, reason: '关联 Issue 已关闭或身份无法确认' };
  }
  if (requireDeployLabel(issue) && (automatic || result.exempt?.length)) {
    return {
      close: false,
      reason: automatic
        ? `检测到 ${REQUIRE_DEPLOY_LABEL}，等待人工部署`
        : `检测到 ${REQUIRE_DEPLOY_LABEL}，手动部署须包含全部关联 Code PR（本次未包含 ${result.exempt.map((number) => `#${number}`).join('、')}）`,
    };
  }
  await api(path, { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } });
  return result;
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
    lines.push(`关联 Code PR #${result.pr.number} 的合并提交 \`${result.pr.merge_commit_sha}\` 已包含在本次部署中。关单前将复核关联 PR、Issue 状态和部署覆盖标签。`);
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
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const version = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')).version;
  const config = JSON.parse(readFileSync(join(workspace, '.github/tri-agent.json'), 'utf8'));
  const automatic = Boolean(process.env.AUTO_MERGE_SHA);
  const deployEnv = parseDeployEnv(process.env.DEPLOY_ENV || '');
  const site = resolveSiteUrl({ deployEnv, override: process.env.SITE_URL || '' });
  const owner = process.env.RELEASE_OWNER;
  if (!dryRun && (!/^gha-[1-9][0-9]*-[1-9][0-9]*$/.test(owner || '') || !/^[0-9a-f]{40}$/.test(deployedSha))) {
    throw new Error('缺少本次人工发布的有效验收身份或提交，拒绝关单');
  }
  const verifyRelease = owner && (() => {
    execFileSync('bash', ['deploy/deploy.sh', 'verify-release', '--release-sha', deployedSha, '--release-owner', owner,
      ...(site.url ? ['--site-url', site.url] : [])], { cwd: workspace, stdio: 'inherit', timeout: 90_000 });
  });
  if (verifyRelease) verifyRelease();
  const health = {
    http: site.url ? await checkHttpHealth({ url: site.url }) : { ok: false, error: site.error },
    worker: deployEnv.DISCUSS_ENABLED === 'true'
      ? checkWorkerHealth({ target: deployEnv.DEPLOY_HOST, port: deployEnv.DEPLOY_PORT })
      : { ok: true, skipped: true },
  };
  const healthy = health.http.ok && health.worker.ok;
  const runUrl = process.env.RUN_URL || '';
  const github = dryRun ? null : new GitHubApi({ repo, token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN });
  const api = github && ((path, { method = 'GET', ...options } = {}) => github.request(method, path, options));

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
    if (!dryRun) throw new Error('部署健康核验失败，保持关联 Issue 打开');
    return;
  }

  for (const issueNumber of issueNumbers) {
    if (!dryRun) {
      const issue = await api(`/repos/${repo}/issues/${issueNumber}`);
      if (issue?.number !== issueNumber || issue.state !== 'open' || issue.pull_request) continue;
    }
    const resolve = async () => {
      try {
        return await resolveLinkedIssue({ api, repo, issueNumber, deployedSha, config,
          getPullFiles: (number) => github.getPullFiles(number) });
      } catch (error) {
        return { close: false, reason: `读取关联 PR 失败：${error.message}` };
      }
    };
    const result = await resolve();
    const body = issueComment({ issueNumber, deployedSha, version, runUrl, health, result });
    if (dryRun) {
      console.log(`[dry-run] #${issueNumber} close=${result.close}：\n${body}`);
      continue;
    }
    try {
      await api(`/repos/${repo}/issues/${issueNumber}/comments`, { method: 'POST', body: { body } });
      if (result.close) {
        const final = await closeVerifiedIssue({ api, repo, issueNumber, resolve, automatic, verifyRelease });
        if (final.close) console.log(`✅ 已关闭 Issue #${issueNumber}`);
        else {
          await api(`/repos/${repo}/issues/${issueNumber}/comments`, {
            method: 'POST', body: { body: `**保持打开**：${final.reason}` },
          });
          console.log(`::warning::保持 Issue #${issueNumber} 打开：${final.reason}`);
        }
      } else {
        console.log(`::warning::保持 Issue #${issueNumber} 打开：${result.reason}`);
      }
    } catch (error) {
      console.error(`❌ 回写 Issue #${issueNumber} 失败，保持打开：${error.message}`);
      throw error;
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}

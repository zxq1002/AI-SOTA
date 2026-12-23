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
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendEventBestEffort, appendEventsStepSummaryBestEffort, GitHubApi, REQUIRE_DEPLOY_LABEL } from './tri-agent-lib.mjs';
import {
  classifyPull, deployRules, isDesignDeliveryPr, isRelatedIssuePr, listDeliveryPages, relatedIssueNumbers, requireDeployLabel,
} from './tri-agent-delivery.mjs';

export { referencesIssue } from './tri-agent-delivery.mjs';

const ALLOWED_ENV_KEYS = new Set(['DEPLOY_HOST', 'DEPLOY_PORT', 'DOMAIN', 'CHECK_URL', 'PUBLIC_URL', 'DISCUSS_ENABLED']);
const SHA = /^[0-9a-f]{40}$/;

function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
}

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
      .filter((part) => /^#?[1-9]\d*$/.test(part))
      .map((part) => Number(part.replace(/^#/, '')))
      .filter((value) => Number.isSafeInteger(value) && value > 0),
  )];
}

export function issueCloseMode(input, skip) {
  if (skip) return 'skip';
  return String(input || '').trim() ? 'manual' : 'discover';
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

export function releaseCommits(previousSha, deployedSha, workspace) {
  if (!SHA.test(previousSha || '') || !SHA.test(deployedSha || '')) throw new Error('缺少可信的上次成功部署提交');
  if (previousSha === deployedSha) return new Set();
  try {
    if (execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: workspace, encoding: 'utf8' }).trim() !== 'false') {
      throw new Error('部署检出不含完整历史');
    }
    execFileSync('git', ['merge-base', '--is-ancestor', previousSha, deployedSha], { cwd: workspace, stdio: 'ignore' });
    const commits = execFileSync('git', ['rev-list', `${previousSha}..${deployedSha}`], { cwd: workspace, encoding: 'utf8' });
    return new Set(commits.trim().split('\n'));
  } catch {
    throw new Error('无法核实上次成功部署到本次部署的完整历史');
  }
}

export async function discoverReleaseIssues({ api, repo, commits }) {
  const result = new Map();
  const readPage = (page) => api(`/repos/${repo}/pulls?state=closed&base=main&per_page=100&page=${page}`);
  for await (const rows of listDeliveryPages(readPage)) {
    for (const pr of rows) {
      if (!pr.merged_at || isDesignDeliveryPr(pr)) continue;
      const numbers = relatedIssueNumbers(pr, repo);
      if (!numbers.length) continue;
      if (!Number.isSafeInteger(pr.number) || pr.number < 1 || !SHA.test(pr.merge_commit_sha || '')) {
        throw new Error('已合并的关联代码 PR 身份或合并提交无法确认');
      }
      if (!commits.has(pr.merge_commit_sha)) continue;
      for (const number of numbers) {
        if (!result.has(number)) result.set(number, new Map());
        result.get(number).set(pr.number, pr.merge_commit_sha);
      }
    }
  }
  return result;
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

export async function resolveLinkedIssue({ api, repo, issueNumber, deployedSha, config, getPullFiles,
  releaseSources, isAncestor: checkAncestor = isAncestor }) {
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
  async function classify(candidate) {
    const pr = await api(`/repos/${repo}/pulls/${candidate.number}`);
    if (pr?.number !== candidate.number || pr.merge_commit_sha !== candidate.merge_commit_sha || !relatedCodePr(pr, issueNumber, repo)) {
      throw new Error('关联 PR 已变化，无法确认部署分类');
    }
    return classifyPull({ repo, request: (method, path, options) => api(path, { ...options, method }) },
      pr, await getPullFiles(pr.number), deployRules(config));
  }

  let result = evaluateIssue(input);
  if (result.pending) {
    const exempt = [];
    for (const candidate of result.pending) {
      try {
        if (await classify(candidate) === 'no-deploy') exempt.push(candidate.number);
      } catch {
        // 没有完整文件或无法证明免部署的 PR 仍保留为阻塞项。
      }
    }
    result = evaluateIssue({ ...input, exempt });
  }
  if (!result.close || !releaseSources) return result;

  const sources = result.linked.filter((pr) => releaseSources.get(pr.number) === pr.merge_commit_sha
    && checkAncestor(pr.merge_commit_sha, deployedSha));
  if (!sources.length) return { close: false, reason: '本次部署范围内已无可确认的关联代码 PR' };
  for (const source of sources) {
    if (await classify(source) !== 'no-deploy') return result;
  }
  return { ...result, needsDeploymentLabel: true };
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
  const requiresDeployment = requireDeployLabel(issue);
  if (result.needsDeploymentLabel && !requiresDeployment) {
    return { close: false, reason: '本次仅有关联免部署变更，留给独立免部署关单处理' };
  }
  if (requiresDeployment && (automatic || result.exempt?.length)) {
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

export function emitDeployVerifyEvents({
  eventsFile = process.env.TRI_AGENT_EVENTS_FILE ?? '',
  deployedSha = '',
  previousSha = null,
  version = null,
  health = null,
  closedEntries = [],
  failed = false,
  issueNumbers = [],
} = {}) {
  if (!eventsFile) return;
  const httpOk = typeof health?.http?.ok === 'boolean' ? health.http.ok : null;
  const workerOk = typeof health?.worker?.ok === 'boolean' ? health.worker.ok : null;
  if (failed) {
    appendEventBestEffort(eventsFile, {
      event: 'deploy_accepted',
      issue: issueNumbers.length === 1 ? issueNumbers[0] : null,
      head_sha: deployedSha || null,
      phase: 'deploy',
      stage: 'deploy',
      actor_type: 'bot',
      trigger_type: 'manual_deploy',
      outcome: 'failed',
      detail: {
        deployed_sha: deployedSha || null,
        previous_sha: previousSha || null,
        version: version || null,
        health_http_ok: httpOk,
        health_worker_ok: workerOk,
        associated_issues: issueNumbers,
        job: 'verify-issues',
      },
    });
    return;
  }
  const allPrs = [...new Set(closedEntries.flatMap((entry) => (entry.includedPrs || []).map((pr) => pr.number)).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (!closedEntries.length) {
    appendEventBestEffort(eventsFile, {
      event: 'deploy_accepted',
      head_sha: deployedSha || null,
      phase: 'deploy',
      stage: 'deploy',
      actor_type: 'bot',
      trigger_type: 'manual_deploy',
      outcome: 'ok',
      detail: {
        deployed_sha: deployedSha || null,
        previous_sha: previousSha || null,
        version: version || null,
        health_http_ok: httpOk,
        health_worker_ok: workerOk,
        associated_issues: issueNumbers,
        associated_prs: allPrs,
        job: 'verify-issues',
      },
    });
    return;
  }
  for (const entry of closedEntries) {
    const includedPrs = entry.includedPrs || [];
    const prIds = includedPrs.map((pr) => pr.number);
    const targets = includedPrs.length ? includedPrs : [entry.pr].filter(Boolean);
    if (targets.length) {
      for (const pr of targets) {
        appendEventBestEffort(eventsFile, {
          event: 'deploy_accepted',
          issue: entry.issueNumber,
          pr: pr.number,
          head_sha: pr.head?.sha || null,
          phase: 'deploy',
          stage: 'deploy',
          actor_type: 'bot',
          trigger_type: 'manual_deploy',
          outcome: 'ok',
          detail: {
            deployed_sha: deployedSha || null,
            previous_sha: previousSha || null,
            merge_commit_sha: pr.merge_commit_sha || null,
            version: version || null,
            health_http_ok: httpOk,
            health_worker_ok: workerOk,
            associated_prs: prIds.length ? prIds : allPrs,
            associated_issues: issueNumbers,
            job: 'verify-issues',
          },
        });
      }
    } else {
      appendEventBestEffort(eventsFile, {
        event: 'deploy_accepted',
        issue: entry.issueNumber,
        head_sha: deployedSha || null,
        phase: 'deploy',
        stage: 'deploy',
        actor_type: 'bot',
        trigger_type: 'manual_deploy',
        outcome: 'ok',
        detail: {
          deployed_sha: deployedSha || null,
          previous_sha: previousSha || null,
          version: version || null,
          health_http_ok: httpOk,
          health_worker_ok: workerOk,
          associated_issues: issueNumbers,
          associated_prs: allPrs,
          job: 'verify-issues',
        },
      });
    }
    if (entry.closed) {
      appendEventBestEffort(eventsFile, {
        event: 'issue_closed',
        issue: entry.issueNumber,
        pr: entry.pr?.number || null,
        head_sha: entry.pr?.head?.sha || deployedSha || null,
        phase: 'deploy',
        stage: 'close',
        actor_type: 'bot',
        trigger_type: 'manual_deploy',
        outcome: 'closed',
        detail: {
          close_mode: 'deploy_verified',
          deployed_sha: deployedSha || null,
          merge_commit_sha: entry.pr?.merge_commit_sha || null,
          version: version || null,
          associated_prs: prIds.length ? prIds : allPrs,
          job: 'verify-issues',
        },
      });
    }
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repo = process.env.GITHUB_REPOSITORY;
  const deployedSha = process.env.DEPLOYED_SHA;
  const previousSha = process.env.PREVIOUS_ACCEPTED_SHA;
  const mode = issueCloseMode(process.env.ISSUE_NUMBERS, process.env.SKIP_ISSUE_CLOSE === 'true');
  if (mode === 'skip') {
    report('本次只发布，已跳过关单');
    return;
  }
  if (!repo || !SHA.test(deployedSha || '')) throw new Error('缺少仓库或本次实际验收提交');
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  let issueNumbers = parseIssueNumbers(process.env.ISSUE_NUMBERS);
  let commits;
  if (mode === 'manual') {
    if (!issueNumbers.length) throw new Error('手工指定的 Issue 编号无效，已跳过关单');
    report(`只核验手工指定的 Issue：${issueNumbers.map((number) => `#${number}`).join('、')}`);
  } else {
    try {
      commits = releaseCommits(previousSha, deployedSha, workspace);
    } catch (error) {
      report(`${error.message}，已跳过自动识别。可在人工发布时指定 Issue。`);
      return;
    }
    if (!commits.size) {
      report('两次成功部署的提交相同，没有新增变更可识别');
      return;
    }
    report(`自动识别范围：\`${previousSha}\` → \`${deployedSha}\``);
  }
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
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const github = !dryRun || token ? new GitHubApi({ repo, token }) : null;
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
    if (!dryRun) {
      emitDeployVerifyEvents({
        deployedSha, previousSha, version, health, failed: true, issueNumbers,
      });
      if (process.env.TRI_AGENT_EVENTS_FILE) {
        appendEventsStepSummaryBestEffort(process.env.TRI_AGENT_EVENTS_FILE, { title: '部署验收与关单事件摘要' });
      }
      throw new Error('部署健康核验失败，保持关联 Issue 打开');
    }
    return;
  }

  let discovered;
  if (mode === 'discover') {
    try {
      if (!api) throw new Error('缺少只读 GitHub API 凭据');
      discovered = await discoverReleaseIssues({ api, repo, commits });
    } catch (error) {
      console.warn(error.message);
      report('无法完整核对部署范围内的代码 PR，已跳过自动关单');
      return;
    }
    issueNumbers = [...discovered.keys()];
    if (!issueNumbers.length) report('部署范围内没有关联 Issue 的已合并代码 PR');
    for (const [number, sources] of discovered) {
      report(`候选 Issue #${number}，来源 Code PR ${[...sources.keys()].map((pr) => `#${pr}`).join('、')}`);
    }
  }

  const closedEntries = [];
  for (const issueNumber of issueNumbers) {
    const issue = api ? await api(`/repos/${repo}/issues/${issueNumber}`) : null;
    if (api && (issue?.number !== issueNumber || issue.state !== 'open' || issue.pull_request)) {
      report(`跳过 Issue #${issueNumber}：已关闭或身份无法确认`);
      continue;
    }
    const resolve = async () => {
      try {
        return await resolveLinkedIssue({ api, repo, issueNumber, deployedSha, config,
          releaseSources: discovered?.get(issueNumber),
          getPullFiles: (number) => github.getPullFiles(number) });
      } catch (error) {
        return { close: false, reason: `读取关联 PR 失败：${error.message}` };
      }
    };
    const result = await resolve();
    if (result.needsDeploymentLabel && !requireDeployLabel(issue)) {
      report(`保持 Issue #${issueNumber} 打开：本次仅有关联免部署变更，沿用独立免部署关单`);
      continue;
    }
    const body = issueComment({ issueNumber, deployedSha, version, runUrl, health, result });
    if (dryRun) {
      console.log(`[dry-run] #${issueNumber} close=${result.close}：\n${body}`);
      continue;
    }
    try {
      await api(`/repos/${repo}/issues/${issueNumber}/comments`, { method: 'POST', body: { body } });
      if (result.close) {
        const final = await closeVerifiedIssue({ api, repo, issueNumber, resolve, automatic, verifyRelease });
        if (final.close) {
          const includedPrs = Array.isArray(final.linked)
            ? final.linked.filter((pr) => isAncestor(pr.merge_commit_sha, deployedSha))
            : [];
          closedEntries.push({ issueNumber, closed: true, pr: final.pr, includedPrs });
          report(`✅ 已关闭 Issue #${issueNumber}`);
        } else {
          await api(`/repos/${repo}/issues/${issueNumber}/comments`, {
            method: 'POST', body: { body: `**保持打开**：${final.reason}` },
          });
          report(`保持 Issue #${issueNumber} 打开：${final.reason}`);
        }
      } else {
        report(`保持 Issue #${issueNumber} 打开：${result.reason}`);
      }
    } catch (error) {
      console.error(`❌ 回写 Issue #${issueNumber} 失败，保持打开：${error.message}`);
      throw error;
    }
  }
  if (!dryRun) {
    emitDeployVerifyEvents({
      deployedSha, previousSha, version, health, closedEntries, failed: false, issueNumbers,
    });
    if (process.env.TRI_AGENT_EVENTS_FILE) {
      appendEventsStepSummaryBestEffort(process.env.TRI_AGENT_EVENTS_FILE, { title: '部署验收与关单事件摘要' });
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}

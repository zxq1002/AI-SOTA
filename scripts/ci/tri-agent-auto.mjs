// 三工具阶段自动接力。事件仅确定候选对象，写操作前再以 GitHub 当前记录核对。
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { findPlanFile, isValidRequireDesignPaths } from './tri-agent-control.mjs';
import { classifyManagement, GATE_CONTEXT, GitHubApi, parsePipelineBranch, REQUIRE_DEPLOY_LABEL, runGit } from './tri-agent-lib.mjs';
import {
  classifyPath, classifyPull, deployRules, isDesignDeliveryPr, isRelatedIssuePr, listDeliveryPages, requireDeployLabel,
} from './tri-agent-delivery.mjs';

const SHA = /^[0-9a-f]{40}$/;
const BASE = 'main';
const ISSUE_STEP = 'issue_to_design';
const DESIGN_STEP = 'design_merge_to_code';
const DEPLOY_STEP = 'code_merge_to_deploy';
const START_LABEL = 'tri-agent:start';
const LITE_LABEL = 'tri-agent:lite';
const readConfig = () => JSON.parse(readFileSync('.github/tri-agent.json', 'utf8'));
const positiveNumber = (value) => Number.isSafeInteger(value) && value > 0;
const skipped = (message) => ({ outcome: 'skipped', message });

function allowed(list, login) {
  return typeof login === 'string' && !!login && Array.isArray(list)
    && list.some((name) => typeof name === 'string' && name.toLowerCase() === login.toLowerCase());
}

function pathType(cwd, path) {
  try {
    const stat = statSync(join(cwd, path));
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

function liteAvailable(config, cwd = process.cwd()) {
  return isValidRequireDesignPaths(config.require_design_paths, {
    getPathType: (path) => pathType(cwd, path),
  });
}

async function hasOpenPipelinePr(api, issueNumber, phases) {
  for (let page = 1; ; page++) {
    const items = await api.request('GET', `/repos/${api.repo}/pulls?state=open&base=${BASE}&per_page=100&page=${page}`);
    if (items.some((pr) => {
      if (pr.head?.repo?.full_name !== api.repo) return false;
      const classified = classifyManagement(pr);
      const identity = parsePipelineBranch(pr.head.ref) || (!classified.error && classified.marker);
      return identity && identity.issue_number === issueNumber && phases.includes(identity.phase);
    })) return true;
    if (items.length < 100) return false;
  }
}

async function hasReceipt(api, number, marker) {
  for (let page = 1; ; page++) {
    const comments = await api.request('GET', `/repos/${api.repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (comments.some((row) => row.user?.type === 'Bot' && row.user.login === 'github-actions[bot]'
      && String(row.body || '').startsWith(`${marker}\n`))) return true;
    if (comments.length < 100) return false;
  }
}

async function commentOnce(api, number, marker, message) {
  if (!await hasReceipt(api, number, marker)) await api.commentIssue(number, `${marker}\n${message}`);
}

// 源对象的工作流串行，先写入一次性登记再调用派发，避免请求响应丢失后重复启动。
// 登记后的任何派发异常均由维护者查询 Actions 后从原手动入口恢复。
async function dispatchOnce(api, source, step, workflow, inputs) {
  const marker = `<!-- tri-agent-auto:${step} -->`;
  if (await hasReceipt(api, source, marker)) return skipped('该来源已登记过自动接力');
  await api.commentIssue(source, `${marker}\n已登记一次自动接力（${workflow}）。若 Actions 中查不到对应运行，请核实后使用手动入口续做。`);
  await api.dispatchWorkflow(workflow, BASE, inputs);
  return { outcome: 'dispatched', message: `已派发 ${workflow}`, inputs };
}

async function eligibleIssue(api, number) {
  const issue = await api.getIssue(number);
  return issue.number === number && issue.state === 'open' && !issue.pull_request ? issue : null;
}

async function scanBlockingPrs(api, issueNumber, currentPr, rules) {
  const blocking = [];
  const readPage = (page) => api.request('GET', `/repos/${api.repo}/pulls?state=all&base=${BASE}&per_page=100&page=${page}`);
  for await (const rows of listDeliveryPages(readPage)) {
    for (const other of rows) {
      if (other.number === currentPr.number) continue;
      if (other.state === 'open' && isRelatedIssuePr(other, issueNumber, api.repo, { requireSameHeadRepo: true })) {
        blocking.push(other.number);
      } else if (other.merged_at && !isDesignDeliveryPr(other) && isRelatedIssuePr(other, issueNumber, api.repo)) {
        try {
          const pr = await api.getPull(other.number);
          if (pr.number === other.number && pr.merged === true && pr.base?.ref === BASE
              && pr.base?.repo?.full_name === api.repo
              && await classifyPull(api, pr, await api.getPullFiles(other.number), rules) === 'no-deploy') continue;
        } catch {
          // 无法证明该 PR 免部署时，保留其部署义务。
        }
        blocking.push(other.number);
      }
    }
  }
  return blocking;
}

async function remindManualDeploy(api, issueNumber, pr, reason) {
  await commentOnce(api, issueNumber, `<!-- tri-agent-auto:manual-deploy:${pr.number} -->`,
    `PR #${pr.number} ${reason}，已跳过自动部署。请核对在途议题、维护状态和备份后择机手动部署。`);
  return skipped(`代码 PR ${reason}，等待人工部署`);
}

async function closeWithoutDeploy(api, issueNumber, pr, rules) {
  const defer = async (blocking) => {
    const numbers = blocking.map((number) => `#${number}`).join('、');
    const reason = `无需生产部署，但仍有其他打开或尚未确认部署的关联 PR（${numbers}），保持 Issue 打开`;
    await commentOnce(api, issueNumber, `<!-- tri-agent-auto:no-deploy-deferred:${pr.number} -->`, `PR #${pr.number} ${reason}。`);
    return skipped(reason);
  };
  const blocked = await scanBlockingPrs(api, issueNumber, pr, rules);
  if (blocked.length) return defer(blocked);

  const marker = `<!-- tri-agent-auto:no-deploy-close:${pr.number} -->`;
  if (!await hasReceipt(api, issueNumber, marker)) {
    const issue = await eligibleIssue(api, issueNumber);
    if (!issue) return skipped('关联 Issue 已关闭或不再符合关单条件');
    if (requireDeployLabel(issue)) return remindManualDeploy(api, issueNumber, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
    await api.commentIssue(issueNumber,
      `${marker}
PR #${pr.number}（合并提交 ${pr.merge_commit_sha}）只修改非运行时文件或版本号；原提交的 CI 和 tri-agent-gate 均已通过，无需生产部署。`);
  }

  const finalBlocked = await scanBlockingPrs(api, issueNumber, pr, rules);
  if (finalBlocked.length) return defer(finalBlocked);
  const latest = await eligibleIssue(api, issueNumber);
  if (!latest) return skipped('关联 Issue 已关闭或不再符合关单条件');
  if (requireDeployLabel(latest)) return remindManualDeploy(api, issueNumber, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
  await api.closeIssue(issueNumber);
  return { outcome: 'closed', message: `Issue #${issueNumber} 无需部署，已关闭` };
}

export async function handleAutomation({
  api, config, eventName, event, paused = false, findPlan = findPlanFile, cwd = process.cwd(),
}) {
  if (paused) return skipped('TRI_AGENT_AUTO_PAUSED=true，自动接力已暂停');
  if (event.repository?.full_name !== api.repo) return skipped('事件仓库不匹配');
  const automation = config.automation;
  if (eventName === 'issues' && ['opened', 'labeled'].includes(event.action)) {
    const rule = automation?.[ISSUE_STEP];
    if (rule?.enabled !== true) return skipped('Issue 自动接力未启用');
    const number = event.issue?.number;
    if (!positiveNumber(number)) return skipped('Issue 编号无效');
    if (rule.trigger_label !== START_LABEL) {
      return skipped('启动标签配置缺失或无效（必须精确等于 tri-agent:start）');
    }
    if (event.action === 'labeled' && event.label?.name !== START_LABEL) {
      return skipped(event.label?.name === LITE_LABEL
        ? '事件未命中启动标签（仅 tri-agent:lite 不会启动）'
        : '事件未命中启动标签');
    }
    const issue = await eligibleIssue(api, number);
    if (!issue || !allowed(rule.allowed_authors, issue.user?.login)) return skipped('Issue 状态或作者不符合接力条件');
    if (!Array.isArray(issue.labels) || issue.labels.some((item) => !item || typeof item.name !== 'string')) {
      return skipped('Issue 标签列表无效，已跳过自动接力');
    }
    const hasStart = issue.labels.some((item) => item.name === START_LABEL);
    const hasLite = issue.labels.some((item) => item.name === LITE_LABEL);
    if (!hasStart) {
      return skipped(hasLite
        ? 'Issue 当前没有启动标签（仅 tri-agent:lite 不会启动）'
        : 'Issue 当前没有启动标签');
    }
    if (findPlan(number) || await hasOpenPipelinePr(api, number, ['design', 'code'])) {
      return skipped('Issue 已有方案或打开的纳管分支 PR');
    }
    if (hasLite && !liteAvailable(config, cwd)) {
      return skipped('require_design_paths 配置缺失或无效，已跳过轻量通道派发');
    }
    return dispatchOnce(api, number, ISSUE_STEP, 'tri-agent-dev.yml', {
      issue_number: String(number), action: hasLite ? 'implement_code' : 'draft_design',
      ...(hasLite ? { skip_design: 'true' } : {}),
    });
  }

  if (eventName !== 'pull_request_target' || event.action !== 'closed'
      || event.pull_request?.merged !== true || event.pull_request?.base?.ref !== BASE) {
    return skipped('事件不是合并到 main 的 PR');
  }
  if (!positiveNumber(event.pull_request.number)) return skipped('PR 编号无效');
  const pr = await api.getPull(event.pull_request.number);
  if (pr.number !== event.pull_request.number || pr.merged !== true || pr.base?.ref !== BASE
      || pr.head?.repo?.full_name !== api.repo || pr.base?.repo?.full_name !== api.repo
      || !SHA.test(pr.merge_commit_sha || '') || !SHA.test(pr.head?.sha || '')) {
    return skipped('PR 未满足本仓库 main 合并身份条件');
  }
  const management = classifyManagement(pr);
  if (!management.managed || management.error) return skipped('PR 没有有效的纳管标记');
  const design = management.phase === 'design';
  const step = design ? DESIGN_STEP : DEPLOY_STEP;
  const rule = automation?.[step];
  if (rule?.enabled !== true || !allowed(rule.allowed_mergers, pr.merged_by?.login)) {
    return skipped('阶段接力未启用或合并者不在白名单');
  }
  const number = management.issue_number;
  const issue = await eligibleIssue(api, number);
  if (!issue) return skipped('关联 Issue 不是打开状态的需求');
  const statuses = (await api.getCombinedStatus(pr.head.sha)).statuses;
  if (!['ci', GATE_CONTEXT].every((context) => statuses?.find((row) => row.context === context)?.state === 'success')) {
    return skipped('PR 合并前的 head 缺少 CI 或双审门禁通过状态');
  }
  if (design) {
    if (!findPlan(number)) return skipped('main 尚无对应方案文件');
    if (await hasOpenPipelinePr(api, number, ['code'])) return skipped('Issue 已有打开的代码 PR');
    return dispatchOnce(api, pr.number, step, 'tri-agent-dev.yml', { action: 'implement_code', issue_number: String(number) });
  }

  const rules = deployRules(config);
  const requiresDeploy = requireDeployLabel(issue);
  const classification = await classifyPull(api, pr, await api.getPullFiles(pr.number), rules);
  if (classification === 'manual') return remindManualDeploy(api, number, pr, '涉及高风险路径');
  if (classification === 'no-deploy') {
    if (requiresDeploy) return remindManualDeploy(api, number, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
    return closeWithoutDeploy(api, number, pr, rules);
  }
  return dispatchOnce(api, pr.number, step, 'deploy.yml', {
    issue_numbers: String(number), auto_merge_sha: pr.merge_commit_sha,
    skip_agents: String(rule.skip_agents !== false),
  });
}

export function verifyDeployRange(from, config, cwd = process.cwd()) {
  if (!/^[0-9a-f]{7,40}$/.test(from || '')) throw new Error('无法识别线上发布版本的 Git 提交');
  const rules = deployRules(config);
  const base = runGit(['rev-parse', '--verify', `${from}^{commit}`], { cwd });
  const head = runGit(['rev-parse', 'HEAD'], { cwd });
  if (base === head) return 'already-deployed';
  if (runGit(['merge-base', base, head], { cwd }) !== base) {
    throw new Error('线上版本与目标版本没有可自动部署的前进关系，请手动核验');
  }
  const paths = runGit(['diff', '--no-renames', '--name-only', '-z', base, head], { cwd }).split('\0').filter(Boolean);
  if (paths.some((path) => classifyPath(path, rules) === 'manual')) {
    throw new Error('从线上版本到目标提交的完整差异包含高风险路径，需按手动部署流程核验');
  }
  return 'forward';
}

async function main() {
  if (process.argv[2] === 'verify-deploy-range') {
    console.log(verifyDeployRange(process.argv[3], readConfig()));
    return;
  }
  const paused = String(process.env.TRI_AGENT_AUTO_PAUSED || '').trim().toLowerCase() === 'true';
  if (paused) {
    console.log(skipped('TRI_AGENT_AUTO_PAUSED=true，自动接力已暂停').message);
    return;
  }
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const result = await handleAutomation({
    api: new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN }),
    config: readConfig(), eventName: process.env.GITHUB_EVENT_NAME, event,
  });
  console.log(result.message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`自动接力未完成：${error.message}`);
    process.exitCode = 1;
  });
}

// 三工具阶段自动接力。事件仅确定候选对象，写操作前再以 GitHub 当前记录核对。
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { evaluateGate } from './check-tri-agent-gate.mjs';
import { notifyAutomation } from './tri-agent-notify.mjs';
import { findPlanFile, isValidRequireDesignPaths } from './tri-agent-control.mjs';
import { classifyManagement, GATE_CONTEXT, GitHubApi, GitHubApiError, parsePipelineBranch, REQUIRE_DEPLOY_LABEL, runGit } from './tri-agent-lib.mjs';
import {
  classifyPath, classifyPull, deployRules, isDesignDeliveryPr, isRelatedIssuePr, listDeliveryPages, requireDeployLabel,
} from './tri-agent-delivery.mjs';

const SHA = /^[0-9a-f]{40}$/;
const BASE = 'main';
const ISSUE_STEP = 'issue_to_design';
const DESIGN_STEP = 'design_merge_to_code';
const DEPLOY_STEP = 'code_merge_to_deploy';
const CLOSE_STEP = 'code_merge_to_no_deploy_close';
const DESIGN_MERGE_STEP = 'design_auto_merge';
const APPROVE_MERGE = '/tri-agent auto-merge-design';
const PAUSE_MERGE = '/tri-agent hold-design';
const isActionsBot = (user) => user?.type === 'Bot' && user.login === 'github-actions[bot]';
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

async function findBotReceipt(api, number, marker) {
  for (let page = 1; ; page++) {
    const comments = await api.request('GET', `/repos/${api.repo}/issues/${number}/comments?per_page=100&page=${page}`);
    const receipt = comments.find((row) => isActionsBot(row.user)
      && String(row.body || '').startsWith(`${marker}\n`));
    if (receipt) return receipt;
    if (comments.length < 100) return null;
  }
}

async function commentOnce(api, number, marker, message) {
  if (!await findBotReceipt(api, number, marker)) await api.commentIssue(number, `${marker}\n${message}`);
}

// 源对象的工作流串行，先写入一次性登记再调用派发，避免请求响应丢失后重复启动。
// 响应未知时由维护者查询 Actions 后从手动入口恢复。
async function dispatchOnce(api, source, step, workflow, inputs) {
  const marker = `<!-- tri-agent-auto:${step} -->`;
  if (await findBotReceipt(api, source, marker)) return skipped('该来源已登记过自动接力');
  const receipt = await api.commentIssue(source, `${marker}\n已登记一次自动接力（${workflow}）。若 Actions 中查不到对应运行，请核实后使用手动入口续做。`);
  try {
    await api.dispatchWorkflow(workflow, BASE, inputs);
  } catch (error) {
    // GitHub 明确拒绝请求时没有运行可重复启动。响应未知时保留登记，交给维护者核对 Actions。
    if (step === DESIGN_STEP && error instanceof GitHubApiError
        && [400, 401, 403, 404, 422, 429].includes(error.status) && positiveNumber(receipt?.id)) {
      await api.request('DELETE', `/repos/${api.repo}/issues/comments/${receipt.id}`);
    }
    throw error;
  }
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
  if (!await findBotReceipt(api, issueNumber, marker)) {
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
  const current = await api.getPull(pr.number);
  if (!current || current.merged !== true || current.merge_commit_sha !== pr.merge_commit_sha
      || current.head?.sha !== pr.head.sha || classifyManagement(current).issue_number !== issueNumber
      || !await hasGreenChecks(api, pr.head.sha)) return skipped('关联 PR 或原合并 HEAD 的门禁已变化');
  await api.closeIssue(issueNumber);
  return { outcome: 'closed', message: `Issue #${issueNumber} 无需部署，已关闭` };
}

async function hasGreenChecks(api, sha) {
  const statuses = (await api.getCombinedStatus(sha)).statuses;
  return ['ci', GATE_CONTEXT].every((context) => statuses?.find((row) => row.context === context)?.state === 'success');
}

async function dispatchDesign(api, pr, number, alert) {
  try {
    if (await hasOpenPipelinePr(api, number, ['code'])) return skipped('Issue 已有打开的代码 PR');
    return await dispatchOnce(api, pr.number, DESIGN_STEP, 'tri-agent-dev.yml', {
      action: 'implement_code', issue_number: String(number),
    });
  } catch (error) {
    await alert('handoff_failed', pr.number, pr.head.sha, number);
    throw error;
  }
}

async function designAuthorization(api, issueNumber, rule) {
  if (!await eligibleIssue(api, issueNumber)) return false;
  const comments = await api.listIssueComments(issueNumber);
  const latest = comments.filter((comment) => comment?.user?.type === 'User'
      && allowed(rule.allowed_approvers, comment.user.login)
      && positiveNumber(comment.id) && [APPROVE_MERGE, PAUSE_MERGE].includes(comment.body?.trim()))
    .sort((a, b) => b.id - a.id)[0];
  return latest?.body.trim() === APPROVE_MERGE;
}

// GitHub 计算合并性是异步的。只等待同一个仍可操作的 PR，不追随新 HEAD、base 或纳管元数据。
function sameOpenDesign(current, original) {
  return current?.number === original.number && current.state === 'open' && current.draft === false && !current.merged
    && current.body === original.body && current.changed_files === original.changedFiles
    && current.base?.ref === BASE && current.base?.sha === original.baseSha
    && current.base?.repo?.full_name === original.repo
    && current.head?.sha === original.headSha && current.head?.ref === original.headRef
    && current.head?.repo?.full_name === original.repo;
}

function mergeabilityUnknown(pr) {
  return pr.mergeable === null || pr.mergeable_state === 'unknown';
}

async function readDesignMergeability(api, original, current, waitForRetry) {
  for (let attempt = 0; attempt < 3 && sameOpenDesign(current, original) && mergeabilityUnknown(current); attempt++) {
    await waitForRetry(2000);
    current = await api.getPull(original.number);
  }
  return current;
}

async function designMergeBlock(pr, alert, issueNumber) {
  if (mergeabilityUnknown(pr)) return skipped('GitHub 尚未算出可合并性，等待后可重跑合并检查');
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    await alert('merge_conflict', pr.number, pr.head.sha, issueNumber);
    return skipped('设计 PR 有冲突，等待人工解决');
  }
  if (pr.mergeable !== true || !['clean', 'unstable'].includes(pr.mergeable_state)) {
    return skipped('GitHub 尚未确认可合并，或有其他合并限制');
  }
  return null;
}

export async function mergeApprovedDesign({
  api, config, prNumber, sha, paused = false, alert = async () => {}, waitForRetry = wait,
}) {
  const merge = config.automation?.[DESIGN_MERGE_STEP];
  const handoff = config.automation?.[DESIGN_STEP];
  if (paused || merge?.enabled !== true) return skipped('设计自动合并未启用或自动接力已暂停');
  if (handoff?.enabled !== true) return skipped('设计自动合并要求同时启用 design_merge_to_code 开发接力');
  if (!positiveNumber(prNumber) || !SHA.test(sha || '')) return skipped('缺少有效 PR 编号或 HEAD');
  const pr = await api.getPull(prNumber);
  const meta = classifyManagement(pr);
  if (pr.number !== prNumber || pr.base?.ref !== BASE || pr.base?.repo?.full_name !== api.repo
      || pr.head?.repo?.full_name !== api.repo || pr.head.sha !== sha || !meta.managed || meta.error
      || meta.phase !== 'design' || !meta.branch_rule || !positiveNumber(meta.issue_number)) {
    return skipped('PR 当前 HEAD 或纳管身份不符合设计自动合并条件');
  }
  const issueNumber = meta.issue_number;
  const plan = meta.plan_path;
  if (typeof plan !== 'string' || !new RegExp(`^docs/plans/issue-${issueNumber}-[A-Za-z0-9_-]+[.]md$`).test(plan)) {
    return skipped('PR 未登记该议题对应的方案文件');
  }
  const marker = `<!-- tri-agent-auto:${DESIGN_MERGE_STEP}:${sha} -->`;
  if (pr.merged) {
    if (!isActionsBot(pr.merged_by) || !SHA.test(pr.merge_commit_sha || '')
        || !await findBotReceipt(api, prNumber, marker) || !await eligibleIssue(api, issueNumber)) {
      return skipped('已合并 PR 缺少本流程的可信合并登记');
    }
    if (!await api.hasNormalFile(plan, pr.merge_commit_sha)) return skipped('实际合并提交缺少登记的方案文件');
    return dispatchDesign(api, pr, issueNumber, alert);
  }
  if (pr.state !== 'open' || pr.draft !== false || !await designAuthorization(api, issueNumber, merge)) {
    return skipped('设计 PR 为草稿、未打开或缺少维护者授权');
  }
  const files = await api.getPullFiles(prNumber);
  if (pr.changed_files !== 1 || files.length !== 1 || files[0]?.filename !== plan || files[0].previous_filename
      || !['added', 'modified'].includes(files[0].status) || !await api.hasNormalFile(plan, sha)) {
    return skipped('设计 PR 必须仅新增或修改登记的普通 Markdown 方案文件');
  }
  if (!await hasGreenChecks(api, sha)) return skipped('当前 HEAD 尚未取得双绿');
  const gate = await evaluateGate({ api, prNumber, expectedSha: sha, config });
  if (gate.state !== 'success' || !gate.managed || gate.overridden || gate.approved?.length !== 2
      || gate.review_epoch !== meta.review_epoch) return skipped('当前有效轮次没有两份真实批准');
  const original = {
    number: prNumber, repo: api.repo, body: pr.body, changedFiles: pr.changed_files,
    baseSha: pr.base.sha, headSha: sha, headRef: pr.head.ref,
  };
  const ready = await readDesignMergeability(api, original, pr, waitForRetry);
  if (!sameOpenDesign(ready, original)) return skipped('等待合并性期间 PR 已变化，跳过合并');
  const initialBlock = await designMergeBlock(ready, alert, issueNumber);
  if (initialBlock) return initialBlock;
  await commentOnce(api, prNumber, marker, `已核对设计自动合并资格：HEAD ${sha}，关联议题 #${issueNumber}。`);
  const current = await readDesignMergeability(api, original, await api.getPull(prNumber), waitForRetry);
  if (!sameOpenDesign(current, original)
      || !await designAuthorization(api, issueNumber, merge) || !await hasGreenChecks(api, sha)) {
    return skipped('设计 PR、授权或检查状态已变化，跳过合并');
  }
  const finalBlock = await designMergeBlock(current, alert, issueNumber);
  if (finalBlock) return finalBlock;
  let merged;
  try {
    merged = await api.squashPull(prNumber, sha, issueNumber);
    if (merged?.merged !== true || !SHA.test(merged.sha || '')) throw new Error('GitHub 未确认设计 PR 已合并');
  } catch (error) {
    await alert('merge_failed', prNumber, sha, issueNumber);
    throw error;
  }
  const confirmed = await api.getPull(prNumber);
  if (confirmed.merged !== true || confirmed.merge_commit_sha !== merged.sha || confirmed.head?.sha !== sha
      || !isActionsBot(confirmed.merged_by) || !await api.hasNormalFile(plan, merged.sha)) {
    await alert('handoff_failed', prNumber, sha, issueNumber);
    throw new Error('设计已提交合并，尚无法确认实际合并记录；可重跑接力检查');
  }
  return dispatchDesign(api, confirmed, issueNumber, alert);
}

export async function handleAutomation({
  api, config, eventName, event, paused = false, findPlan = findPlanFile, cwd = process.cwd(), alert = async () => {},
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
  const deployRule = automation?.[DEPLOY_STEP];
  const closeRule = automation?.[CLOSE_STEP];
  const designRule = automation?.[DESIGN_STEP];
  const permitted = (rule) => rule?.enabled === true && allowed(rule.allowed_mergers, pr.merged_by?.login);
  if (design ? !permitted(designRule) : !permitted(deployRule) && !permitted(closeRule)) {
    return skipped('阶段接力未启用或合并者不在白名单');
  }
  const number = management.issue_number;
  const issue = await eligibleIssue(api, number);
  if (!issue) return skipped('关联 Issue 不是打开状态的需求');
  if (!await hasGreenChecks(api, pr.head.sha)) return skipped('PR 合并前的 head 缺少 CI 或双审门禁通过状态');
  if (design) {
    if (!findPlan(number)) return skipped('main 尚无对应方案文件');
    return dispatchDesign(api, pr, number, alert);
  }

  const rules = deployRules(config);
  const requiresDeploy = requireDeployLabel(issue);
  const classification = await classifyPull(api, pr, await api.getPullFiles(pr.number), rules);
  if (classification === 'no-deploy') {
    if (!permitted(closeRule)) return skipped('免部署关单未启用或合并者不在白名单');
    if (requiresDeploy) return remindManualDeploy(api, number, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
    return closeWithoutDeploy(api, number, pr, rules);
  }
  if (!permitted(deployRule)) return skipped('自动部署未启用或合并者不在白名单');
  if (classification === 'manual') return remindManualDeploy(api, number, pr, '涉及高风险路径');
  return dispatchOnce(api, pr.number, DEPLOY_STEP, 'deploy.yml', {
    issue_numbers: String(number), auto_merge_sha: pr.merge_commit_sha,
    skip_agents: String(deployRule.skip_agents !== false),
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
  const api = new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const alert = (kind, pr, sha, issue) => notifyAutomation({ api, kind, pr, sha, issue });
  const config = readConfig();
  if (process.argv[2] === 'merge-design' && !/^[1-9][0-9]*$/.test(event.inputs?.pr_number || '')) {
    throw new Error('PR 编号无效');
  }
  const result = process.argv[2] === 'merge-design'
    ? await mergeApprovedDesign({ api, config, prNumber: Number(event.inputs?.pr_number), sha: event.inputs?.head_sha, alert })
    : await handleAutomation({ api, config, eventName: process.env.GITHUB_EVENT_NAME, event, alert });
  console.log(result.message);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`自动接力未完成：${error.message}`);
    process.exitCode = 1;
  });
}

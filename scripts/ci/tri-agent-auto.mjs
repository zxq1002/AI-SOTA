// 三工具阶段自动接力。事件仅确定候选对象，写操作前再以 GitHub 当前记录核对。
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { evaluateGate } from './check-tri-agent-gate.mjs';
import { notifyAutomation, reviewResumeStalledMarker } from './tri-agent-notify.mjs';
import { findPlanFile, isValidRequireDesignPaths } from './tri-agent-control.mjs';
import {
  AGENTS,
  RETRYABLE_REVIEWER_ERRORS,
  appendEventBestEffort,
  appendEventsStepSummaryBestEffort,
  classifyManagement,
  findLatestArchiveState,
  GATE_CONTEXT,
  GitHubApi,
  GitHubApiError,
  legalReviewers,
  parseManualVerification,
  parsePipelineBranch,
  renderUpstreamDispatchMarker,
  REQUIRE_DEPLOY_LABEL,
  resolveReviewAutoResumeConfig,
  runGit,
} from './tri-agent-lib.mjs';
import {
  classifyPath, classifyPull, codeAutoMergeScope, deployRules, isDesignDeliveryPr, isRelatedIssuePr, listDeliveryPages, requireDeployLabel,
} from './tri-agent-delivery.mjs';

const SHA = /^[0-9a-f]{40}$/;
const BASE = 'main';
const ISSUE_STEP = 'issue_to_design';
const DESIGN_STEP = 'design_merge_to_code';
const DEPLOY_STEP = 'code_merge_to_deploy';
const CLOSE_STEP = 'code_merge_to_no_deploy_close';
const DESIGN_MERGE_STEP = 'design_auto_merge';
const CODE_MERGE_STEP = 'code_auto_merge';
const MERGE_COMMANDS = {
  design: ['/tri-agent auto-merge-design', '/tri-agent hold-design'],
  code: ['/tri-agent auto-merge-code', '/tri-agent hold-code'],
};
const MANUAL_CODE = '/tri-agent manual-code';
const RESUME_AUTO_CODE = '/tri-agent resume-auto-code';
const BUILDER_COMMAND_RE = {
  code: /^\/tri-agent code-builder (codex|antigravity|opencode|default)$/i,
  design: /^\/tri-agent design-builder (codex|antigravity|opencode|default)$/i,
};

export function parseBuilderCommand(body, phase) {
  if (typeof body !== 'string' || !Object.hasOwn(BUILDER_COMMAND_RE, phase)) return null;
  const match = BUILDER_COMMAND_RE[phase].exec(body.trim());
  return match ? match[1].toLowerCase() : null;
}

export async function resolveIssueBuilder(api, number, approvers, phase) {
  if (!Array.isArray(approvers) || !approvers.length || !Object.hasOwn(BUILDER_COMMAND_RE, phase)) return null;
  let comments;
  try {
    comments = await api.listIssueComments(number);
  } catch {
    return null;
  }
  const matched = (Array.isArray(comments) ? comments : [])
    .filter((comment) => comment?.user?.type === 'User'
      && allowed(approvers, comment.user.login)
      && positiveNumber(comment.id)
      && parseBuilderCommand(comment.body, phase) !== null)
    .sort((a, b) => b.id - a.id);
  if (!matched.length) return null;
  const latest = parseBuilderCommand(matched[0].body, phase);
  return latest === 'default' ? null : latest;
}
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

// 两个自动接力 Job 都只检出可信 main，浅克隆以 HEAD 作为主干基线。
function builderLockFailure(runLockCheck = spawnSync) {
  try {
    const check = runLockCheck('python3', [
      'scripts/ci/check-builder-test-lock.py', '--workdir', '.', '--main-ref', 'HEAD',
      '--fingerprint-script', 'scripts/builder-test/fingerprint.py',
    ], { encoding: 'utf8', timeout: 30000 });
    if (check.error || check.signal) return { reason: 'preflight_error' };
    // 缺少锁文件时 Python 可能在 git archive 阶段退出，仅向 stderr 写诊断。
    if (check.status === 3 && !check.stdout?.trim()) return { reason: 'lock_unavailable' };
    const result = JSON.parse(check.stdout);
    if (check.status === 0 && result.status === 'MATCH') return null;
    if (result.status === 'DEPENDENCY_MISMATCH' || result.status === 'LOCK_UNAVAILABLE') {
      const reason = typeof result.reason === 'string' && /^([a-z_]{1,64})(?::|$)/.exec(result.reason)?.[1];
      return { reason: reason || result.status.toLowerCase(), main: result.main_deps_hash, lock: result.lock_deps_hash };
    }
  } catch {
    // 不转发子进程输出、异常正文或私有路径。
  }
  return { reason: 'preflight_error' };
}

// 源对象的工作流串行，先写入一次性登记再调用派发，避免请求响应丢失后重复启动。
// 响应未知时由维护者查询 Actions 后从手动入口恢复。
async function dispatchOnce(api, source, step, workflow, inputs, { effectiveBuilder = '', alert, runLockCheck } = {}) {
  const marker = `<!-- tri-agent-auto:${step} -->`;
  if (await findBotReceipt(api, source, marker)) return skipped('该来源已登记过自动接力');
  if (inputs.action === 'implement_code') {
    const failure = builderLockFailure(runLockCheck);
    if (failure) {
      const { reason, main, lock } = failure;
      const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : '-';
      await alert('builder_deps_lock_blocked', step === DESIGN_STEP ? source : null, '', Number(inputs.issue_number), {
        stage: step, reason, dedupeKey: [step, reason, hash(main), hash(lock)].join(':'),
      });
      return skipped(`受控自测依赖锁预检未通过（reason=${reason}），未登记或派发代码任务`);
    }
  }
  const builderNote = effectiveBuilder ? `，builder=${effectiveBuilder}` : '';
  const receipt = await api.commentIssue(source, `${marker}\n已登记一次自动接力（${workflow}${builderNote}）。若 Actions 中查不到对应运行，请核实后使用手动入口续做。`);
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

async function closeWithoutDeploy(api, issueNumber, pr, rules, { eventsFile = '' } = {}) {
  const defer = async (blocking) => {
    const numbers = blocking.map((number) => `#${number}`).join('、');
    const reason = `无需生产部署，但仍有其他打开或尚未确认部署的关联 PR（${numbers}），保持 Issue 打开`;
    await commentOnce(api, issueNumber, `<!-- tri-agent-auto:no-deploy-deferred:${pr.number} -->`, `PR #${pr.number} ${reason}。`);
    return skipped(reason);
  };
  const holdForManualVerification = async (state) => {
    const items = state.pendingItems.map((item) => `- ${String(item || '（未填写核验项）').replace(/[\r\n]+/g, ' ').replace(/[`<>@]/g, ' ').trim().slice(0, 200) || '（未填写核验项）'}`).join('\n');
    await commentOnce(api, issueNumber, `<!-- tri-agent-auto:manual-verification-pending:${pr.number} -->`,
      `PR #${pr.number}（合并提交 ${pr.merge_commit_sha}）属于免部署变更，但关联 Issue #${issueNumber} 的「维护者预核验」段仍有未确认项，保持打开：\n${items}\n请完成核验并将对应 \`- [ ]\` 改为 \`- [x]\` 后按手册人工关闭本 Issue；自动关单不会绕过部署前人工核验。`);
    return skipped('关联 Issue 存在未确认人工核验项，保持打开待维护者核验');
  };
  const blocked = await scanBlockingPrs(api, issueNumber, pr, rules);
  if (blocked.length) return defer(blocked);

  const marker = `<!-- tri-agent-auto:no-deploy-close:${pr.number} -->`;
  if (!await findBotReceipt(api, issueNumber, marker)) {
    const issue = await eligibleIssue(api, issueNumber);
    if (!issue) return skipped('关联 Issue 已关闭或不再符合关单条件');
    const manual = parseManualVerification(issue.body);
    if (manual.pending) return holdForManualVerification(manual);
    if (requireDeployLabel(issue)) return remindManualDeploy(api, issueNumber, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
    await api.commentIssue(issueNumber,
      `${marker}
PR #${pr.number}（合并提交 ${pr.merge_commit_sha}）只修改非运行时文件或版本号；原提交的 CI 和 tri-agent-gate 均已通过，无需生产部署。`);
  }

  const finalBlocked = await scanBlockingPrs(api, issueNumber, pr, rules);
  if (finalBlocked.length) return defer(finalBlocked);
  const latest = await eligibleIssue(api, issueNumber);
  if (!latest) return skipped('关联 Issue 已关闭或不再符合关单条件');
  const latestManual = parseManualVerification(latest.body);
  if (latestManual.pending) return holdForManualVerification(latestManual);
  if (requireDeployLabel(latest)) return remindManualDeploy(api, issueNumber, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
  const current = await api.getPull(pr.number);
  if (!current || current.merged !== true || current.merge_commit_sha !== pr.merge_commit_sha
      || current.head?.sha !== pr.head.sha || classifyManagement(current).issue_number !== issueNumber
      || !await hasGreenChecks(api, pr.head.sha)) return skipped('关联 PR 或原合并 HEAD 的门禁已变化');
  await api.closeIssue(issueNumber);
  if (eventsFile) {
    const meta = classifyManagement(pr);
    appendEventBestEffort(eventsFile, {
      event: 'issue_closed',
      issue: issueNumber,
      pr: pr.number,
      head_sha: pr.head?.sha || null,
      phase: 'deploy',
      stage: 'close',
      actor_type: 'bot',
      builder: meta.builder || null,
      trigger_type: 'no_deploy_close',
      outcome: 'closed',
      detail: {
        close_mode: 'no_deploy',
        classification: 'no-deploy',
        merge_commit_sha: pr.merge_commit_sha || null,
        job: 'dispatch',
      },
    });
  }
  return { outcome: 'closed', message: `Issue #${issueNumber} 无需部署，已关闭` };
}

async function hasGreenChecks(api, sha) {
  const statuses = (await api.getCombinedStatus(sha)).statuses;
  return ['ci', GATE_CONTEXT].every((context) => statuses?.find((row) => row.context === context)?.state === 'success');
}

async function dispatchDesign(api, pr, number, alert, handoffRule, config = null, { eventsFile = '', runLockCheck } = {}) {
  try {
    if (await hasOpenPipelinePr(api, number, ['code'])) return skipped('Issue 已有打开的代码 PR');
    if (await latestMaintainerCommand(api, number, handoffRule.allowed_mergers, [MANUAL_CODE, RESUME_AUTO_CODE]) === MANUAL_CODE) {
      await commentOnce(api, number, `<!-- tri-agent-auto:manual-code:${pr.number} -->`,
        `设计 PR #${pr.number} 已合并。本 Issue 已选择人工开发；请创建标准 feat/issue-${number}-* 分支及代码 PR，并按手册完成纳管与双审。`);
      return skipped('维护者已选择人工开发，跳过自动 Builder');
    }
    const overrideBuilder = await resolveIssueBuilder(api, number, handoffRule.allowed_mergers, 'code');
    const effectiveBuilder = overrideBuilder || config?.defaults?.code_builder || '';
    const res = await dispatchOnce(api, pr.number, DESIGN_STEP, 'tri-agent-dev.yml', {
      action: 'implement_code', issue_number: String(number),
      ...(overrideBuilder ? { builder: overrideBuilder } : {}),
    }, { effectiveBuilder, alert, runLockCheck });
    if (res.outcome === 'dispatched' && eventsFile) {
      appendEventBestEffort(eventsFile, {
        event: 'auto_handoff_dispatched',
        issue: number,
        pr: pr.number,
        head_sha: pr.head?.sha || null,
        phase: 'code',
        stage: 'build',
        actor_type: 'bot',
        builder: effectiveBuilder || null,
        trigger_type: 'auto_design_handoff',
        outcome: 'dispatched',
        detail: { dispatch_source: 'design_merge_to_code', job: 'dispatch' },
      });
    }
    return res;
  } catch (error) {
    await alert('handoff_failed', pr.number, pr.head.sha, number);
    throw error;
  }
}

async function latestMaintainerComment(api, number, approvers, commands, requireComplete = false) {
  const comments = await api.listIssueComments(number, { requireComplete });
  return comments.filter((comment) => comment?.user?.type === 'User'
      && allowed(approvers, comment.user.login)
      && positiveNumber(comment.id) && commands.includes(comment.body?.trim()))
    .sort((a, b) => b.id - a.id)[0];
}

async function latestMaintainerCommand(api, number, approvers, commands) {
  return (await latestMaintainerComment(api, number, approvers, commands))?.body.trim();
}

async function mergeAuthorized(api, number, rule, phase, commentId = null) {
  const commands = MERGE_COMMANDS[phase];
  if (!await eligibleIssue(api, number)) return false;
  const latest = await latestMaintainerComment(api, number, rule.allowed_approvers, commands, true);
  return latest?.body.trim() === commands[0] && (commentId === null || latest.id === commentId);
}

function matchesAuthorizationPull(pr, repo, number, phase) {
  if (pr?.state !== 'open' || pr.draft !== false || pr.base?.ref !== BASE
      || pr.base?.repo?.full_name !== repo || pr.head?.repo?.full_name !== repo) return false;
  const meta = classifyManagement(pr);
  return meta.managed && !meta.error && meta.branch_rule && meta.issue_number === number && meta.phase === phase;
}

async function dispatchIssueAuthorization(api, config, event, { eventsFile = '' } = {}) {
  const { issue, comment } = event;
  const number = issue?.number;
  if (event.action !== 'created' || issue?.pull_request || !positiveNumber(number)
      || !positiveNumber(comment?.id) || comment.user?.type !== 'User' || typeof comment.body !== 'string') {
    return skipped('事件不是 Issue 上的维护者授权留言');
  }
  const phase = Object.keys(MERGE_COMMANDS).find((key) => comment.body.trim() === MERGE_COMMANDS[key][0]);
  if (!phase) return skipped('留言不是自动合并授权命令');
  const merge = config.automation?.[phase === 'design' ? DESIGN_MERGE_STEP : CODE_MERGE_STEP];
  if (merge?.enabled !== true || (phase === 'design' && config.automation?.[DESIGN_STEP]?.enabled !== true)
      || !allowed(merge.allowed_approvers, comment.user.login)) {
    return skipped('本阶段自动合并未启用或留言者不在授权白名单');
  }
  if (!await mergeAuthorized(api, number, merge, phase, comment.id)) return skipped('授权留言已撤回或不再是当前授权');
  const candidates = [];
  const readPage = (page) => api.request('GET', `/repos/${api.repo}/pulls?state=open&base=${BASE}&per_page=100&page=${page}`);
  for await (const rows of listDeliveryPages(readPage)) {
    for (const pr of rows) {
      if (matchesAuthorizationPull(pr, api.repo, number, phase)) candidates.push(pr.number);
    }
  }
  if (candidates.length !== 1 || !positiveNumber(candidates[0])) return skipped('未找到唯一对应的纳管 PR');
  const pr = await api.getPull(candidates[0]);
  if (pr?.number !== candidates[0] || !matchesAuthorizationPull(pr, api.repo, number, phase) || !SHA.test(pr.head?.sha || '')) {
    return skipped('对应 PR 的当前状态或 HEAD 无法确认');
  }
  const inputs = { pr_number: String(pr.number), head_sha: pr.head.sha, authorization_comment_id: String(comment.id) };
  await api.dispatchWorkflow('tri-agent-auto.yml', BASE, inputs);
  if (eventsFile) {
    appendEventBestEffort(eventsFile, {
      event: 'auto_handoff_dispatched',
      issue: number,
      pr: pr.number,
      head_sha: pr.head.sha,
      phase,
      stage: 'auto_merge',
      actor_type: 'human',
      trigger_type: 'auto_merge',
      outcome: 'dispatched',
      detail: { dispatch_source: 'authorization', job: 'authorization' },
    });
  }
  return { outcome: 'dispatched', message: `已派发 PR #${pr.number} 的合并检查`, inputs };
}

async function finishCodeMerge(api, pr, number, config, alert, { eventsFile = '' } = {}) {
  const issue = await eligibleIssue(api, number);
  if (!issue || !await hasGreenChecks(api, pr.head.sha)) return skipped('关单前关联 Issue 或原合并 HEAD 的门禁已变化');
  const rules = deployRules(config);
  const classification = await classifyPull(api, pr, await api.getPullFiles(pr.number), rules);
  if (classification === 'no-deploy' && !requireDeployLabel(issue)) {
    if (config.automation?.[CLOSE_STEP]?.enabled !== true) {
      await commentOnce(api, pr.number, `<!-- tri-agent-auto:manual-close:${pr.merge_commit_sha} -->`,
        `代码已合并，无需生产部署。免部署自动关单未启用，请核对全部关联变更后手动处理 Issue #${number}。`);
      return skipped('代码已合并，免部署关单未启用');
    }
    return closeWithoutDeploy(api, number, pr, rules, { eventsFile });
  }
  await commentOnce(api, pr.number, `<!-- tri-agent-auto:code-awaits-deploy:${pr.merge_commit_sha} -->`,
    `代码已合并，等待人工发布。Issue #${number} 保持打开，合并提交：${pr.merge_commit_sha}。`);
  await alert('deployment_required', pr.number, pr.head.sha, number, { mergeSha: pr.merge_commit_sha });
  return { outcome: 'awaits-deploy', message: '代码已合并，等待人工部署' };
}

// GitHub 计算合并性是异步的。只等待同一个仍可操作的 PR，不追随新 HEAD、base 或纳管元数据。
function sameOpenPull(current, original) {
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

async function readMergeability(api, original, current, waitForRetry) {
  for (let attempt = 0; attempt < 3 && sameOpenPull(current, original) && mergeabilityUnknown(current); attempt++) {
    await waitForRetry(2000);
    current = await api.getPull(original.number);
  }
  return current;
}

const closingIssueBlock = '请移除 GitHub 自动关单关联并使用 Relates to 引用';

async function reportCodeBlocks(api, original, reasons) {
  const { number, headSha } = original;
  if (!sameOpenPull(await api.getPull(number), original)) return skipped('PR 已变化，跳过阻塞留言');
  const run = process.env.GITHUB_RUN_ID;
  const link = /^\d+$/.test(run) ? `[查看 Actions 运行记录](https://github.com/${api.repo}/actions/runs/${run})` : '';
  const lines = [`### 自动合并已暂停 · \`${headSha}\``, ''];
  let length = 0;
  for (const [i, reason] of reasons.entries()) {
    length += reason.length + 3;
    if (length > 50000) {
      lines.push(`- 另有 ${reasons.length - i} 项，请查看运行日志。`);
      break;
    }
    lines.push(`- ${reason}`);
  }
  lines.push('', '请修订后重新检查，或由维护者核对上述限制后人工合并。');
  if (link) lines.push('', link);
  await commentOnce(api, number, `<!-- tri-agent-auto:code-blocked:${headSha} -->`, lines.join('\n'));
  return skipped(reasons.join('\n'));
}

async function mergeBlock(api, pr, alert, issueNumber, phase) {
  if (mergeabilityUnknown(pr)) return skipped('GitHub 尚未算出可合并性，等待后可重跑合并检查');
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    if (phase === 'code') {
      await commentOnce(api, pr.number, `<!-- tri-agent-auto:code-conflict:${pr.head.sha} -->`,
        '当前提交与 main 存在合并冲突。请人工解决冲突并推送新提交，再核对 CI 和双审；此检查不计入自动修订次数。');
    }
    await alert(phase === 'code' ? 'code_merge_conflict' : 'merge_conflict', pr.number, pr.head.sha, issueNumber);
    return skipped('PR 有冲突，等待人工解决');
  }
  if (pr.mergeable !== true || !['clean', 'unstable'].includes(pr.mergeable_state)) {
    return skipped('GitHub 尚未确认可合并，或有其他合并限制');
  }
  return null;
}

export function mergeApprovedDesign(options) {
  return mergeApprovedPull({ ...options, expectedPhase: 'design' });
}

export async function mergeApprovedPull({
  api, config, prNumber, sha, paused = false, alert = async () => {}, waitForRetry = wait, expectedPhase = null,
  authorizationCommentId = null, runLockCheck, eventsFile = process.env.TRI_AGENT_EVENTS_FILE ?? '',
}) {
  if (paused || (config.automation?.[DESIGN_MERGE_STEP]?.enabled !== true && config.automation?.[CODE_MERGE_STEP]?.enabled !== true)) {
    return skipped('设计和代码自动合并未启用或自动接力已暂停');
  }
  if (!positiveNumber(prNumber) || !SHA.test(sha || '') || (authorizationCommentId !== null && !positiveNumber(authorizationCommentId))) {
    return skipped('缺少有效 PR 编号、HEAD 或授权留言编号');
  }
  const pr = await api.getPull(prNumber);
  const meta = classifyManagement(pr);
  if (pr.number !== prNumber || pr.base?.ref !== BASE || pr.base?.repo?.full_name !== api.repo
      || pr.head?.repo?.full_name !== api.repo || pr.head.sha !== sha || !meta.managed || meta.error
      || !Object.hasOwn(MERGE_COMMANDS, meta.phase) || (expectedPhase && meta.phase !== expectedPhase)
      || !meta.branch_rule || !positiveNumber(meta.issue_number)) {
    return skipped('PR 当前 HEAD 或纳管身份不符合自动合并条件');
  }
  const phase = meta.phase;
  const design = phase === 'design';
  const step = design ? DESIGN_MERGE_STEP : CODE_MERGE_STEP;
  const merge = config.automation?.[step];
  const handoff = config.automation?.[DESIGN_STEP];
  if (merge?.enabled !== true) return skipped(`${design ? '设计' : '代码'}自动合并未启用`);
  if (design && handoff?.enabled !== true) return skipped('设计自动合并要求同时启用 design_merge_to_code 开发接力');
  const issueNumber = meta.issue_number;
  const plan = meta.plan_path;
  if (design && (typeof plan !== 'string' || !new RegExp(`^docs/plans/issue-${issueNumber}-[A-Za-z0-9_-]+[.]md$`).test(plan))) {
    return skipped('PR 未登记该议题对应的方案文件');
  }
  const marker = `<!-- tri-agent-auto:${step}:${sha}${design ? '' : `:${issueNumber}`} -->`;
  const finishMerge = async (mergedPr) => {
    if (!design) return finishCodeMerge(api, mergedPr, issueNumber, config, alert, { eventsFile });
    if (!await api.hasNormalFile(plan, mergedPr.merge_commit_sha)) return skipped('实际合并提交缺少登记的方案文件');
    return dispatchDesign(api, mergedPr, issueNumber, alert, handoff, config, { eventsFile, runLockCheck });
  };
  if (pr.merged) {
    if (!isActionsBot(pr.merged_by) || !SHA.test(pr.merge_commit_sha || '')
        || !await findBotReceipt(api, prNumber, marker) || !await eligibleIssue(api, issueNumber)) {
      return skipped('已合并 PR 缺少本流程的可信合并登记');
    }
    return finishMerge(pr);
  }
  if (pr.state !== 'open' || pr.draft !== false) return skipped('PR 为草稿或未打开');
  const authorized = await mergeAuthorized(api, issueNumber, merge, phase, authorizationCommentId);
  if (authorizationCommentId !== null && !authorized) return skipped('PR 缺少当前有效的维护者授权');
  if (design && !authorized) return skipped('设计 PR 缺少维护者授权');
  if (!design && !await eligibleIssue(api, issueNumber)) return skipped('关联 Issue 未打开');
  const original = {
    number: prNumber, repo: api.repo, body: pr.body, changedFiles: pr.changed_files,
    baseSha: pr.base.sha, headSha: sha, headRef: pr.head.ref,
  };
  const ready = await readMergeability(api, original, pr, waitForRetry);
  if (!sameOpenPull(ready, original)) return skipped('等待合并性期间 PR 已变化，跳过合并');
  const initialBlock = await mergeBlock(api, ready, alert, issueNumber, phase);
  if (initialBlock) return initialBlock;
  if (!authorized) return skipped('代码 PR 缺少维护者授权');
  const mainSha = await api.getBranchHead(BASE);
  if (!SHA.test(mainSha || '')) return skipped('无法核实当前 main，跳过合并');
  const files = await api.getPullFiles(prNumber);
  if (design) {
    if (pr.changed_files !== 1 || files.length !== 1 || files[0]?.filename !== plan || files[0].previous_filename
        || !['added', 'modified'].includes(files[0].status) || !await api.hasNormalFile(plan, sha)) {
      return skipped('设计 PR 必须仅新增或修改登记的普通 Markdown 方案文件');
    }
  }
  if (!await hasGreenChecks(api, sha)) return skipped('当前 HEAD 尚未取得双绿');
  const gate = await evaluateGate({ api, prNumber, expectedSha: sha, config });
  if (gate.state !== 'success' || !gate.managed || gate.overridden || gate.approved?.length !== 2
      || gate.review_epoch !== meta.review_epoch) return skipped('当前有效轮次没有两份真实批准');
  if (!design) {
    const reasons = await codeAutoMergeScope(api, pr, files, config, mainSha);
    if (await api.hasClosingIssueLinks(prNumber)) reasons.push(closingIssueBlock);
    if (reasons.length) return reportCodeBlocks(api, original, reasons);
  }
  await commentOnce(api, prNumber, marker, `已核对自动合并资格：HEAD ${sha}，关联议题 #${issueNumber}。`);
  const current = await readMergeability(api, original, await api.getPull(prNumber), waitForRetry);
  if (!sameOpenPull(current, original) || !await hasGreenChecks(api, sha)) {
    return skipped(`${design ? '设计' : '代码'} PR 或检查状态已变化，跳过合并`);
  }
  if (!design && await api.hasClosingIssueLinks(prNumber)) return reportCodeBlocks(api, original, [closingIssueBlock]);
  const finalBlock = await mergeBlock(api, current, alert, issueNumber, phase);
  if (finalBlock) return finalBlock;
  if (await api.getBranchHead(BASE) !== mainSha) return skipped('当前 main 已变化，重新核验后再合并');
  // 授权可独立撤回。完成其他远端检查后，在发出合并请求前最后回读。
  if (!await mergeAuthorized(api, issueNumber, merge, phase, authorizationCommentId)) return skipped('当前授权已变化，跳过合并');
  let merged;
  try {
    merged = await api.squashPull(prNumber, sha, issueNumber, phase);
    if (merged?.merged !== true || !SHA.test(merged.sha || '')) throw new Error(`GitHub 未确认${design ? '设计' : '代码'} PR 已合并`);
  } catch (error) {
    await alert(design ? 'merge_failed' : 'code_merge_failed', prNumber, sha, issueNumber);
    throw error;
  }
  const confirmed = await api.getPull(prNumber);
  if (confirmed.merged !== true || confirmed.merge_commit_sha !== merged.sha || confirmed.head?.sha !== sha
      || !isActionsBot(confirmed.merged_by)) {
    await alert('handoff_failed', prNumber, sha, issueNumber);
    throw new Error('已提交合并，尚无法确认实际合并记录；可重跑接力检查');
  }
  if (eventsFile) {
    appendEventBestEffort(eventsFile, {
      event: 'pr_merged',
      issue: issueNumber,
      pr: prNumber,
      head_sha: sha,
      phase,
      stage: 'auto_merge',
      actor_type: 'bot',
      builder: meta.builder || null,
      trigger_type: 'auto_merge',
      outcome: 'merged',
      detail: {
        merge_mode: 'auto',
        merge_commit_sha: confirmed.merge_commit_sha,
        job: 'merge-approved',
      },
    });
  }
  return finishMerge(confirmed);
}

export async function handleAutomation({
  api, config, eventName, event, paused = false, findPlan = findPlanFile, cwd = process.cwd(), runLockCheck, alert = async () => {},
  eventsFile = process.env.TRI_AGENT_EVENTS_FILE ?? '',
}) {
  if (paused) return skipped('TRI_AGENT_AUTO_PAUSED=true，自动接力已暂停');
  if (event.repository?.full_name !== api.repo) return skipped('事件仓库不匹配');
  if (eventName === 'issue_comment') return dispatchIssueAuthorization(api, config, event, { eventsFile });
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
    const targetPhase = hasLite ? 'code' : 'design';
    const overrideBuilder = await resolveIssueBuilder(api, number, rule.allowed_authors, targetPhase);
    const effectiveBuilder = overrideBuilder || config?.defaults?.[hasLite ? 'code_builder' : 'design_builder'] || '';
    const res = await dispatchOnce(api, number, ISSUE_STEP, 'tri-agent-dev.yml', {
      issue_number: String(number), action: hasLite ? 'implement_code' : 'draft_design',
      ...(hasLite ? { skip_design: 'true' } : {}),
      ...(overrideBuilder ? { builder: overrideBuilder } : {}),
    }, { effectiveBuilder, alert, runLockCheck });
    if (res.outcome === 'dispatched' && eventsFile) {
      appendEventBestEffort(eventsFile, {
        event: 'auto_handoff_dispatched',
        issue: number,
        phase: targetPhase,
        stage: 'build',
        actor_type: 'bot',
        builder: effectiveBuilder || null,
        trigger_type: 'auto_issue',
        outcome: 'dispatched',
        detail: { dispatch_source: 'issue_to_design', job: 'dispatch' },
      });
    }
    return res;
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
  if (eventsFile) {
    const mergeMode = isActionsBot(pr.merged_by) ? 'auto' : 'human';
    appendEventBestEffort(eventsFile, {
      event: 'pr_merged',
      issue: number,
      pr: pr.number,
      head_sha: pr.head.sha,
      phase: management.phase,
      stage: 'auto_merge',
      actor_type: mergeMode === 'auto' ? 'bot' : 'human',
      builder: management.builder || null,
      trigger_type: mergeMode === 'auto' ? 'auto_merge' : 'manual_merge',
      outcome: 'merged',
      detail: {
        merge_mode: mergeMode,
        merge_commit_sha: pr.merge_commit_sha,
        job: 'dispatch',
      },
    });
    if (mergeMode === 'human') {
      appendEventBestEffort(eventsFile, {
        event: 'human_intervention',
        issue: number,
        pr: pr.number,
        head_sha: pr.head.sha,
        phase: management.phase,
        stage: 'auto_merge',
        actor_type: 'human',
        builder: management.builder || null,
        trigger_type: 'manual_merge',
        outcome: 'recorded',
        detail: {
          intervention_kind: 'manual_merge',
          merge_mode: 'human',
          merge_commit_sha: pr.merge_commit_sha,
          job: 'dispatch',
        },
      });
    }
  }
  if (design) {
    if (!findPlan(number)) return skipped('main 尚无对应方案文件');
    return dispatchDesign(api, pr, number, alert, designRule, config, { eventsFile, runLockCheck });
  }

  const rules = deployRules(config);
  const requiresDeploy = requireDeployLabel(issue);
  const classification = await classifyPull(api, pr, await api.getPullFiles(pr.number), rules);
  if (classification === 'no-deploy') {
    if (!permitted(closeRule)) return skipped('免部署关单未启用或合并者不在白名单');
    if (requiresDeploy) return remindManualDeploy(api, number, pr, `关联 Issue 带有 ${REQUIRE_DEPLOY_LABEL} 标签`);
    return closeWithoutDeploy(api, number, pr, rules, { eventsFile });
  }
  if (!permitted(deployRule)) return skipped('生产发布仅支持人工触发，等待维护者选定窗口发布');
  const reason = classification === 'manual' ? '涉及高风险路径' : '已停用自动部署';
  return remindManualDeploy(api, number, pr, reason);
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

const ACTIVE_RUN_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];
const RUN_TITLE_RE = /^tri-agent:(draft_design|implement_code|review_pr|supplement_design):issue=(\d+):pr=(\d+)$/;
export const DISPATCH_CONFIRM_GRACE_MS = 10 * 60 * 1000;
export const MAX_DISPATCH_ATTEMPTS_PER_RETRY = 2;
const DISPATCH_CLOCK_SKEW_MS = 60 * 1000;
const MAX_RECENT_RUN_PAGES = 5;
const NON_RETRYABLE_DISPATCH_STATUSES = new Set([400, 401, 403, 404, 422]);
const RETRYABLE_DISPATCH_REJECTION_STATUSES = new Set([429]);

async function inspectDispatchedResumeRuns(api, { prNumber, sinceMs }) {
  const root = `/repos/${api.repo}/actions`;
  let completedMatch = null;
  let reachedBeforeCutoff = false;
  try {
    for (let page = 1; page <= MAX_RECENT_RUN_PAGES; page++) {
      const data = await api.request(
        'GET',
        `${root}/workflows/tri-agent-dev.yml/runs?branch=${BASE}&event=workflow_dispatch&per_page=100&page=${page}`,
      );
      const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
      for (const run of runs) {
        if (run?.path && run.path !== '.github/workflows/tri-agent-dev.yml') continue;
        const createdMs = Date.parse(run?.created_at || '');
        if (!Number.isFinite(createdMs)) {
          return { state: 'unconfirmed', reason: 'invalid_run_timestamp' };
        }
        if (createdMs < sinceMs) {
          reachedBeforeCutoff = true;
          break;
        }
        const match = RUN_TITLE_RE.exec(String(run?.display_title || ''));
        if (!match) {
          return { state: 'unconfirmed', reason: 'unparseable_run_title' };
        }
        if (match[1] === 'review_pr' && Number(match[3]) === prNumber) {
          if (run.status !== 'completed') {
            return { state: 'active', run };
          }
          if (!completedMatch) completedMatch = run;
        }
      }
      if (reachedBeforeCutoff || runs.length < 100) {
        break;
      }
      if (page === MAX_RECENT_RUN_PAGES) {
        return { state: 'unconfirmed', reason: 'runs_window_truncated' };
      }
    }
  } catch {
    return { state: 'unconfirmed', reason: 'runs_api_error' };
  }
  if (completedMatch) {
    return { state: 'completed_without_archive', run: completedMatch };
  }
  return { state: 'not_found' };
}

async function loadActiveDevRuns(api) {
  const seen = new Set();
  const active = [];
  const root = `/repos/${api.repo}/actions`;
  for (const status of ACTIVE_RUN_STATUSES) {
    const pages = (page) => api.request(
      'GET',
      `${root}/workflows/tri-agent-dev.yml/runs?branch=${BASE}&event=workflow_dispatch&status=${status}&per_page=100&page=${page}`,
    ).then((row) => row?.workflow_runs || []);
    for await (const runs of listDeliveryPages(pages)) {
      for (const run of runs) {
        if (!positiveNumber(run?.id) || seen.has(run.id)) continue;
        if (run.path && run.path !== '.github/workflows/tri-agent-dev.yml') continue;
        seen.add(run.id);
        active.push(run);
      }
    }
  }
  return active;
}

function hasActiveDevRunForPull(activeRuns, prNumber, issueNumber) {
  for (const run of activeRuns) {
    const match = RUN_TITLE_RE.exec(String(run.display_title || ''));
    // 标题无法解析时 Fail-Closed，视为可能冲突以防重入。
    if (!match) return true;
    const runIssue = Number(match[2]);
    const runPr = Number(match[3]);
    if (runPr > 0 && runPr === prNumber) return true;
    if (runIssue > 0 && runIssue === issueNumber) return true;
  }
  return false;
}

function isResumeCandidatePull(pr, repo) {
  if (!pr || pr.state !== 'open' || pr.draft !== false
      || pr.base?.ref !== BASE
      || pr.base?.repo?.full_name !== repo
      || pr.head?.repo?.full_name !== repo
      || !SHA.test(pr.head?.sha || '')) {
    return null;
  }
  const meta = classifyManagement(pr);
  if (!meta.managed || meta.error || !meta.branch_rule
      || !positiveNumber(meta.issue_number)
      || !AGENTS.includes(meta.builder)) {
    return null;
  }
  return meta;
}

/**
 * 低频定时巡检暂停的双审 PR，按分级退避窗口与上限幂等派发受控 review_pr 续跑。
 * - 无开放纳管待续跑 PR 时秒级退出。
 * - 任一缺失 Reviewer 属不可自动重试错误（auth_error/permission_error/other）时直接跳过转人工。
 * - 达到自动重试上限时硬停并发送去重人工介入告警。
 * - 派发前检查在途评审运行、双回执齐备与幂等键 PR + head_sha + review_epoch + retry_count。
 */
export async function resumePausedReviews({
  api,
  config,
  paused = false,
  now = Date.now(),
  alert = async () => {},
  runId = Number(process.env.GITHUB_RUN_ID || 0),
  runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1),
  eventsFile = process.env.TRI_AGENT_EVENTS_FILE ?? '',
  dispatchConfirmGraceMs = DISPATCH_CONFIRM_GRACE_MS,
} = {}) {
  const result = { outcome: 'ok', scanned: 0, dispatched: [], exhausted: [], stalled: [], skipped: [], errors: [], message: '' };
  if (paused) {
    result.outcome = 'skipped';
    result.message = 'TRI_AGENT_AUTO_PAUSED=true，自动续跑巡检已暂停';
    return result;
  }
  const resumeConfig = resolveReviewAutoResumeConfig(config);
  if (!resumeConfig.enabled) {
    result.outcome = 'skipped';
    result.message = 'review_auto_resume 未启用，跳过自动续跑巡检';
    return result;
  }
  const nowMs = Number(now);
  if (!Number.isFinite(nowMs)) throw new Error('自动续跑巡检缺少有效当前时间戳');

  const candidates = [];
  const readPage = (page) => api.request('GET', `/repos/${api.repo}/pulls?state=open&base=${BASE}&per_page=100&page=${page}`);
  for await (const rows of listDeliveryPages(readPage)) {
    for (const pr of rows) {
      const meta = isResumeCandidatePull(pr, api.repo);
      if (meta) candidates.push({ pr, meta });
    }
  }
  result.scanned = candidates.length;
  if (!candidates.length) {
    result.message = '无开放纳管 PR，自动续跑巡检快速退出';
    return result;
  }

  let activeRunsCache = null;
  const getActiveRuns = async () => {
    if (activeRunsCache === null) activeRunsCache = await loadActiveDevRuns(api);
    return activeRunsCache;
  };

  for (const { pr, meta } of candidates) {
    try {
      const comments = await api.listIssueComments(pr.number, { requireComplete: true });
      const latestArchive = findLatestArchiveState(comments);
      if (!latestArchive.found || latestArchive.invalid || latestArchive.legacy || latestArchive.marker?.status !== 'paused') {
        result.skipped.push({ pr: pr.number, reason: 'not_paused' });
        continue;
      }
      const marker = latestArchive.marker;
      const currentEpoch = meta.review_epoch ?? null;
      if (marker.pr_number !== pr.number || marker.head_sha !== pr.head.sha || marker.review_epoch !== currentEpoch) {
        result.skipped.push({ pr: pr.number, reason: 'stale_pause' });
        continue;
      }
      const reviewers = legalReviewers(meta.builder);
      const uniqueMissing = [...new Set(marker.missing_reviewers)];
      if (!uniqueMissing.length || uniqueMissing.length !== marker.missing_reviewers.length
          || !uniqueMissing.every((r) => reviewers.includes(r))) {
        result.skipped.push({ pr: pr.number, reason: 'invalid_missing_reviewers' });
        continue;
      }
      if (!uniqueMissing.every((r) => RETRYABLE_REVIEWER_ERRORS.has(marker.reviewer_errors[r]))) {
        result.skipped.push({ pr: pr.number, reason: 'non_retryable_error' });
        continue;
      }
      if (marker.auto_retry_count >= resumeConfig.max_retries) {
        await alert('review_resume_exhausted', pr.number, pr.head.sha, meta.issue_number, {
          phase: meta.phase,
          stage: 'review',
          reviewEpoch: currentEpoch || '',
        });
        result.exhausted.push({ pr: pr.number, head_sha: pr.head.sha, review_epoch: currentEpoch, auto_retry_count: marker.auto_retry_count });
        continue;
      }
      const nextRetryMs = marker.next_retry_after_utc ? Date.parse(marker.next_retry_after_utc) : NaN;
      if (!Number.isFinite(nextRetryMs) || nextRetryMs > nowMs) {
        result.skipped.push({ pr: pr.number, reason: 'backoff_active' });
        continue;
      }

      const nextRetryCount = marker.auto_retry_count + 1;
      const epochKey = currentEpoch || '0';
      const stalledMarker = reviewResumeStalledMarker(pr.head.sha, currentEpoch || '', nextRetryCount);
      // 一旦该轮次已发出停派转人工告警标记，后续巡检直接保持停派，绝不再查询或补派，防止与人工重跑冲突。
      if (stalledMarker && comments.some((row) => isActionsBot(row?.user)
        && String(row?.body || '').startsWith(`${stalledMarker}\n`))) {
        result.stalled.push({
          pr: pr.number,
          head_sha: pr.head.sha,
          review_epoch: currentEpoch,
          retry_count: nextRetryCount,
          reason: 'already_stalled',
        });
        continue;
      }
      const idempotencyMarker = `<!-- tri-agent-auto:review-resume:${pr.number}:${pr.head.sha}:${epochKey}:${nextRetryCount} -->`;
      const rejectedMarker = `<!-- tri-agent-auto:review-resume-rejected:${pr.number}:${pr.head.sha}:${epochKey}:${nextRetryCount} -->`;
      const registrations = comments
        .filter((row) => isActionsBot(row?.user)
          && String(row?.body || '').startsWith(`${idempotencyMarker}\n`))
        .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
      const rejections = comments.filter((row) => isActionsBot(row?.user)
        && String(row?.body || '').startsWith(`${rejectedMarker}\n`));
      const totalAttempts = registrations.length + rejections.length;
      let dispatchAttempt = totalAttempts + 1;
      if (registrations.length > 0) {
        const latestReg = registrations[registrations.length - 1];
        const latestRegMs = Date.parse(latestReg?.created_at || '');
        if (!Number.isFinite(latestRegMs)) {
          await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
            phase: meta.phase,
            stage: 'review',
            reviewEpoch: currentEpoch || '',
            retryCount: nextRetryCount,
          });
          result.stalled.push({
            pr: pr.number,
            head_sha: pr.head.sha,
            review_epoch: currentEpoch,
            retry_count: nextRetryCount,
            reason: 'invalid_registration_timestamp',
          });
          continue;
        }
        if (nowMs - latestRegMs < dispatchConfirmGraceMs) {
          result.skipped.push({ pr: pr.number, reason: 'already_dispatched' });
          continue;
        }
        const activeRuns = await getActiveRuns();
        if (hasActiveDevRunForPull(activeRuns, pr.number, meta.issue_number)) {
          result.skipped.push({ pr: pr.number, reason: 'in_flight_run' });
          continue;
        }
        const inspected = await inspectDispatchedResumeRuns(api, {
          prNumber: pr.number,
          sinceMs: latestRegMs - DISPATCH_CLOCK_SKEW_MS,
        });
        if (inspected.state === 'active') {
          result.skipped.push({ pr: pr.number, reason: 'in_flight_run' });
          continue;
        }
        if (inspected.state === 'completed_without_archive') {
          await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
            phase: meta.phase,
            stage: 'review',
            reviewEpoch: currentEpoch || '',
            retryCount: nextRetryCount,
            runId: inspected.run?.id,
          });
          result.stalled.push({
            pr: pr.number,
            head_sha: pr.head.sha,
            review_epoch: currentEpoch,
            retry_count: nextRetryCount,
            reason: 'downstream_unarchived',
            run_id: inspected.run?.id || null,
          });
          continue;
        }
        if (inspected.state === 'unconfirmed') {
          await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
            phase: meta.phase,
            stage: 'review',
            reviewEpoch: currentEpoch || '',
            retryCount: nextRetryCount,
          });
          result.stalled.push({
            pr: pr.number,
            head_sha: pr.head.sha,
            review_epoch: currentEpoch,
            retry_count: nextRetryCount,
            reason: 'dispatch_unconfirmed',
            detail: inspected.reason,
          });
          continue;
        }
        if (totalAttempts >= MAX_DISPATCH_ATTEMPTS_PER_RETRY) {
          await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
            phase: meta.phase,
            stage: 'review',
            reviewEpoch: currentEpoch || '',
            retryCount: nextRetryCount,
          });
          result.stalled.push({
            pr: pr.number,
            head_sha: pr.head.sha,
            review_epoch: currentEpoch,
            retry_count: nextRetryCount,
            reason: 'dispatch_retry_exhausted',
          });
          continue;
        }
        dispatchAttempt = totalAttempts + 1;
      } else {
        if (totalAttempts >= MAX_DISPATCH_ATTEMPTS_PER_RETRY) {
          await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
            phase: meta.phase,
            stage: 'review',
            reviewEpoch: currentEpoch || '',
            retryCount: nextRetryCount,
          });
          result.stalled.push({
            pr: pr.number,
            head_sha: pr.head.sha,
            review_epoch: currentEpoch,
            retry_count: nextRetryCount,
            reason: 'dispatch_retry_exhausted',
          });
          continue;
        }
        const activeRuns = await getActiveRuns();
        if (hasActiveDevRunForPull(activeRuns, pr.number, meta.issue_number)) {
          result.skipped.push({ pr: pr.number, reason: 'in_flight_run' });
          continue;
        }
      }

      // 纵深防御：若双回执已齐备（即便含 blocking > 0）绝不因代码阻塞触发续跑。
      const receiptResults = {};
      let transientFailure = false;
      for (const reviewer of reviewers) {
        const found = await api.findReceipt({
          prNumber: pr.number,
          sha: pr.head.sha,
          phase: meta.phase,
          builder: meta.builder,
          reviewer,
          issueNumber: meta.issue_number,
          minRunId: meta.review_min_run_id,
          minRunAttempt: meta.review_min_run_attempt,
        });
        if (found?.transient) {
          transientFailure = true;
          break;
        }
        receiptResults[reviewer] = found;
      }
      if (transientFailure) {
        result.skipped.push({ pr: pr.number, reason: 'receipt_lookup_transient' });
        continue;
      }
      const stillMissing = reviewers.filter((r) => !receiptResults[r]?.ok);
      if (!stillMissing.length) {
        result.skipped.push({ pr: pr.number, reason: 'receipts_complete' });
        continue;
      }
      if (!stillMissing.every((r) => uniqueMissing.includes(r) && RETRYABLE_REVIEWER_ERRORS.has(marker.reviewer_errors[r]))) {
        result.skipped.push({ pr: pr.number, reason: 'missing_set_drifted' });
        continue;
      }

      if (!positiveNumber(runId) || !positiveNumber(runAttempt)) {
        throw new Error('自动续跑巡检缺少有效的 GITHUB_RUN_ID / GITHUB_RUN_ATTEMPT');
      }
      const freshPr = await api.getPull(pr.number);
      const freshMeta = isResumeCandidatePull(freshPr, api.repo);
      if (!freshMeta || freshPr.head.sha !== marker.head_sha || (freshMeta.review_epoch ?? null) !== currentEpoch) {
        result.skipped.push({ pr: pr.number, reason: 'pr_changed_before_dispatch' });
        continue;
      }

      const upstreamMarker = renderUpstreamDispatchMarker({
        upstream_run_id: runId,
        upstream_run_attempt: runAttempt,
        source: 'review-resume',
        pr_number: pr.number,
        head_sha: pr.head.sha,
        review_epoch: currentEpoch,
        retry_count: nextRetryCount,
      });
      const dispatchNotice = dispatchAttempt > 1
        ? `前次派发经确认未创建下游 Run，执行有界补派 (${dispatchAttempt}/${MAX_DISPATCH_ATTEMPTS_PER_RETRY})：`
        : '已到达退避窗口，';
      const commentBody = [
        idempotencyMarker,
        `${dispatchNotice}正在自动派发第 ${nextRetryCount}/${resumeConfig.max_retries} 次受控 \`review_pr\` 续跑（仅补跑缺失 Reviewer：${stillMissing.join('、')}，保留已有有效回执与阻塞项）。`,
        '',
        `Relates to #${meta.issue_number}`,
        '',
        upstreamMarker,
      ].join('\n');
      const receipt = await api.commentIssue(pr.number, commentBody);
      const commentId = Number(receipt?.id);
      if (!positiveNumber(commentId)) {
        throw new Error(`PR #${pr.number} 自动续跑登记评论未返回有效 comment_id`);
      }
      const inputs = {
        action: 'review_pr',
        pr_number: String(pr.number),
        upstream_comment_id: String(commentId),
      };
      try {
        await api.dispatchWorkflow('tri-agent-dev.yml', BASE, inputs);
      } catch (error) {
        if (error instanceof GitHubApiError
            && (NON_RETRYABLE_DISPATCH_STATUSES.has(error.status)
              || RETRYABLE_DISPATCH_REJECTION_STATUSES.has(error.status))) {
          if (positiveNumber(commentId)) {
            try {
              await api.request('DELETE', `/repos/${api.repo}/issues/comments/${commentId}`);
            } catch {
              // 删除临时登记失败不阻断后续停派状态或失败计数持久化。
            }
          }
          const nonRetryable = NON_RETRYABLE_DISPATCH_STATUSES.has(error.status);
          if (nonRetryable || dispatchAttempt >= MAX_DISPATCH_ATTEMPTS_PER_RETRY) {
            await alert('review_resume_stalled', pr.number, pr.head.sha, meta.issue_number, {
              phase: meta.phase,
              stage: 'review',
              reviewEpoch: currentEpoch || '',
              retryCount: nextRetryCount,
            });
            result.stalled.push({
              pr: pr.number,
              head_sha: pr.head.sha,
              review_epoch: currentEpoch,
              retry_count: nextRetryCount,
              reason: nonRetryable ? 'dispatch_rejected' : 'dispatch_retry_exhausted',
              status: error.status,
            });
          } else {
            try {
              await api.commentIssue(
                pr.number,
                `${rejectedMarker}\n自动续跑派发被限流拒绝（HTTP ${error.status}，尝试 ${dispatchAttempt}/${MAX_DISPATCH_ATTEMPTS_PER_RETRY}），保留失败计数以限制后续补派。`,
              );
            } catch {
              // 仅尽力持久化计数；不影响本次错误上报。
            }
          }
        }
        throw error;
      }
      if (eventsFile) {
        appendEventBestEffort(eventsFile, {
          event: 'auto_handoff_dispatched',
          issue: meta.issue_number,
          pr: pr.number,
          head_sha: pr.head.sha,
          phase: meta.phase,
          stage: 'review',
          actor_type: 'bot',
          builder: meta.builder,
          trigger_type: 'auto_review_resume',
          run_id: runId,
          run_attempt: runAttempt,
          outcome: 'dispatched',
          detail: {
            dispatch_source: 'review-resume',
            missing_reviewers: stillMissing,
            auto_retry_count: nextRetryCount,
            review_epoch: currentEpoch,
            job: 'resume-paused-reviews',
          },
        });
      }
      result.dispatched.push({
        pr: pr.number,
        head_sha: pr.head.sha,
        review_epoch: currentEpoch,
        retry_count: nextRetryCount,
        dispatch_attempt: dispatchAttempt,
        missing_reviewers: stillMissing,
      });
    } catch (error) {
      result.errors.push({ pr: pr.number, message: error.message });
    }
  }

  result.message = `自动续跑巡检完成：扫描 ${result.scanned} 个开放纳管 PR，派发 ${result.dispatched.length} 个，达上限硬停 ${result.exhausted.length} 个，派发滞留转人工 ${result.stalled.length} 个，跳过 ${result.skipped.length} 个，异常 ${result.errors.length} 个`;
  return result;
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
  const api = new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const alert = (kind, pr, sha, issue, options) => notifyAutomation({ api, kind, pr, sha, issue, ...options });
  const config = readConfig();
  if (process.argv[2] === 'resume-paused-reviews') {
    try {
      const result = await resumePausedReviews({ api, config, paused, alert });
      console.log(result.message);
      if (result.errors.length) {
        for (const err of result.errors) console.warn(`PR #${err.pr} 巡检异常：${err.message}`);
      }
    } finally {
      if (process.env.TRI_AGENT_EVENTS_FILE) {
        appendEventsStepSummaryBestEffort(process.env.TRI_AGENT_EVENTS_FILE, { title: '三工具自动续跑巡检事件摘要' });
      }
    }
    return;
  }
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (process.argv[2] === 'merge-approved' && !/^[1-9][0-9]*$/.test(event.inputs?.pr_number || '')) {
    throw new Error('PR 编号无效');
  }
  const commentId = event.inputs?.authorization_comment_id;
  if (process.argv[2] === 'merge-approved' && commentId && !/^[1-9][0-9]*$/.test(commentId)) {
    throw new Error('授权留言编号无效');
  }
  try {
    const result = process.argv[2] === 'merge-approved'
      ? await mergeApprovedPull({ api, config, prNumber: Number(event.inputs?.pr_number), sha: event.inputs?.head_sha, alert,
        authorizationCommentId: commentId ? Number(commentId) : null })
      : await handleAutomation({ api, config, eventName: process.env.GITHUB_EVENT_NAME, event, alert });
    console.log(result.message);
  } finally {
    if (process.env.TRI_AGENT_EVENTS_FILE) {
      appendEventsStepSummaryBestEffort(process.env.TRI_AGENT_EVENTS_FILE, { title: '三工具自动接力事件摘要' });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`自动接力未完成：${error.message}`);
    process.exitCode = 1;
  });
}

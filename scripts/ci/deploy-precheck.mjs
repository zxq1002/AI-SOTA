#!/usr/bin/env node
/**
 * 部署前人工核验检查点（纯 Node.js 零 npm 依赖）。
 *
 * 规则（与 docs/tri-agent-dev-workflow.md §7 一致）：
 * 1. 业务目录按发布差异独立确认 target_sha。Issue 核验仅识别关联 Issue「维护者预核验」段落中的 Markdown 复选框；存在未勾选 `- [ ]` 即阻断部署。
 * 2. 无该段、无复选框或自由文本“无”均视为无待人工核验项，避免误拦常规发布。
 * 3. 自动范围以只读 Actions API 查找最近一次 `deploy` Job 成功的 deploy.yml 运行 head_sha 作为
 *    当前已验收提交，不读取生产凭据、不执行额外生产操作；`issue_numbers` 手工指定时优先使用。
 * 4. 显式强制跳过默认关闭；启用时仅跳过人工核验检查点，并在运行摘要及关联 Issue 留下审计记录。
 * 5. 正常拦截与检查失败只使 precheck 失败，deploy 被跳过，不触发 report-deploy-failure 告警。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { appendEventBestEffort, appendEventsStepSummaryBestEffort, GitHubApi, parseManualVerification } from './tri-agent-lib.mjs';
import { discoverReleaseIssues, parseIssueNumbers, releaseCommits } from './verify-deploy-issues.mjs';

export const DEPLOY_WORKFLOW_PATH = '.github/workflows/deploy.yml';
const SHA = /^[0-9a-f]{40}$/;

function safeInline(value, max = 300) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f`<>@]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function normalizeSkipReason(value) {
  return safeInline(value, 500);
}

export function isTruthyInput(value) {
  return String(value ?? '').trim().toLowerCase() === 'true';
}

export function formatRunUrl(env = process.env) {
  const direct = String(env.RUN_URL || '').trim();
  if (/^https?:\/\/[^\s]+$/.test(direct)) return direct;
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  const runId = String(env.GITHUB_RUN_ID || '').trim();
  const server = String(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  if (repo && /^[1-9][0-9]*$/.test(runId)) return `${server}/${repo}/actions/runs/${runId}`;
  return '';
}

async function listWorkflowRunJobs(api, repo, runId) {
  const jobs = [];
  for (let page = 1; page <= 5; page += 1) {
    const data = await api.request('GET', `/repos/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`);
    if (!data || !Array.isArray(data.jobs) || data.jobs.length > 100) {
      throw new Error(`读取部署运行 #${runId} 的 Job 列表响应不完整`);
    }
    jobs.push(...data.jobs);
    if (data.jobs.length < 100) {
      if (Number.isInteger(data.total_count) && data.total_count > jobs.length) {
        throw new Error(`部署运行 #${runId} 的 Job 列表不完整`);
      }
      return jobs;
    }
  }
  throw new Error(`部署运行 #${runId} 的 Job 列表超出分页上限`);
}

/**
 * 只读定位当前已验收提交：最近一次 deploy Job 成功的 deploy.yml 运行 head_sha。
 * 生产发布仅允许 main 的 workflow_dispatch 且目标 SHA 必须等于触发 SHA，
 * 因此成功 deploy Job 的 head_sha 即该次验收提交；不依赖 verify-issues 是否成功。
 */
export async function findPreviousAcceptedSha({ api, repo, currentRunId = 0, maxPages = 10 }) {
  if (typeof repo !== 'string' || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error('缺少有效的 GITHUB_REPOSITORY');
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error('部署运行记录分页上限无效');
  const currentId = Number.isSafeInteger(Number(currentRunId)) && Number(currentRunId) > 0 ? Number(currentRunId) : 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await api.request(
      'GET',
      `/repos/${repo}/actions/workflows/${encodeURIComponent(DEPLOY_WORKFLOW_PATH)}/runs?branch=main&event=workflow_dispatch&per_page=100&page=${page}`,
    );
    if (!data || !Array.isArray(data.workflow_runs) || data.workflow_runs.length > 100) {
      throw new Error('读取部署工作流运行记录响应不完整');
    }
    const runs = data.workflow_runs;
    if (!runs.length) return null;
    for (const run of runs) {
      if (!run || !Number.isSafeInteger(run.id) || run.id < 1) throw new Error('部署工作流运行记录缺少有效编号');
      if (run.id === currentId) continue;
      if (run.path !== DEPLOY_WORKFLOW_PATH || run.event !== 'workflow_dispatch' || run.head_branch !== 'main') continue;
      if (run.status !== 'completed') continue;
      if (!SHA.test(run.head_sha || '')) throw new Error(`部署运行 #${run.id} 缺少有效 head_sha`);
      const jobs = await listWorkflowRunJobs(api, repo, run.id);
      const deployJob = jobs.find((job) => job?.name === 'deploy');
      if (deployJob?.conclusion === 'success') return run.head_sha;
    }
    if (runs.length < 100) return null;
  }
  throw new Error(`部署工作流运行记录超过 ${maxPages} 页，无法确认当前已验收提交`);
}

async function fetchPrecheckIssues({ api, numbers, manual = false }) {
  const issues = [];
  const skipped = [];
  for (const number of numbers) {
    let issue;
    try {
      issue = await api.getIssue(number);
    } catch (error) {
      throw new Error(`读取 Issue #${number} 失败：${error.message}`);
    }
    if (issue?.number !== number) throw new Error(`Issue #${number} 身份无法确认`);
    if (issue.pull_request) {
      if (manual) throw new Error(`#${number} 是 PR，不是需求 Issue`);
      skipped.push({ number, reason: 'PR 不是需求 Issue' });
      continue;
    }
    if (issue.state !== 'open') {
      skipped.push({ number, reason: '已关闭' });
      continue;
    }
    issues.push(issue);
  }
  return { issues, skipped };
}

async function locateIssuesFromBaseline({ api, repo, targetSha, previousSha, cwd = process.cwd() }) {
  if (!SHA.test(targetSha || '')) throw new Error('部署目标提交 SHA 无效，无法自动识别关联 Issue');
  if (!SHA.test(previousSha || '')) throw new Error('缺少有效的已验收提交基线');
  let commits;
  try {
    commits = releaseCommits(previousSha, targetSha, cwd);
  } catch (error) {
    throw new Error(`无法确认部署提交范围（${previousSha.slice(0, 7)}..${targetSha.slice(0, 7)}）：${error.message}`);
  }
  if (!commits.size) {
    return { mode: 'discover', issues: [], skipped: [], previousSha, issueNumbers: [] };
  }
  const discovered = await discoverReleaseIssues({
    api: (path, options) => api.request(options?.method || 'GET', path, options),
    repo, commits,
  });
  const numbers = [...discovered.keys()].sort((a, b) => a - b);
  const { issues, skipped } = await fetchPrecheckIssues({ api, numbers, manual: false });
  return { mode: 'discover', issues, skipped, previousSha, issueNumbers: numbers };
}

export async function locateAssociatedIssues({
  api, repo, targetSha, issueInput = '', cwd = process.cwd(), currentRunId = 0, maxPages = 10,
}) {
  const raw = String(issueInput || '').trim();
  if (raw) {
    const numbers = parseIssueNumbers(raw);
    if (!numbers.length) throw new Error('手工指定的 Issue 编号无效');
    const { issues, skipped } = await fetchPrecheckIssues({ api, numbers, manual: true });
    return { mode: 'manual', issues, skipped, previousSha: null, issueNumbers: numbers };
  }
  if (!SHA.test(targetSha || '')) throw new Error('部署目标提交 SHA 无效，无法自动识别关联 Issue');
  const previousSha = await findPreviousAcceptedSha({ api, repo, currentRunId, maxPages });
  if (!previousSha) {
    throw new Error('未找到上次成功的 deploy 工作流记录，无法只读确认当前已验收提交；请填写 issue_numbers，或由维护者显式启用强制跳过并记录原因');
  }
  return locateIssuesFromBaseline({ api, repo, targetSha, previousSha, cwd });
}

function modeLabel(located, targetSha) {
  if (located.mode === 'manual') {
    return `手工指定 issue_numbers（${located.issueNumbers.map((number) => `#${number}`).join('、') || '无'}）`;
  }
  return `自动范围（${located.previousSha ? `${located.previousSha.slice(0, 7)}..${targetSha.slice(0, 7)}` : '未确认基线'}）`;
}

// 按两个发布树的净差异核对，禁用重命名折叠以同时覆盖移入和移出。
const BUSINESS_DIRS = ['src/routes', 'src/services', 'src/views', 'public/js'];
const BUSINESS_FILES = ['src/app.js', 'src/lib/http-cache.js'];

function confirmBusinessScope(located, targetSha, explicit, cwd) {
  const { previousSha } = located;
  if (!previousSha) {
    if (!explicit) throw new Error('无法确定业务变更范围，请核对线上版本并显式填写完整 target_sha');
    return '基线未知，维护者已显式确认 target_sha';
  }
  let paths;
  try {
    // 自动定位 Issue 时已经校验过历史，手填编号时复用相同校验。
    if (located.mode === 'manual') releaseCommits(previousSha, targetSha, cwd);
    paths = execFileSync('git', [
      'diff', '--no-renames', '--name-only', '-z', previousSha, targetSha, '--', ...BUSINESS_DIRS, ...BUSINESS_FILES,
    ], { cwd, encoding: 'utf8', stdio: 'pipe' }).split('\0').filter(Boolean);
  } catch (cause) {
    const message = `无法核实部署历史或业务差异（${previousSha}..${targetSha}）`;
    if (located.mode === 'manual' && explicit) return message + '，已手填 Issue 并显式确认 target_sha';
    throw new Error(message + '，请核对线上版本、指定 issue_numbers 并显式填写 target_sha', { cause });
  }
  const changed = BUSINESS_DIRS.filter((dir) => paths.some((p) => p === dir || p.startsWith(dir + '/')));
  changed.push(...BUSINESS_FILES.filter((file) => paths.includes(file)));
  const scope = `${previousSha.slice(0, 7)}..${targetSha.slice(0, 7)}（${changed.join('、') || '业务范围无变更'}）`;
  if (changed.length && !explicit) {
    throw new Error(`${scope}。请核对上述差异，再显式填写 target_sha=${targetSha}`);
  }
  return `${scope}，${explicit ? '已显式确认 target_sha' : '无需填写 target_sha'}`;
}

export async function runDeployPrecheck({
  env = process.env, api, repo = env.GITHUB_REPOSITORY, cwd = process.cwd(),
  now = () => new Date().toISOString(), maxPages = 10,
  eventsFile = env.TRI_AGENT_EVENTS_FILE ?? '',
} = {}) {
  const startedMs = Date.now();
  if (!api) {
    api = new GitHubApi({ repo, token: env.GITHUB_TOKEN || env.GH_TOKEN });
  }
  const targetInput = String(env.TARGET_SHA || '');
  const triggerSha = String(env.GITHUB_SHA || '').trim();
  const targetSha = targetInput || triggerSha;
  if (!SHA.test(targetSha || '')) throw new Error('缺少有效的部署目标提交 SHA');
  if (triggerSha && targetSha !== triggerSha) {
    throw new Error('部署目标提交与本次触发提交不一致，拒绝执行部署前检查');
  }
  const forceSkip = isTruthyInput(env.SKIP_MANUAL_VERIFICATION);
  const reason = normalizeSkipReason(env.SKIP_MANUAL_VERIFICATION_REASON);
  const actor = String(env.GITHUB_ACTOR || env.GITHUB_TRIGGERING_ACTOR || '').trim();
  const runUrl = formatRunUrl(env);
  const currentRunId = Number(env.GITHUB_RUN_ID || 0);
  const checkedAt = now();

  let located;
  let locationError = null;
  const manualInput = Boolean(String(env.ISSUE_NUMBERS || '').trim());
  if (manualInput) {
    // 手工 issue_numbers 写错、指向 PR 或读取失败必须 Fail-Closed，不因强制跳过而放行。
    located = await locateAssociatedIssues({
      api, repo, targetSha, issueInput: env.ISSUE_NUMBERS, cwd, currentRunId, maxPages,
    });
  } else if (forceSkip) {
    // 仅自动基线定位阶段允许在显式强制跳过时降级；基线确定后的 Issue 发现/读取/身份校验失败仍阻断。
    let baseline = null;
    try {
      baseline = await findPreviousAcceptedSha({ api, repo, currentRunId, maxPages });
    } catch (error) {
      locationError = error;
    }
    if (!locationError && !baseline) {
      locationError = new Error('未找到上次成功的 deploy 工作流记录，无法只读确认当前已验收提交；请填写 issue_numbers，或由维护者显式启用强制跳过并记录原因');
    }
    if (locationError) {
      located = { mode: 'discover', issues: [], skipped: [], issueNumbers: [], previousSha: null };
    } else {
      located = await locateIssuesFromBaseline({ api, repo, targetSha, previousSha: baseline, cwd });
    }
  } else {
    located = await locateAssociatedIssues({
      api, repo, targetSha, issueInput: env.ISSUE_NUMBERS, cwd, currentRunId, maxPages,
    });
  }
  // 手填编号仅缩小 Issue 检查范围，不能代替对整个发布范围的确认。
  if (manualInput) {
    try {
      located.previousSha = await findPreviousAcceptedSha({ api, repo, currentRunId, maxPages });
    } catch (error) {
      if (!targetInput) throw new Error('无法查询部署基线，请核对线上版本并显式填写 target_sha', { cause: error });
    }
  }
  const scope = confirmBusinessScope(located, targetSha, Boolean(targetInput), cwd);
  const verified = located.issues.map((issue) => ({
    number: issue.number,
    ...parseManualVerification(issue.body),
  }));
  const pendingIssues = verified.filter((entry) => entry.pending);
  const rangeLines = [`- 定位方式：${modeLabel(located, targetSha)}`, `- 业务范围：${scope}`];

  if (forceSkip) {
    if (!runUrl) throw new Error('缺少运行链接，无法写入强制跳过审计');
    if (!actor) throw new Error('缺少触发者，无法写入强制跳过审计');
    const marker = `<!-- tri-agent-deploy:manual-verification-skip:${currentRunId || 0} -->`;
    const pendingText = pendingIssues.length
      ? pendingIssues.map((entry) => `- Issue #${entry.number}：${entry.pendingItems.map((item) => `\`${safeInline(item, 200) || '（未填写核验项）'}\``).join('、')}`).join('\n')
      : '- 无未确认人工核验项';
    const body = [
      marker,
      '### 部署前人工核验已由维护者强制跳过',
      '',
      `- 触发者：\`${safeInline(actor)}\``,
      `- 时间：\`${checkedAt}\``,
      `- 运行记录：[查看运行](${runUrl})`,
      `- 目标提交：\`${targetSha}\``,
      ...rangeLines,
      `- 跳过原因：${reason ? safeInline(reason) : '（未填写）'}`,
      ...(locationError ? [`- 关联 Issue 定位未完成：${safeInline(locationError.message)}`] : []),
      '',
      pendingText,
      '',
      '本次仅跳过部署前人工核验检查点；目标提交核对、测试、健康检查与既有回滚/关单逻辑仍按原流程执行。',
    ].join('\n');
    const commentTargets = pendingIssues.map((entry) => entry.number);
    for (const number of commentTargets) {
      const existing = typeof api.listIssueComments === 'function' ? await api.listIssueComments(number) : [];
      const posted = Array.isArray(existing) && existing.some((row) => row?.user?.type === 'Bot'
        && row.user.login === 'github-actions[bot]'
        && String(row?.body || '').startsWith(`${marker}\n`));
      if (!posted) await api.commentIssue(number, body);
    }
    const associatedText = verified.length
      ? verified.map((entry) => `#${entry.number}`).join('、')
      : (locationError ? '未能定位（见定位未完成说明）' : '无');
    const summary = [
      '## 部署前人工核验：强制跳过',
      `- 触发者：\`${safeInline(actor)}\``,
      `- 时间：\`${checkedAt}\``,
      `- 运行记录：${runUrl}`,
      `- 目标提交：\`${targetSha}\``,
      ...rangeLines,
      `- 关联 Issue：${associatedText}`,
      `- 跳过原因：${safeInline(reason) || '（未填写）'}`,
      ...(locationError ? [`- 关联 Issue 定位未完成：${safeInline(locationError.message)}`] : []),
      pendingIssues.length
        ? `- 被跳过的未确认项：\n${pendingIssues.map((entry) => `  - Issue #${entry.number}：${entry.pendingItems.map((item) => safeInline(item, 200) || '（未填写核验项）').join('；')}`).join('\n')}`
        : '- 被跳过的未确认项：无',
      `- 已回写审计评论的待核验关联 Issue：${commentTargets.length
        ? commentTargets.map((number) => `#${number}`).join('、')
        : (locationError ? '无（未定位到打开的关联 Issue，仅运行摘要/日志留痕）' : '无（无待核验项，不写入 Issue 评论）')}`,
    ].join('\n');
    if (eventsFile) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const issueIds = verified.map((entry) => entry.number);
      const targets = issueIds.length ? issueIds : [null];
      for (const issueId of targets) {
        appendEventBestEffort(eventsFile, {
          event: 'deploy_precheck',
          issue: issueId,
          head_sha: targetSha,
          phase: 'deploy',
          stage: 'precheck',
          actor_type: 'human',
          trigger_type: 'manual_force_skip',
          duration_ms: durationMs,
          outcome: 'forced-skip',
          detail: {
            deploy_mode: located.mode,
            previous_sha: located.previousSha,
            target_sha: targetSha,
            force_skip: true,
            pending_verification_count: pendingIssues.length,
            associated_issues: issueIds,
            job: 'precheck',
          },
        });
      }
      appendEventBestEffort(eventsFile, {
        event: 'human_intervention',
        issue: issueIds.length === 1 ? issueIds[0] : null,
        head_sha: targetSha,
        phase: 'deploy',
        stage: 'precheck',
        actor_type: 'human',
        trigger_type: 'manual_force_skip',
        outcome: 'recorded',
        detail: {
          intervention_kind: 'manual_force_skip',
          force_skip: true,
          pending_verification_count: pendingIssues.length,
          associated_issues: issueIds,
          job: 'precheck',
        },
      });
    }
    return {
      ok: true, outcome: 'forced-skip', targetSha, mode: located.mode, previousSha: located.previousSha,
      issueNumbers: verified.map((entry) => entry.number), pendingIssues, skipped: located.skipped,
      reason, actor, runUrl, checkedAt, marker, summary,
      locationError: locationError ? locationError.message : null,
    };
  }

  if (pendingIssues.length) {
    const summary = [
      '## 部署前人工核验：阻断部署',
      `- 关联 Issue：${verified.map((entry) => `#${entry.number}`).join('、')}`,
      ...rangeLines,
      `- 目标提交：\`${targetSha}\``,
      '',
      '### 待确认项',
      ...pendingIssues.map((entry) => `- Issue #${entry.number}：\n${entry.pendingItems.map((item) => `  - ${safeInline(item, 200) || '（未填写核验项）'}`).join('\n')}`),
      '',
      '请在 Issue「维护者预核验」段完成核验并将对应 `- [ ]` 改为 `- [x]` 后重新触发部署；确需绕过时由维护者在工作流显式启用强制跳过并填写原因。此次正常拦截不触发生产部署故障告警。',
    ].join('\n');
    if (eventsFile) {
      const durationMs = Math.max(0, Date.now() - startedMs);
      const issueIds = verified.map((entry) => entry.number);
      for (const issueId of (issueIds.length ? issueIds : [null])) {
        appendEventBestEffort(eventsFile, {
          event: 'deploy_precheck',
          issue: issueId,
          head_sha: targetSha,
          phase: 'deploy',
          stage: 'precheck',
          actor_type: 'human',
          trigger_type: 'manual_deploy',
          duration_ms: durationMs,
          outcome: 'blocked',
          detail: {
            deploy_mode: located.mode,
            previous_sha: located.previousSha,
            target_sha: targetSha,
            force_skip: false,
            pending_verification_count: pendingIssues.length,
            associated_issues: issueIds,
            job: 'precheck',
          },
        });
      }
    }
    return {
      ok: false, outcome: 'blocked', targetSha, mode: located.mode, previousSha: located.previousSha,
      issueNumbers: verified.map((entry) => entry.number), pendingIssues, skipped: located.skipped, summary,
    };
  }

  const summary = [
    '## 部署前人工核验：通过',
    `- 关联 Issue：${verified.length ? verified.map((entry) => `#${entry.number}`).join('、') : '无'}`,
    ...rangeLines,
    `- 目标提交：\`${targetSha}\``,
    '- 结论：关联 Issue 均无未确认的人工核验项',
  ].join('\n');
  if (eventsFile) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const issueIds = verified.map((entry) => entry.number);
    for (const issueId of (issueIds.length ? issueIds : [null])) {
      appendEventBestEffort(eventsFile, {
        event: 'deploy_precheck',
        issue: issueId,
        head_sha: targetSha,
        phase: 'deploy',
        stage: 'precheck',
        actor_type: 'human',
        trigger_type: 'manual_deploy',
        duration_ms: durationMs,
        outcome: 'pass',
        detail: {
          deploy_mode: located.mode,
          previous_sha: located.previousSha,
          target_sha: targetSha,
          force_skip: false,
          pending_verification_count: 0,
          associated_issues: issueIds,
          job: 'precheck',
        },
      });
    }
  }
  return {
    ok: true, outcome: 'pass', targetSha, mode: located.mode, previousSha: located.previousSha,
    issueNumbers: verified.map((entry) => entry.number), pendingIssues: [], skipped: located.skipped, summary,
  };
}

function writeSummary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}

async function main() {
  try {
    const result = await runDeployPrecheck();
    if (result.ok && result.previousSha && process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `previous_sha=${result.previousSha}\n`);
    }
    writeSummary(result.summary);
    if (process.env.TRI_AGENT_EVENTS_FILE) {
      appendEventsStepSummaryBestEffort(process.env.TRI_AGENT_EVENTS_FILE, { title: '部署预检事件摘要' });
    }
    console.log(result.summary);
    if (!result.ok) {
      console.error('❌ 部署前人工核验检查未通过：存在未确认的人工核验项，已阻断部署');
      process.exitCode = 1;
      return;
    }
    console.log(result.outcome === 'forced-skip'
      ? '⚠️ 已按维护者显式指示跳过部署前人工核验检查点，审计记录已写入运行摘要/日志（存在待核验项时同步写入关联 Issue）。'
      : '✅ 部署前人工核验检查通过。');
  } catch (error) {
    const summary = `## 部署前人工核验：检查失败\n\n- 错误：${safeInline(error.message, 500)}\n\n部署已阻断，未触发生产部署故障告警；请按上方原因核对发布范围和关联 Issue 后重试。`;
    writeSummary(summary);
    console.error(`❌ 部署前人工核验检查失败：${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

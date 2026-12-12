// 从可信默认分支巡检研发作业。用 Job 创建时间衡量排队，不把上游步骤耗时算进去。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { classifyManagement, GitHubApi, GitHubApiError } from './tri-agent-lib.mjs';
import { listDeliveryPages } from './tri-agent-delivery.mjs';
import { notifyAutomation } from './tri-agent-notify.mjs';

const waiting = new Set(['queued', 'waiting', 'pending']);
const isId = (id) => Number.isSafeInteger(id) && id > 0;

function queuedModelJob(job, run, cutoff) {
  return isId(job?.id) && job.run_id === run.id && job.run_attempt === run.run_attempt
    && waiting.has(job.status) && Array.isArray(job.labels)
    && job.labels.includes('self-hosted') && job.labels.includes('ai-sota-agent')
    && Date.parse(job.created_at) <= cutoff;
}

async function notificationTarget(api, run) {
  const title = /^tri-agent:(draft_design|implement_code|review_pr|supplement_design):issue=(\d+):pr=(\d+)$/.exec(run.display_title || '');
  if (!title) return null;
  const [, action] = title;
  const issueNumber = Number(title[2]);
  const prNumber = Number(title[3]);
  if (action === 'review_pr' || action === 'supplement_design') {
    if (!isId(prNumber)) return null;
    const pr = await api.getPull(prNumber).catch((error) => {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    });
    const management = classifyManagement(pr);
    if (pr?.number !== prNumber || pr.state !== 'open' || pr.base?.ref !== 'main'
        || pr.base?.repo?.full_name !== api.repo || pr.head?.repo?.full_name !== api.repo
        || !management.managed || management.error || !isId(management.issue_number)) return null;
    return { pr: prNumber, issue: management.issue_number };
  }
  // 与 prepare 一致：设计及实现由 Issue 驱动，附带的 PR 不改变本次告警的固定去重位置。
  if (!isId(issueNumber)) return null;
  const issue = await api.getIssue(issueNumber);
  return issue.number === issueNumber && issue.state === 'open' && !issue.pull_request ? { issue: issueNumber } : null;
}

export async function checkRunnerQueue({ api, config, now = Date.now(), paused = false, notify = notifyAutomation }) {
  const rule = config.automation?.runner_queue_alert;
  if (paused || rule?.enabled !== true) return 0;
  const { threshold_minutes: minutes = 15 } = rule;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Runner 排队告警阈值必须为 1 至 1440 分钟');
  const cutoff = now - minutes * 60_000;
  const root = `/repos/${api.repo}/actions`;
  const seen = new Set();
  let sent = 0;
  for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
    const pages = (page) => api.request('GET', `${root}/workflows/tri-agent-dev.yml/runs?branch=main&event=workflow_dispatch&status=${status}&per_page=100&page=${page}`)
      .then((row) => row.workflow_runs);
    for await (const runs of listDeliveryPages(pages)) {
      for (const run of runs) {
        if (seen.has(run.id) || run.path !== '.github/workflows/tri-agent-dev.yml'
            || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' || !isId(run.run_attempt)
            || !(Date.parse(run.created_at) <= cutoff)) continue;
        seen.add(run.id);
        const jobs = (page) => api.request('GET', `${root}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`)
          .then((row) => row.jobs);
        for await (const batch of listDeliveryPages(jobs)) {
          const queued = batch.find((job) => queuedModelJob(job, run, cutoff));
          if (!queued) continue;
          const target = await notificationTarget(api, run);
          if (target && queuedModelJob(await api.request('GET', `${root}/jobs/${queued.id}`), run, cutoff)) {
            if (await notify({ api, kind: 'runner_queue_timeout', runId: run.id, ...target })) sent++;
            break;
          }
        }
      }
    }
  }
  return sent;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync('.github/tri-agent.json', 'utf8'));
  const api = new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN });
  const paused = String(process.env.TRI_AGENT_AUTO_PAUSED || '').trim().toLowerCase() === 'true';
  console.log(`Runner 排队提醒已发出 ${await checkRunnerQueue({ api, config, paused })} 条`);
}

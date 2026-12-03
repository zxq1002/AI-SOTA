// 可信工作流中的研发卡点通知。只发送固定诊断和可定位的 GitHub 链接。
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createPushNotifier } from '../../src/lib/pushplus.js';
import { GitHubApi, parseArgs } from './tri-agent-lib.mjs';

const messages = {
  merge_conflict: ['设计 PR 合并冲突', '人工解决冲突后重新核对新提交的 CI 与双审。'],
  code_merge_conflict: ['代码 PR 合并冲突', '人工解决冲突后重新核对新提交的 CI 与双审。'],
  code_merge_failed: ['代码 PR 合并请求失败', '核对 PR 是否已合并，再重跑合并检查。'],
  deployment_required: ['代码已合并，等待人工部署', '择机确认维护窗口、备份和无在途议题，再手动发布。'],
  runner_queue_timeout: ['自托管 Runner 长时间排队', '查看运行和 Runner 状态，恢复连接或等待当前任务结束。'],
  merge_failed: ['设计 PR 合并请求失败', '核对 PR 是否已合并，再重跑合并检查。'],
  handoff_failed: ['设计合并后的开发接力未确认', '先查是否已有开发运行。若 GitHub 已明确拒绝派发，重跑合并检查；结果不明时核实后从手动入口恢复。'],
  revisions_exhausted: ['自动修订次数用尽', '人工修改当前分支，再执行 review_pr。'],
  login_required: ['模型订阅登录失效', '恢复对应 CLI 的订阅登录后重跑原阶段。'],
  quota_exhausted: ['模型订阅额度不足', '等待额度恢复后重跑原阶段，已成功的审核可继续沿用。'],
};

export async function notifyAutomation({
  api, kind, pr, sha, issue, phase = '', stage = '', runId = process.env.GITHUB_RUN_ID, mergeSha = '',
  notifier = createPushNotifier({ pushplus: {
    token: process.env.TRI_AGENT_PUSHPLUS_TOKEN, channel: process.env.TRI_AGENT_PUSHPLUS_CHANNEL,
  } }),
}) {
  if (!Object.hasOwn(messages, kind)) return false;
  if (!notifier) {
    console.log('研发通知未配置 PushPlus');
    return false;
  }
  const id = Number(pr) || Number(issue);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  const head = /^[0-9a-f]{40}$/.test(sha || '') ? sha : '';
  const issueKey = [(['design', 'code'].includes(phase) ? phase : ''), (['build', 'review', 'revise'].includes(stage) ? stage : '')]
    .filter(Boolean).join(':') || 'issue';
  const runKey = /^[1-9][0-9]*$/.test(runId || '') ? String(runId) : '';
  if (kind === 'runner_queue_timeout' && !runKey) return false;
  const fingerprint = kind === 'runner_queue_timeout' ? `run-${runKey}` : head || issueKey;
  const marker = `<!-- tri-agent-alert:${kind}:${fingerprint} -->`;
  const [title, advice] = messages[kind];
  const repo = `https://github.com/${api.repo}`;
  const link = `${repo}/${pr ? 'pull' : 'issues'}/${id}`;
  const runUrl = runKey ? `${repo}/actions/runs/${runKey}` : '';
  const issueLink = pr && Number.isSafeInteger(Number(issue)) && Number(issue) > 0 ? `${repo}/issues/${Number(issue)}` : '';
  const commitLink = /^[0-9a-f]{40}$/.test(mergeSha) ? `${repo}/commit/${mergeSha}` : '';
  try {
    const seen = (await api.listIssueComments(id)).some((row) => row.user?.type === 'Bot'
      && row.user.login === 'github-actions[bot]' && row.body?.startsWith(`${marker}\n`));
    if (seen) return false;
    // 一次诊断只登记一次。即使 PushPlus 超时且送达未知，重跑也不重复推送。
    await api.commentIssue(id, `${marker}\n${title}。${advice}${runUrl ? ` [运行记录](${runUrl})` : ''}`);
    await notifier.send({ title, content: [title, advice, link, issueLink, commitLink, runUrl].filter(Boolean).join('\n') },
      { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: wait });
    return true;
  } catch (error) {
    // 通知只暴露稳定错误类别，不输出任何凭据或原始响应。
    console.warn(`研发通知未完成（${error.category || error.name}），请查看运行记录`);
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs();
  await notifyAutomation({
    api: new GitHubApi({ repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN }),
    kind: opts.kind, pr: opts.pr, sha: opts.sha, issue: opts.issue, phase: opts.phase, stage: opts.stage,
  });
}

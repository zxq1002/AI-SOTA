// 发布失败的可定位告警，也覆盖未填写关联 Issue 的手动发布。
import { createPushNotifier } from '../../src/lib/pushplus.js';
import { GitHubApi } from './tri-agent-lib.mjs';
import { parseIssueNumbers } from './verify-deploy-issues.mjs';

const stages = {
  target: '目标或部署前置条件', maintenance: '建立维护', backup: '备份', deploy: '构建、安装或切换',
  health: '站点验收', worker: '执行器验收', review: '终审自检', release: '解除维护', issues: '关单前核验',
};
const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
  TARGET_SHA: sha, RELEASE_STAGE: stage, ISSUE_NUMBERS: issueInput } = process.env;
const title = `人工发布未完成：${stages[stage] || stages.target}`;
const runUrl = `https://github.com/${repo}/actions/runs/${run}`;
const body = [
  `### ${title}`, '', `- 发布归属：\`gha-${run}-${attempt}\``, `- 目标提交：\`${sha}\``, `- [运行记录](${runUrl})`, '',
  '未通过验收的 Issue 保持打开。若因议题在途或已有维护被拦截，请待空闲或由原所有者处理后重试。',
  `切换后失败时请核对备份、站点回滚和执行器状态，再按[发布手册](https://github.com/${repo}/blob/${sha}/docs/deployment.md)处理维护归属。`,
].join('\n');
console.error(`::warning::${title}，请查看 ${runUrl}`);
const notifier = createPushNotifier({ pushplus: {
  token: process.env.TRI_AGENT_PUSHPLUS_TOKEN, channel: process.env.TRI_AGENT_PUSHPLUS_CHANNEL,
} });
if (notifier) {
  try {
    await notifier.send({ title, content: body }, { maxAttempts: 3, backoffMs: [3000, 9000] });
  } catch (error) {
    console.warn(`发布失败通知未完成（${error.category || error.name}），请查看运行记录`);
  }
} else console.log('未配置发布 PushPlus 通知');

const issues = parseIssueNumbers(issueInput);
if (issues.length) {
  const api = new GitHubApi({ repo, token });
  for (const issueNumber of issues) {
    try {
      const issue = await api.getIssue(issueNumber);
      if (issue?.state === 'open' && !issue.pull_request) await api.commentIssue(issueNumber, body);
    } catch (error) {
      console.warn(`回写 Issue #${issueNumber} 失败（${error.name}）`);
    }
  }
}

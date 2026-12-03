// 发布失败的可定位告警，也覆盖未填写关联 Issue 的手动发布。
import { pathToFileURL } from 'node:url';
import { createPushNotifier } from '../../src/lib/pushplus.js';
import { GitHubApi } from './tri-agent-lib.mjs';
import { parseIssueNumbers } from './verify-deploy-issues.mjs';

export const DEPLOY_FAILURE_STAGES = {
  target: '目标或部署前置条件', maintenance: '建立维护', backup: '备份', deploy: '构建、安装或切换',
  health: '站点验收', worker: '执行器验收', review: '终审自检', release: '解除维护', issues: '关单前核验',
};

export async function reportDeployFailure({
  env = process.env,
  createNotifier = (config) => createPushNotifier(config),
  createApi = ({ repo, token }) => new GitHubApi({ repo, token }),
  log = console.log,
  warn = console.warn,
  error: logError = console.error,
} = {}) {
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_TOKEN: token,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    TARGET_SHA: sha,
    RELEASE_STAGE: stage,
    ISSUE_NUMBERS: issueInput,
  } = env;
  const title = `人工发布未完成：${DEPLOY_FAILURE_STAGES[stage] || DEPLOY_FAILURE_STAGES.target}`;
  const runUrl = `https://github.com/${repo}/actions/runs/${run}`;
  const body = [
    `### ${title}`, '', `- 发布归属：\`gha-${run}-${attempt}\``, `- 目标提交：\`${sha}\``, `- [运行记录](${runUrl})`, '',
    '未通过验收的 Issue 保持打开。若因议题在途或已有维护被拦截，请待空闲或由原所有者处理后重试。',
    `切换后失败时请核对备份、站点回滚和执行器状态，再按[发布手册](https://github.com/${repo}/blob/${sha}/docs/deployment.md)处理维护归属。`,
  ].join('\n');
  logError(`::warning::${title}，请查看 ${runUrl}`);
  const notifier = createNotifier({ pushplus: {
    token: env.TRI_AGENT_PUSHPLUS_TOKEN, channel: env.TRI_AGENT_PUSHPLUS_CHANNEL,
  } });
  let notified = false;
  if (notifier) {
    try {
      await notifier.send({ title, content: body }, { maxAttempts: 3, backoffMs: [3000, 9000] });
      notified = true;
    } catch (error) {
      warn(`发布失败通知未完成（${error.category || error.name}），请查看运行记录`);
    }
  } else log('未配置发布 PushPlus 通知');

  const commented = [];
  const issues = parseIssueNumbers(issueInput);
  if (issues.length) {
    const api = createApi({ repo, token });
    for (const issueNumber of issues) {
      try {
        const issue = await api.getIssue(issueNumber);
        if (issue?.state === 'open' && !issue.pull_request) {
          await api.commentIssue(issueNumber, body);
          commented.push(issueNumber);
        }
      } catch (error) {
        warn(`回写 Issue #${issueNumber} 失败（${error.name}）`);
      }
    }
  }
  return { title, runUrl, body, notified, commented };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reportDeployFailure();
}

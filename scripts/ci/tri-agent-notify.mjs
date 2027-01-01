// 可信工作流中的研发卡点通知。Builder 理由经脱敏后仅写入仓库评论。
import { lstatSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createPushNotifier } from '../../src/lib/pushplus.js';
import { BUILTIN_RULES } from '../../src/lib/rules-builtin.js';
import { GitHubApi, parseArgs, truncate } from './tri-agent-lib.mjs';

// CI 硬停类告警必须在 GitHub 留下可见登记：流水线已停止自动修复并跳过双审，
// 若仅在缺少 PushPlus 时写 Actions 日志，维护者无法从 PR 侧发现中断。
const COMMENT_WITHOUT_PUSH = new Set([
  'no_changes', 'design_handoff_failed',
  'ci_wait_failed', 'ci_sensitive_failed', 'ci_non_fixable_failed', 'ci_fix_exhausted',
  'review_resume_exhausted', 'review_resume_stalled',
  'builder_test_admission_failed', 'builder_selftest_blocked', 'builder_deps_lock_blocked',
]);

const messages = {
  merge_conflict: ['设计 PR 合并冲突', '人工解决冲突后重新核对新提交的 CI 与双审。'],
  code_merge_conflict: ['代码 PR 合并冲突', '人工解决冲突后重新核对新提交的 CI 与双审。'],
  code_merge_failed: ['代码 PR 合并请求失败', '核对 PR 是否已合并，再重跑合并检查。'],
  deployment_required: ['代码已合并，等待人工部署', '择机确认维护窗口、备份和无在途议题，再手动发布。'],
  runner_queue_timeout: ['自托管 Runner 长时间排队', '查看运行和 Runner 状态，恢复连接或等待当前任务结束。'],
  merge_failed: ['设计 PR 合并请求失败', '核对 PR 是否已合并，再重跑合并检查。'],
  handoff_failed: ['设计合并后的开发接力未确认', '先查是否已有开发运行。若 GitHub 已明确拒绝派发，重跑合并检查；结果不明时核实后从手动入口恢复。'],
  design_handoff_failed: ['设计到代码交接未完成，已保持阻塞', '无法取得完整设计回执或确认 converge 放行状态，请核对设计 PR 回执与放行记录后重跑。'],
  no_changes: ['待维护者裁定 · 无可发布变更', '请核对 Builder 理由和仍待处理的评审意见。'],
  revisions_exhausted: ['自动修订次数用尽', '人工修改当前分支，再执行 review_pr。'],
  login_required: ['模型订阅登录失效', '恢复对应 CLI 的订阅登录后重跑原阶段。'],
  quota_exhausted: ['模型订阅额度不足', '等待额度恢复后重跑原阶段，已成功的审核可继续沿用。'],
  review_resume_exhausted: ['三工具双审自动续跑已达上限（硬停）', '连续自动续跑仍未收齐两位 Reviewer 有效回执，已停止自动重试；请维护者核查外部额度或日志后手动执行 review_pr。'],
  review_resume_stalled: ['三工具双审自动续跑派发异常或未完成归档（转人工）', '已登记的自动续跑超过宽限期仍未完成归档（可能下游取消、准备失败或无法确认派发状态），为避免重复执行已停止自动重派；请维护者核查 Actions 运行记录后手动执行 review_pr。'],
  ci_wait_failed: ['CI 等待未取得通过结论（Fail-Closed）', 'CI 被取消、超时或查询持续失败，已跳过双审；请核对 CI 运行记录后重跑。'],
  ci_sensitive_failed: ['CI 敏感信息扫描失败（硬停）', 'check:sensitive 失败禁止自动自修，已跳过双审；请维护者人工排查并清理敏感内容。'],
  ci_non_fixable_failed: ['CI 基础设施或未知失败（硬停）', '非代码/测试类失败禁止自动自修，已跳过双审；请查看 CI 运行日志排查。'],
  ci_fix_exhausted: ['本轮连续 CI 自动修复已达上限（2/2）', '连续 2 次 CI 自修后仍未转绿，已停止自修并跳过双审；请维护者人工修复 CI 后执行 review_pr。'],
  builder_test_admission_failed: ['代码自测准入未放行，已中止启动 Builder（硬停）', '受控自测会话握手被拒或入口异常，已跳过执行 Builder。若原因为 WORKFLOW_DIGEST_MISMATCH，请核对 origin/main:.github/workflows/tri-agent-dev.yml 差异并更新宿主机 /etc/ai-sota-test/config.json 的 allowed_workflow_sha256 后重跑；若为 ADMISSION_DENIED，请同步宿主机 ai-sota-test 后重跑。'],
  builder_selftest_blocked: ['缺少最终快照的隔离自测回执，补丁已阻止导出（硬停）', '改动涉及 discuss/worker.py 或 discuss/test_*.py，但未取得最终快照对应 test-file 的全部通过回执；请查看工作流日志与宿主机准入状态，修复后重跑原阶段。'],
  builder_deps_lock_blocked: ['受控自测依赖锁与主干不一致，已中止启动 Builder（硬停）', '可信主干 .github/test-image.lock 与主干依赖指纹或当前快照不一致；请先完成主干 test-image 构建并将锁候选独立审入 .github/test-image.lock，同步最新 main 后重跑原阶段。'],
};

// 本模块被 tri-agent-auto、runner-queue、gate 等不执行 npm ci 的工作流直接以 node 加载，
// 静态 import 链不得触及任何 npm 包。scanner.js 经 inline-images 依赖 markdown-it 等
// npm 包，只能在使用处动态加载；加载失败时不得发布未经完整脱敏扫描的理由。
async function builderReason(file) {
  // 两类兜底分开表达：「文件缺失或无内容」与「内容存在但本环境无法安全脱敏」。
  const fallback = '未提供可显示的理由，请查看运行记录。';
  const unscannable = '理由未完成脱敏扫描，请查看运行记录。';
  if (!file) return fallback;
  let plain;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 8192) return fallback;
    const line = readFileSync(file, 'utf8').trimEnd();
    const raw = line.match(/^NO_CHANGES_REASON:[ \t]*(.+)$/u)?.[1];
    if (!raw) return fallback;
    plain = stripVTControlCharacters(raw).replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[已脱敏]')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, '[链接已隐藏]');
  } catch {
    return fallback;
  }
  try {
    const { applyDecisions, compileRules, scan } = await import('../../src/lib/scanner.js');
    const rules = compileRules(BUILTIN_RULES.map(({ key }, id) => ({
      id, builtin_key: key, kind: 'builtin', action: 'mask', enabled: true,
    })));
    const { hits, truncated } = scan(plain, rules);
    if (truncated) return fallback;
    const { content } = applyDecisions(plain, hits);
    // 单行纯文本，避免外部链接、Markdown 结构和 GitHub 提及。
    const safe = content.replace(/[<>&@`*_~#\[\]\\]/g, ' ').replace(/\s+/g, ' ').trim();
    return safe ? truncate(safe, 180) : fallback;
  } catch {
    // 无 node_modules 等环境加载失败：原文不发布，理由整体降级并说明原因。
    return unscannable;
  }
}

export function reviewResumeStalledMarker(sha, reviewEpoch = '', retryCount = null) {
  const head = /^[0-9a-f]{40}$/.test(sha || '') ? sha : '';
  if (!head) return '';
  const epochKey = typeof reviewEpoch === 'string' && /^\d+\.\d+$/.test(reviewEpoch.trim()) ? reviewEpoch.trim() : '0';
  const retryKey = Number.isSafeInteger(Number(retryCount)) && Number(retryCount) > 0 ? String(Number(retryCount)) : '0';
  return `<!-- tri-agent-alert:review_resume_stalled:${head}:${epochKey}:r${retryKey} -->`;
}

export async function notifyAutomation({
  api, kind, pr, sha, issue, phase = '', stage = '', runId = process.env.GITHUB_RUN_ID, mergeSha = '', reasonFile, reviewEpoch = '', retryCount = null, reason = '',
  dedupeKey = '',
  notifier = createPushNotifier({ pushplus: {
    token: process.env.TRI_AGENT_PUSHPLUS_TOKEN, channel: process.env.TRI_AGENT_PUSHPLUS_CHANNEL,
  } }),
}) {
  if (!Object.hasOwn(messages, kind)) return false;
  if (!notifier && !COMMENT_WITHOUT_PUSH.has(kind)) {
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
  const perRun = kind === 'runner_queue_timeout' || kind === 'no_changes' || kind === 'design_handoff_failed'
    || kind === 'builder_test_admission_failed' || kind === 'builder_selftest_blocked'
    || kind === 'builder_deps_lock_blocked';
  const epochKey = typeof reviewEpoch === 'string' && /^\d+\.\d+$/.test(reviewEpoch.trim()) ? reviewEpoch.trim() : '0';
  const retryKey = Number.isSafeInteger(Number(retryCount)) && Number(retryCount) > 0 ? String(Number(retryCount)) : '0';
  const fingerprint = kind === 'review_resume_stalled' && head
    ? `${head}:${epochKey}:r${retryKey}`
    : (kind === 'review_resume_exhausted' && head
      ? `${head}:${epochKey}`
      : (perRun && runKey ? `run-${runKey}` : head || issueKey));
  const lockKey = kind === 'builder_deps_lock_blocked' && typeof dedupeKey === 'string'
    && /^[a-z0-9_:-]{1,224}$/.test(dedupeKey) ? dedupeKey : '';
  const marker = (kind === 'review_resume_stalled' && head)
    ? reviewResumeStalledMarker(head, reviewEpoch, retryCount)
    : `<!-- tri-agent-alert:${kind}:${lockKey || fingerprint} -->`;
  let [title, advice] = messages[kind];
  if (lockKey && Number.isSafeInteger(Number(issue)) && Number(issue) > 0) {
    title = '受控自测依赖锁预检未通过，已跳过代码自动派发';
    const lite = stage === 'issue_to_design' ? ' -f skip_design=true' : '';
    advice = '请检查主干预检脚本和 .github/test-image.lock。若锁缺失、损坏或过期，请将 main 的 test-image 构建候选通过独立 PR 更新到主干。'
      + `确认锁校验通过后，手动重跑：\`gh workflow run tri-agent-dev.yml --ref main -f action=implement_code -f issue_number=${Number(issue)}${lite}\`。`;
  }
  const safeReason = typeof reason === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(reason.trim()) ? reason.trim() : '';
  const reasonSuffix = (kind === 'builder_test_admission_failed' || kind === 'builder_deps_lock_blocked') && safeReason
    ? `（原因：\`${safeReason}\`）`
    : '';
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
    const reasonBlock = kind === 'no_changes' ? `\n\nBuilder 理由 · ${await builderReason(reasonFile)}` : '';
    await api.commentIssue(id, `${marker}\n${title}${reasonSuffix}。${advice}${reasonBlock}${runUrl ? ` [运行记录](${runUrl})` : ''}`);
    if (!notifier) return true;
    await notifier.send({
      title,
      content: [title, safeReason ? `原因: ${safeReason}` : '', advice, link, issueLink, commitLink, runUrl].filter(Boolean).join('\n'),
    }, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: wait });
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
    reasonFile: opts['reason-file'], reviewEpoch: opts['review-epoch'] || '',
    retryCount: opts['retry-count'] !== undefined && opts['retry-count'] !== '' ? Number(opts['retry-count']) : null,
    reason: opts.reason || '',
  });
}

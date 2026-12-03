#!/usr/bin/env node
/**
 * 三工具双审门禁裁决（纯 Node.js 零 npm 依赖）。
 *
 * 规则（与 docs/tri-agent-dev-workflow.md 一致）：
 * 1. 先判持久纳管身份：命中 PR 正文标记或流水线分支规约即为纳管 PR；
 *    标记损坏、缺失或身份暂时无法确认时一律阻塞（Fail-Closed），绝不落入普通 PR 豁免。
 * 2. 纳管 PR 必须收齐两位法定 Reviewer 针对当前 head_sha、当前 phase 的有效回执；
 *    任一缺失、过期、无效或 verdict 不是 APPROVE / blocking 非空，都写入 failure。
 * 3. 仅当明确确认既无纳管标记、也不属于 design/issue-<N> 或 feat/issue-<N> 分支时，
 *    才写入 success（说明「非流水线纳管 PR，豁免双审」）。
 * 4. 写入 Commit Status 前重新读取 PR 当前 state 与 head.sha，非 open 或 SHA 不一致则跳过，避免竞态覆盖。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GATE_CONTEXT,
  GitHubApi,
  classifyManagement,
  legalReviewers,
  parseArgs,
  parseDesignConvergeCommand,
  postStatusIfCurrent,
  truncate,
  writeGitHubOutput,
} from './tri-agent-lib.mjs';

/** 从 main 控制面读取门禁策略配置；缺失或损坏时返回 null（保持 Fail-Closed）。 */
export function loadGateConfig(cwd = process.cwd()) {
  const file = join(cwd, '.github/tri-agent.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function evaluateGate({ api, prNumber, expectedSha, config = undefined, skipClosed = false }) {
  let pr;
  try {
    pr = await api.getPull(prNumber);
  } catch (error) {
    return {
      state: 'failure',
      managed: true,
      description: truncate(`门禁读取 PR 失败：${error.message}`),
      details: [error.message],
    };
  }
  if (expectedSha && pr.head?.sha !== expectedSha) {
    return {
      skip: true,
      managed: true,
      description: truncate(`PR 当前 head 已变化为 ${pr.head?.sha || '未知'}，跳过旧 SHA 门禁`),
    };
  }
  if (pr.state !== 'open') {
    if (skipClosed) {
      return {
        skip: true,
        managed: true,
        description: truncate(`PR 当前状态为 ${pr.state || '未知'}（非 open），跳过门禁状态更新`),
      };
    }
    return { state: 'failure', managed: true, description: 'PR 非打开状态，无法确认双审', details: [] };
  }

  const classification = classifyManagement(pr);
  if (!classification.managed) {
    return {
      state: 'success',
      managed: false,
      description: '非流水线纳管 PR，豁免双审',
      details: [],
      review_epoch: null,
    };
  }
  if (classification.error) {
    return {
      state: 'failure',
      managed: true,
      description: truncate(`双审阻塞：${classification.error}`),
      details: [classification.error],
      review_epoch: classification.review_epoch,
    };
  }
  if (!classification.builder) {
    return {
      state: 'failure',
      managed: true,
      description: '双审阻塞：纳管标记缺少有效 Builder',
      details: ['纳管标记缺少 builder'],
      review_epoch: classification.review_epoch,
    };
  }

  const reviewers = legalReviewers(classification.builder);
  const missing = [];
  const invalid = [];
  const blocking = [];
  const approved = [];
  const blockingArtifactTimes = [];
  let blockingTimestampMissing = false;
  for (const reviewer of reviewers) {
    const result = await api.findReceipt({
      prNumber: pr.number,
      sha: pr.head.sha,
      phase: classification.phase,
      builder: classification.builder,
      reviewer,
      issueNumber: classification.issue_number,
      minRunId: classification.review_min_run_id,
      minRunAttempt: classification.review_min_run_attempt,
    });
    if (!result.ok) {
      const reason = String(result.reason || '回执无效');
      if (reason.includes('缺失')) missing.push(reviewer);
      else invalid.push(`${reviewer}：${reason}`);
      continue;
    }
    if (result.receipt.verdict === 'APPROVE' && result.receipt.blocking.length === 0) {
      approved.push(reviewer);
    } else {
      blocking.push(`${reviewer} 含 ${result.receipt.blocking.length} 条阻塞意见`);
      const ts = Date.parse(result.artifact?.created_at || '');
      if (Number.isFinite(ts)) blockingArtifactTimes.push(ts);
      else blockingTimestampMissing = true;
    }
  }

  if (missing.length || invalid.length) {
    const reasons = [
      ...missing.map((reviewer) => `${reviewer} 回执缺失`),
      ...invalid,
    ];
    return {
      state: 'failure',
      managed: true,
      description: truncate(`双审阻塞：${reasons.join('；')}`),
      details: reasons,
      approved,
      review_epoch: classification.review_epoch,
    };
  }
  if (blocking.length) {
    // 仅限 Design PR：收齐全部有效回执但仍被局部阻塞时，允许白名单人类维护者按当前 SHA 显式收敛放行，
    // 交由有完整单测与代码双审护航的 Code 阶段继续收口；Code PR 永不适用此豁免。
    if (classification.phase === 'design') {
      const gateConfig = config === undefined ? loadGateConfig() : config;
      const overrideCfg = gateConfig?.gate?.design_maintainer_override;
      const approvers = Array.isArray(overrideCfg?.allowed_approvers)
        ? overrideCfg.allowed_approvers.filter((name) => typeof name === 'string' && name.trim())
        : [];
      const requireApprove = overrideCfg?.require_at_least_one_approve !== false;
      const hasValidBlockingTimestamps = !blockingTimestampMissing && blockingArtifactTimes.length === blocking.length;
      const eligible = overrideCfg?.enabled === true
        && approvers.length > 0
        && (!requireApprove || approved.length >= 1)
        && hasValidBlockingTimestamps
        && typeof api.listIssueComments === 'function';
      if (eligible) {
        let comments;
        try {
          comments = await api.listIssueComments(pr.number);
        } catch (error) {
          return {
            state: 'failure',
            managed: true,
            description: truncate(`双审阻塞：${blocking.join('；')}`),
            details: [...blocking, `读取维护者收敛评论失败：${error.message}`],
            approved,
            review_epoch: classification.review_epoch,
          };
        }
        const latestBlockingMs = Math.max(...blockingArtifactTimes);
        const headLower = pr.head.sha.toLowerCase();
        const ordered = [...(Array.isArray(comments) ? comments : [])]
          .sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0));
        for (const comment of ordered) {
          if (comment?.user?.type !== 'User') continue;
          const login = String(comment.user.login || '');
          if (!approvers.some((name) => name.toLowerCase() === login.toLowerCase())) continue;
          const parsed = parseDesignConvergeCommand(comment.body);
          if (!parsed || !headLower.startsWith(parsed.sha)) continue;
          const commentMs = Date.parse(comment.created_at || '');
          if (!Number.isFinite(commentMs) || commentMs <= latestBlockingMs) continue;
          return {
            state: 'success',
            managed: true,
            overridden: true,
            override: {
              approver: login,
              sha: parsed.sha,
              comment_id: comment.id ?? null,
              reason: parsed.reason,
            },
            description: truncate(`设计门禁维护者收敛放行（${login}；已批准：${approved.join('、') || '无'}）`),
            details: blocking,
            approved,
            review_epoch: classification.review_epoch,
          };
        }
      }
    }
    return {
      state: 'failure',
      managed: true,
      description: truncate(`双审阻塞：${blocking.join('；')}`),
      details: blocking,
      approved,
      review_epoch: classification.review_epoch,
    };
  }
  return {
    state: 'success',
    managed: true,
    description: truncate(`双审通过：${approved.join('、')}`),
    details: [],
    approved,
    review_epoch: classification.review_epoch,
  };
}

async function main() {
  const args = parseArgs();
  const prNumber = Number(args.pr);
  const sha = args.sha;
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('缺少 --pr');
  if (!sha) throw new Error('缺少 --sha');
  const skipClosed = Boolean(args['skip-closed']);
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  const api = new GitHubApi({ repo, token });

  let result;
  try {
    result = await evaluateGate({ api, prNumber, expectedSha: sha, config: loadGateConfig(), skipClosed });
  } catch (error) {
    // 所有未知异常都按阻塞处理，绝不静默放行。
    result = {
      state: 'failure',
      managed: true,
      description: truncate(`门禁评估异常：${error.message}`),
      details: [error.message],
    };
  }

  if (result.skip) {
    console.log(`ℹ️ ${result.description}`);
    writeGitHubOutput({ skip: 'true', state: '', description: result.description });
    return;
  }

  const runId = process.env.GITHUB_RUN_ID;
  const targetUrl = repo && runId
    ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${runId}`
    : undefined;

  let statusWritten = false;
  if (!args['no-post']) {
    try {
      const posted = await postStatusIfCurrent({
        api,
        prNumber,
        sha,
        state: result.state,
        context: GATE_CONTEXT,
        description: result.description,
        targetUrl,
        expectedReviewEpoch: result.review_epoch,
      });
      statusWritten = posted.posted === true;
      console.log(JSON.stringify(posted));
    } catch (error) {
      console.error(`❌ 写入 Commit Status 失败：${error.message}`);
      process.exitCode = 1;
    }
  }

  console.log(JSON.stringify(result, null, 2));
  writeGitHubOutput({
    skip: 'false',
    state: result.state,
    description: result.description,
    managed: String(result.managed),
    posted: String(statusWritten),
    genuine_approval: String(result.managed && !result.overridden && result.approved?.length === 2),
    review_epoch: result.review_epoch === undefined || result.review_epoch === null ? '' : String(result.review_epoch),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  });
}

// 讨论执行器：端到端（真实站点接口 + 假 claude 命令走完全部阶段）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, chmodSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { deploymentRelease } from '../scripts/ci/deployment-release.mjs';
import { ROOT, hasPython, pythonBin, tmp, setup, stopProcess, startWorker, waitFor, activateV2 } from './helpers/worker.js';

// 指定 DISCUSSION_GROUP_DIR 即作为部署门槛（deploy.sh 自动设置）：执行器与兼容测试都依赖 python3，缺少时必须失败而不是跳过
const deployGate = !!process.env.DISCUSSION_GROUP_DIR;
test('部署门槛：指定讨论组目录时必须具备 python3', { skip: !deployGate && '未指定 DISCUSSION_GROUP_DIR' }, () => {
  assert.ok(hasPython, '已指定 DISCUSSION_GROUP_DIR，但找不到可用的 python3：执行器测试与兼容测试无法运行，不能作为部署依据');
});

// 翻译解读回传：400 禁图必须直接失败，422 格式错误才允许返工并消耗模型调用次数。
test('执行器翻译解读回传：400 禁图直接失败，422 格式错误可返工', { skip: !hasPython && '未安装 python3' }, () => {
  const r = spawnSync(pythonBin, ['-m', 'unittest', 'discuss.test_interpretation.InterpretationCompletionErrorTest'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, WORKER_STATE_DIR: join(tmp, 'interp-completion-state') },
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});

test('端到端：翻译解读禁图 400 只调用一次模型并落库失败，格式 422 返工后成功入库', { skip: !hasPython && '未安装 python3', timeout: 60000 }, async (t) => {
  const runCase = async (name, mode, expectedStatus, expectedCalls) => {
    const s = await setup(`interp-${name}`, t);
    s.app.topics.cancel(s.topicId, 'test');
    const topicId = createInterpTopic(s);
    writeInterpClaude(join(s.bin, 'claude'), mode, s.log);
    const w = startInterpHelper(s, mode);
    const row = await waitFor(() => s.db.get('SELECT * FROM topics WHERE id = :id AND status = :status', {
      id: topicId, status: expectedStatus,
    }), 45000);
    assert.ok(row, `${name} 未进入 ${expectedStatus}：\n${w.output()}`);
    const calls = existsSync(s.log) ? readFileSync(s.log, 'utf8').split('\n').filter(Boolean).length : 0;
    assert.equal(calls, expectedCalls, `${name} 模型调用次数`);
    if (expectedStatus === 'failed') {
      assert.equal(row.result_md, null);
      const event = s.db.get("SELECT message FROM topic_events WHERE topic_id = :id AND kind = 'error' ORDER BY id DESC LIMIT 1", { id: topicId });
      assert.match(event?.message || '', /内联.*图片|INLINE_IMAGE_NOT_ALLOWED|站点拒绝|停用/);
    } else {
      assert.match(row.result_md || '', /```en/);
      const drafts = s.db.all("SELECT id FROM drafts WHERE json_extract(meta, '$.topicKind') = 'interpretation'");
      assert.equal(drafts.length, 1, '成功后应生成一条待审核草稿');
    }
  };
  await runCase('400', '400', 'failed', 1);
  await runCase('422', '422', 'completed', 2);
});

// 执行器按站点附加规约核对终稿时移植了站点 isHistoryTitle 的内置词表部分：两边判定必须一致，否则核对通过的过程记录仍会向读者显示
test('执行器的更新历史标题识别与站点内置规则一致', { skip: !hasPython && '未安装 python3' }, async () => {
  const { isHistoryTitle } = await import('../src/lib/doc-history.js');
  const titles = ['附录 C：更新历史', '9. 版本演变与审查记录（Revision History & Council Notes）', 'Changelog', 'Revision History', '版本与更新历史',
    'A.5 版本记录', '一、修订记录', '变更记录', '变更记录（v1.0–v2.1）', '版本', '第 9 章 更新记录', '附录：版本历史', '十一、版本与修订历史',
    '附录 A · 版本修订记录与审查处置', '十、 更新历史', '更新历史', '**更新历史**', '（一）更新历史', '(2) 修订记录',
    '附录 A：讨论、审议与版本记录', '6. 版本、供应链与审计', '变更记录与审计', '更新日志采集链路', '版本管理', '历史版本兼容策略', 'History of SRE',
    'B.4 第 4 轮定向复核意见（v1.3 → v1.4）', '附录', '附录 B 第 1 轮强席位阻塞项闭环记录', '附录 E 终稿复核记录', '11.2 历次审查与复核记录', '附录 B：篇幅统计',
    // JS 的 \w、\d 只含 ASCII：中文括号前缀与全角数字编号不剥离，Python 一侧须同样判定
    '（附录）更新历史', '(补充) 更新历史', '１. 更新历史', '第１章 更新记录'];
  const r = spawnSync(pythonBin, ['-c', `
import json, sys
sys.path.insert(0, 'discuss')
import worker
print(json.dumps([worker.is_history_title(t) for t in json.load(sys.stdin)]))
`], { cwd: ROOT, input: JSON.stringify(titles), encoding: 'utf8', env: { ...process.env, DISCUSS_HOME: process.env.DISCUSS_HOME || tmp } });
  assert.equal(r.status, 0, r.stderr);
  const py = JSON.parse(r.stdout);
  titles.forEach((t, i) => assert.equal(py[i], isHistoryTitle(t), t));
});

// 与讨论组项目的接口兼容：契约样本始终运行；设置 DISCUSSION_GROUP_DIR（部署时自动设置）时另对真实脚本运行
test('执行器与讨论组项目的接口兼容（Python unittest）', { skip: !hasPython && '未安装 python3' }, () => {
  const r = spawnSync(pythonBin, ['-m', 'unittest', 'discuss/test_discussion_compat.py'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, WORKER_STATE_DIR: join(tmp, 'compat-state') } });
  assert.equal(r.status, 0, r.stderr);
});

test('端到端：默认 60 秒心跳周期下启动就绪后事件唤醒立即上报合格 idle 心跳并通过部署验收', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('idle-ready-heartbeat', t);
  s.app.topics.cancel(s.topicId, 'test');
  const pinned = readFileSync(join(ROOT, 'discuss', 'discussion-group.lock'), 'utf8').match(/^DISCUSSION_COMMIT=([0-9a-f]{40})$/m)?.[1];
  assert.ok(pinned, '锁定文件应声明讨论组提交');
  const workerVersion = readFileSync(join(ROOT, 'discuss', 'worker.py'), 'utf8').match(/^VERSION = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(workerVersion, '执行器源码应声明版本');
  const versionFile = join(s.home, 'discussion-group.json');
  writeFileSync(versionFile, JSON.stringify({
    repo: 'zxq1002/AI-Discussion-Group', commit: pinned, pinned, verified: true, ref: 'lock',
    deployed_at: '2026-12-30T00:00:00Z',
  }));
  const startedAt = Date.now();
  // 不设置 WORKER_HEARTBEAT_SEC：验证默认 60 秒周期下就绪心跳在启动后数秒内上报。
  const w = startWorker(s, { DISCUSSION_VERSION_FILE: versionFile });
  const status = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return h.state === 'idle' && h.version === workerVersion
      && h.discussion?.commit === pinned && h.discussion?.pinned === pinned && h.discussion?.verified === true && h;
  }, 15000);
  assert.ok(status, `启动就绪后未及时上报 idle 心跳：\n${w.output()}`);
  const heartbeatDelay = Date.parse(status.at) - startedAt;
  assert.ok(heartbeatDelay >= 0 && heartbeatDelay < 15000, `就绪 idle 心跳应在数秒内上报，实际 ${heartbeatDelay}ms（默认周期 60 秒）`);
  const owner = { owner: 'gha-2001-1', sha: 'a'.repeat(40) };
  const generation = deploymentRelease(s.db.raw, 'acquire', owner);
  assert.equal(deploymentRelease(s.db.raw, 'worker', {
    ...owner, generation, since: startedAt, workerVersion, pinned,
  }), owner.sha);
});

function createInterpTopic(s) {
  const created = s.app.topics.createInterpretation({
    title: '翻译解读端到端', body: '', email: 'interp@example.com',
    sourceUrl: 'https://example.com/article', sourceUrlNorm: 'https://example.com/article',
    sourceItemKey: 'item-1', sourceSnapshot: {
      sourceUrl: 'https://example.com/article', itemTitle: 'Example', briefingSlug: 'b', briefingTitle: 'B',
    },
  });
  s.db.run("UPDATE topics SET status = 'pending' WHERE id = :id", { id: created.topic.id });
  s.app.topics.approve(created.topic.id, 'test', {
    runner: 'claude',
    runnerOptions: [{
      runnerType: 'claude', enabled: true,
      binding: { modelId: 'claude-test', effort: null, routeId: 'native', originVendor: 'anthropic', modelFamily: 'claude' },
    }],
  });
  return created.topic.id;
}

function startInterpHelper(s, mode) {
  const helper = `
import json, os, sys
sys.path.insert(0, os.environ['WORKER_ROOT'])
sys.path.insert(0, os.path.join(os.environ['WORKER_ROOT'], 'discuss'))
import worker
worker.CLAUDE_BIN = os.environ['FAKE_CLAUDE']
worker.fetch_interpretation_source = lambda *a, **k: {
    'ok': True, 'method': 'test',
    'body': 'Example title\\n\\n' + 'This is a long English article body for interpretation. ' * 40,
}
worker.Worker.run_interpretation_preflight = lambda self, *a, **k: None
if os.environ.get('FAKE_INTERP_MODE') == '422':
    real_check = worker.check_interpretation_fences
    state = {'n': 0}
    def fake_check(text, lang):
        state['n'] += 1
        if state['n'] == 1:
            return True, '', {}, text
        return real_check(text, lang)
    worker.check_interpretation_fences = fake_check
res = worker.api('POST', '/internal/worker/claim', {
    'modelConfigProtocol': 2, 'interpretationProtocol': 1,
    'readiness': {'runners': {'claude': True}, 'claudeNativeLoggedIn': True},
})
topic = res.get('topic')
if not topic:
    print('NO_TOPIC ' + json.dumps(res, ensure_ascii=False))
    sys.exit(2)
w = worker.Worker()
w.run_topic(topic, generation=res.get('maintenanceGeneration'), lease_token=res.get('leaseToken'))
`;
  const proc = spawn(pythonBin, ['-c', helper], {
    cwd: ROOT,
    env: {
      ...process.env,
      PATH: `${s.bin}:${dirname(pythonBin)}:/usr/bin:/bin`,
      HOME: s.home, DISCUSS_HOME: s.discussHome,
      SOTA_API: `http://127.0.0.1:${s.app.server.address().port}`,
      DISCUSS_WORKER_TOKEN: 'wt-e2e',
      WORKER_ROOT: ROOT, FAKE_CLAUDE: join(s.bin, 'claude'),
      FAKE_INTERP_MODE: mode, FAKE_INTERP_LOG: s.log,
      CLAUDE_BIN: join(s.bin, 'claude'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout.on('data', (b) => { out += b; });
  proc.stderr.on('data', (b) => { out += b; });
  s.addCleanup(() => stopProcess(proc));
  return { proc, output: () => out };
}

function writeInterpClaude(bin, mode, logPath) {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  const valid = '# 解读\n\n```en\nEnglish interpretation body.\n```\n\n```zh\n中文对照正文。\n```\n';
  const image = '# 解读\n\n```en\nEnglish interpretation body.\n\n![图](data:image/png;base64,' + png + ')\n```\n\n```zh\n中文对照正文。\n```\n';
  const script = `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
if args and args[0] == '--version':
    print('9.9.9'); sys.exit(0)
if args[:2] == ['auth', 'status']:
    print(json.dumps({'loggedIn': True, 'authMethod': 'claude.ai', 'email': 'interp@example.com', 'subscriptionType': 'max'})); sys.exit(0)
log = ${JSON.stringify(logPath)}
calls = 0
try:
    calls = len([x for x in open(log).read().splitlines() if x])
except OSError:
    calls = 0
open(log, 'a').write('report\\n')
mode = ${JSON.stringify(mode)}
if mode == '400':
    text = ${JSON.stringify(image)}
elif mode == '422' and calls == 0:
    text = '# 短稿\\n\\n这是中文短稿。\\n'
else:
    text = ${JSON.stringify(valid)}
print(json.dumps({'is_error': False, 'result': text}, ensure_ascii=False))
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
}

test('端到端：领取议题、按阶段推进、第 4 轮按需跳过、上传终稿', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('ok', t);
  const w = startWorker(s);
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }));
  assert.ok(done, `讨论未完成：\n${w.output()}`);
  assert.match(done.result_md, /终态结论/);
  assert.equal(done.result_title, '测试报告');
  assert.equal(done.result_summary, '测试摘要');
  assert.match(done.workdir, /^debates\/001-sota-/);
  // 阶段顺序：rev3 判定不需要第 4 轮，跳过 r4、rev4
  assert.deepEqual(readFileSync(s.log, 'utf8').trim().split('\n'), ['r1', 'draft', 'r2', 'rev2', 'r3', 'rev3', 'final']);
  const progress = JSON.parse(done.progress);
  const st = Object.fromEntries(progress.stages.map((x) => [x.key, x.status]));
  assert.equal(st.r4, 'skipped');
  assert.equal(st.final, 'done');
  // 议题原文以不可信数据写入讨论目录
  const topicMd = readFileSync(join(s.discussHome, done.workdir, 'input', 'topic.md'), 'utf8');
  assert.match(topicMd, /<untrusted-topic/);
  // 动态中有各阶段的摘要；执行器心跳已上报
  const events = s.db.all('SELECT message FROM topic_events WHERE topic_id = :id', { id: s.topicId }).map((e) => e.message).join('\n');
  assert.match(events, /完成：第 1 轮研讨。r1 阶段完成/);
  // 核验席互评阶段的 REVISE 漏记：执行器按 verdict.json 补记到阶段结果，只记后台动态，不重跑
  const r3 = JSON.parse(readFileSync(join(s.discussHome, done.workdir, 'sota', 'stages', 'r3.json'), 'utf8'));
  assert.equal(r3.blocking[0].location, 'review-r3/critiques/01-code-reviewer.md');
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND kind = 'error' AND message LIKE '%执行器已按 runs/r3-1/verdict.json 补记%'", { id: s.topicId }));
  // 每个阶段记录宿主会话用量与前后额度快照
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '执笔初稿用量：%5 小时窗口 12%→12%%'", { id: s.topicId }));
  assert.ok(existsSync(join(s.discussHome, done.workdir, 'sota', 'usage')));
  // 终审由执行器发起：私有目录保存派生结果，讨论目录只有展示副本；上传的终稿与终审时的摘要一致
  const reviewed = JSON.parse(readFileSync(join(s.home, '.ai-sota-worker', 'final-review', done.workdir.split('/').pop(), '1.json'), 'utf8'));
  assert.equal(reviewed.passed, true);
  assert.equal(reviewed.verdict, 'APPROVE');
  assert.equal(reviewed.identity.final, createHash('sha256').update(done.result_md).digest('hex'));
  assert.ok(existsSync(join(s.discussHome, done.workdir, 'sota', 'final-review', '1', 'review.json')));
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '终审第 1 次通过：表决 APPROVE%'", { id: s.topicId }));
  const hb = await waitFor(() => s.db.getMeta('worker_status'));
  assert.equal(JSON.parse(hb).agents.claude, '9.9.9');
});

test('端到端：阶段结束前刷新活动与工具耗时，活动不包含命令和正文', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('activity', t);
  const w = startWorker(s, { FAKE_ACTIVITY_STAGE: 'r1', WORKER_ACTIVITY_REPORT_SEC: '1', WORKER_HEARTBEAT_SEC: '1' });
  const progress = await waitFor(() => {
    const t = s.db.get('SELECT status, progress FROM topics WHERE id = :id', { id: s.topicId });
    const p = JSON.parse(t.progress);
    return t.status === 'discussing' && p.activity?.last_activity_at && p.activity.elapsed_sec >= 1 && p;
  });
  assert.ok(progress, w.output());
  assert.equal(progress.current, 'r1');
  assert.equal(progress.activity.message, '正在执行任务');
  assert.ok(!JSON.stringify(progress).includes('SECRET'));
  const hb = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return h.activity?.tools?.some((t) => t.name === 'Bash') && h;
  });
  assert.ok(hb, w.output());
  assert.ok(!JSON.stringify(hb).includes('SECRET'));
  assert.ok(!JSON.stringify(hb).includes('/private/path'));
  assert.ok(await waitFor(() => s.db.get("SELECT id FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId })), w.output());
  assert.ok(await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return h.state === 'idle' && h.activity === null;
  }), '完成后清除活动快照');
});

test('端到端：阶段连续失败后重排续做沿用冻结宿主且告警与归档口径一致', { skip: !hasPython && '未安装 python3', timeout: 45000 }, async (t) => {
  const s = await setup('fail', t);
  activateV2(s, { hostModel: 'claude-sonnet-5-5', hostEffort: 'high' });
  let w = startWorker(s, { FAKE_FAIL_STAGE: 'r2', CLAUDE_HOST_MODEL: 'claude-opus-5-5' });
  const failed = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'failed'", { id: s.topicId }));
  assert.ok(failed, `未标记中断：\n${w.output()}`);
  assert.deepEqual(readFileSync(s.log, 'utf8').trim().split('\n'), ['r1', 'draft', 'r2', 'r2'], '失败阶段重试 1 次');
  const err = s.db.get("SELECT message FROM topic_events WHERE topic_id = :id AND kind = 'error' AND message LIKE '%连续 2 次%'", { id: s.topicId });
  assert.ok(err);
  const frozen = JSON.parse(s.db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: s.topicId }).snapshot);
  assert.equal(frozen.bindings[frozen.host.bindingRef].modelId, 'claude-sonnet-5-5');
  w.proc.kill('SIGTERM');
  await new Promise((ok) => w.proc.once('exit', ok));
  // 重排前激活一套宿主模型不同的新配置；续做必须继续使用原议题冻结宿主。
  activateV2(s, { hostModel: 'claude-opus-5-5', hostEffort: 'low' });
  writeFileSync(s.log, '');
  s.app.topics.requeue(s.topicId, 'test');
  w = startWorker(s, { CLAUDE_HOST_MODEL: 'claude-opus-5-5' });
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }), 45000);
  assert.ok(done, w.output());
  assert.deepEqual(readFileSync(s.log, 'utf8').trim().split('\n'), ['r2', 'rev2', 'r3', 'rev3', 'final'], '已完成的阶段不重做');
  assert.ok(existsSync(join(s.discussHome, done.workdir, 'final', '测试报告-v1.0.md')));
  const restored = JSON.parse(s.db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id = :id', { id: s.topicId }).snapshot);
  assert.deepEqual(restored, frozen, '重排不得改写议题冻结快照');
  const allEvents = s.db.all("SELECT message FROM topic_events WHERE topic_id = :id AND internal = 1", { id: s.topicId })
    .map((e) => e.message || '');
  const usageEvents = allEvents.filter((m) => m.includes('用量：') && !m.startsWith('终审用量：'));
  assert.ok(usageEvents.length >= 8);
  for (const msg of usageEvents) {
    assert.match(msg, /议题冻结/);
    assert.match(msg, /会话报告 claude-sonnet-5-5/);
  }
  assert.ok(!allEvents.join('\n').includes('与固定值不一致'), '冻结宿主与部署默认不同时不得误报');
  assert.ok(!allEvents.join('\n').includes('无法核实'));
  const usageRoot = join(s.discussHome, done.workdir, 'sota', 'usage');
  const usageDirs = readdirSync(usageRoot).filter((name) => existsSync(join(usageRoot, name, 'host.json')));
  assert.ok(usageDirs.length >= 8);
  for (const name of usageDirs) {
    const host = JSON.parse(readFileSync(join(usageRoot, name, 'host.json'), 'utf8'));
    assert.equal(host.requested_model, 'claude-sonnet-5-5', name);
    assert.equal(host.requested_model_source, 'topic_frozen', name);
    assert.equal(host.deployment_default_model, 'claude-opus-5-5', name);
    assert.deepEqual(host.expected_models, ['claude-sonnet-5-5'], name);
    assert.equal(host.model_verification, 'matched', name);
    assert.equal(host.init_model, 'claude-sonnet-5-5', name);
  }
});

test('端到端：r4 实质异议重排先修订证据，再复核并终审', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('r4-resume', t);
  const first = startWorker(s, { FAKE_R4_BLOCK: '1' });
  assert.ok(await waitFor(() => s.app.topics.get(s.topicId).status === 'failed'), first.output());
  const last = s.app.topics.events(s.topicId, { includeInternal: true }).findLast((e) => e.kind === 'review-blocked');
  assert.equal(JSON.parse(last.message).approvingOrigins, 1);
  assert.equal(JSON.parse(last.message).substantive, true);
  first.proc.kill('SIGTERM');
  await new Promise((resolve) => first.proc.once('exit', resolve));
  writeFileSync(s.log, '');
  s.app.topics.requeue(s.topicId, 'test', '补齐 E01；删去旧前提');
  const next = startWorker(s, { FAKE_R4_RESUMED: '1' });
  assert.ok(await waitFor(() => s.app.topics.get(s.topicId).status === 'completed'), next.output());
  assert.deepEqual(readFileSync(s.log, 'utf8').trim().split('\n'), ['resume-r4', 'r4', 'rev4', 'final']);
});

test('端到端：终审连续要求修改超过上限时中断，不上传终稿', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('review-revise', t);
  const w = startWorker(s, { FAKE_REVIEW_MODE: 'revise' });
  const failed = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'failed'", { id: s.topicId }));
  assert.ok(failed, w.output());
  assert.equal(failed.result_md, null);
  assert.deepEqual(readFileSync(s.log, 'utf8').trim().split('\n').filter((x) => x === 'final').length, 3, '宿主改稿 2 次后不再重试');
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '%超过重新复核上限%'", { id: s.topicId }));
});

test('端到端：定稿阶段不满足通过门槛或缺少 passed，均中断而不完成', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  for (const value of ['false', 'missing']) {
    const s = await setup(`final-${value}`, t);
    const w = startWorker(s, { FAKE_FINAL_PASSED: value });
    const failed = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'failed'", { id: s.topicId }));
    assert.ok(failed, w.output());
    assert.equal(failed.result_md, null);
    assert.equal(JSON.parse(failed.progress).stages.find((s) => s.key === 'final').status, 'failed');
    assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '%不满足通过门槛%'", { id: s.topicId }));
    assert.ok(!s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND message = '讨论完成，等待管理员上架'", { id: s.topicId }));
  }
});

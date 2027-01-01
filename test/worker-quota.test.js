// 讨论执行器：端到端（真实站点接口 + 假 claude 命令走完全部阶段）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createDiscussionModels } from '../src/services/discussion-models.js';
import { hasPython, setup, startWorker, waitFor, activateV2 } from './helpers/worker.js';

test('端到端：按讨论组额度检查脚本的结论等待并展示状态，恢复后继续', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('preflight', t);
  // 假的讨论组额度检查脚本：前 2 次报告 Codex 不可用（退出码 2），之后报告有风险（退出码 1）
  mkdirSync(join(s.discussHome, 'scripts'), { recursive: true });
  const counter = join(s.home, 'preflight-count');
  writeFileSync(join(s.discussHome, 'scripts', 'quota-preflight.sh'), `#!/usr/bin/env bash
n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"
echo "args:$*" >> "${counter}.args"
if [ "$n" -le 2 ]; then
  printf 'Claude：⚠️ 有风险\n  - 数据来源：探测请求（实时）\nCodex：⛔ 不可用\n  - 7 天窗口：已用 97%% ⛔，%s 重置\nAntigravity：✅ 可用\n  - 探测请求成功\n\n结论：不建议开始\n' "$(date -d '+1 day' '+%m-%d %H:%M' 2>/dev/null || date -v+1d '+%m-%d %H:%M')"
  exit 2
fi
printf 'Claude：⚠️ 有风险\n  - 数据来源：探测请求（实时）\nCodex：✅ 可用\nAntigravity：✅ 可用\n\n结论：有风险，建议确认后再开始\n'
exit 1
`);
  const w = startWorker(s, { PREFLIGHT_RECHECK_MIN: '0.01', WORKER_HEARTBEAT_SEC: '1' });
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }));
  assert.ok(done, w.output());
  const waits = s.db.all("SELECT * FROM topic_events WHERE topic_id = :id AND kind = 'wait' ORDER BY id", { id: s.topicId });
  assert.equal(waits.length, 2, '不建议开始时等待并复查');
  assert.match(waits[0].message, /Codex 额度不可用（7 天窗口：已用 97% ⛔/);
  assert.ok(!/Claude/.test(waits[0].message), '仅有风险的一家不作为等待原因');
  assert.equal(waits[0].stage, 'r1');
  // 等待发生在第 1 阶段开始之前
  const firstStart = s.db.get("SELECT id FROM topic_events WHERE topic_id = :id AND message LIKE '开始：%' ORDER BY id LIMIT 1", { id: s.topicId });
  assert.ok(firstStart.id > waits[1].id);
  // 有风险（退出码 1）时继续，并在仅后台可见的动态中记录
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '额度检查结论“有风险%'", { id: s.topicId }));
  // 每个阶段前都运行完整检查（不加 --no-probe，否则会跳过 Claude 探测）
  const args = readFileSync(`${counter}.args`, 'utf8').trim().split('\n');
  assert.equal(args.length, 2 + 7);
  assert.ok(args.every((a) => !a.includes('--no-probe')));
  // 检查结果写入讨论目录，并随心跳上报到后台
  assert.ok(existsSync(join(s.discussHome, done.workdir, 'sota', 'preflight.txt')));
  const hb = await waitFor(() => { const v = s.db.getMeta('worker_status'); return v && JSON.parse(v).preflight ? JSON.parse(v) : null; });
  assert.equal(hb.preflight.providers.Codex.level, 0);
});

test('端到端：讨论组环境检查未通过时暂停，明细仅后台可见且不重复记录，修复后继续', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('preflight-env', t);
  // 假的检查脚本：前 3 次额度都可用但插件配置不通过（退出码 2），之后通过
  mkdirSync(join(s.discussHome, 'scripts'), { recursive: true });
  const counter = join(s.home, 'preflight-count');
  writeFileSync(join(s.discussHome, 'scripts', 'quota-preflight.sh'), `#!/usr/bin/env bash
n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"
if [ "$n" -le 3 ]; then
  printf 'Claude：✅ 可用\n  - 5 小时窗口：已用 0%% ✅\n插件配置：⛔ 不可用\n  - 无法读取项目专用配置：/home/aidg/.claude-octopus/config/providers.json\n\n结论：不建议开始\n'
  exit 2
fi
printf 'Claude：✅ 可用\n插件配置：✅ 可用\n\n结论：可以开始\n'
exit 0
`);
  const w = startWorker(s, { PREFLIGHT_RECHECK_MIN: '0.01', WORKER_HEARTBEAT_SEC: '1' });
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }));
  assert.ok(done, w.output());
  const waits = s.db.all("SELECT * FROM topic_events WHERE topic_id = :id AND kind = 'wait' ORDER BY id", { id: s.topicId });
  assert.equal(waits.length, 3);
  assert.ok(waits.every((e) => e.message === '讨论环境需要维护，暂停中，修复后自动继续。' && !e.internal), '前台只说明暂停，不含服务器路径');
  const errs = s.db.all("SELECT * FROM topic_events WHERE topic_id = :id AND kind = 'error' AND message LIKE '讨论组环境检查未通过%'", { id: s.topicId });
  assert.equal(errs.length, 1, '同一环境问题只记录一次');
  assert.equal(errs[0].internal, 1);
  assert.match(errs[0].message, /插件配置 检查未通过（无法读取项目专用配置/);
  assert.ok(!s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND message LIKE '%额度不可用%'", { id: s.topicId }));
});

test('端到端：额度检查未完成时等待重查，入口额度不足时等待后重做本阶段，并记录讨论组项目版本', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('preflight-incomplete', t);
  // 假的检查脚本：第 1 次按讨论组约定写出超时状态对象并退出 5，之后写出可以开始的判定
  mkdirSync(join(s.discussHome, 'scripts'), { recursive: true });
  const counter = join(s.home, 'preflight-count');
  writeFileSync(join(s.discussHome, 'scripts', 'quota-preflight.sh'), `#!/usr/bin/env bash
n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"
if [ "$n" -eq 1 ]; then
  printf '{"status":"timeout","exit_code":5,"stage":"claude-query","reason":"总预算耗尽"}' > "$QUOTA_RESULT_FILE"
  printf '额度预检超时（阶段：claude-query）：总预算耗尽\n结论：预检未完成，额度未判定，拒绝启动\n'
  exit 5
fi
printf '{"quota_level":0,"config_level":0,"seat_level":0,"overall":0,"details":{"Claude":{"level":0,"lines":["额度正常"]}}}' > "$QUOTA_RESULT_FILE"
printf 'Claude：✅ 可用\n\n结论：可以开始\n'
exit 0
`);
  const versionFile = join(s.home, 'discussion-group.json');
  const commit = 'a'.repeat(40);
  writeFileSync(versionFile, JSON.stringify({ repo: 'zxq1002/AI-Discussion-Group', commit, pinned: commit, verified: true, ref: 'lock', deployed_at: '2026-10-07T00:00:00Z' }));
  const w = startWorker(s, { PREFLIGHT_RECHECK_MIN: '0.01', WORKER_HEARTBEAT_SEC: '1', FAKE_QUOTA_BLOCKED_STAGE: 'r1', DISCUSSION_VERSION_FILE: versionFile });
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }));
  assert.ok(done, w.output());
  const waits = s.db.all("SELECT * FROM topic_events WHERE topic_id = :id AND kind = 'wait' ORDER BY id", { id: s.topicId });
  assert.equal(waits[0].message, '额度检查未完成，稍后重新检查。', '预检未完成时等待，不按“有风险”继续');
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message LIKE '讨论组额度检查未完成：总预算耗尽%'", { id: s.topicId }));
  // 入口额度不足：等待后重做第 1 轮研讨，不计入失败次数
  assert.ok(waits.some((e) => /模型额度或余额不足，等待恢复/.test(e.message) && e.stage === 'r1'), waits.map((e) => e.message).join('\n'));
  assert.equal(readFileSync(s.log, 'utf8').trim().split('\n').filter((x) => x === 'r1').length, 2);
  // 机器可读判定写入讨论目录；讨论组项目版本写入后台动态并随心跳上报
  assert.ok(existsSync(join(s.discussHome, done.workdir, 'sota', 'preflight.json')));
  assert.ok(s.db.get("SELECT 1 AS x FROM topic_events WHERE topic_id = :id AND internal = 1 AND message = :m", { id: s.topicId, m: `讨论组项目版本：${commit.slice(0, 12)}（已验证版本）` }));
  const hb = await waitFor(() => { const v = s.db.getMeta('worker_status'); return v && JSON.parse(v).discussion ? JSON.parse(v) : null; });
  assert.deepEqual({ commit: hb.discussion.commit, verified: hb.discussion.verified }, { commit, verified: true });
});

test('端到端：目录优先与短请求兜底校验后激活，议题和终审采用冻结模型', { skip: !hasPython && '未安装 python3', timeout: 60000 }, async (t) => {
  const s = await setup('dynamic-models', t);
  writeFileSync(join(s.bin, 'codex'), `#!/usr/bin/env python3
import sys,json
if sys.argv[1:] == ['--version']: print('1.0.0');sys.exit(0)
for line in sys.stdin:
 r=json.loads(line); m=r.get('method')
 if 'id' not in r:continue
 if m=='account/read':v={'account':{'type':'chatgpt','email':'codex@example.com','planType':'plus'}}
 elif m=='model/list':v={'data':[{'id':mid,'supportedReasoningEfforts':[{'reasoningEffort':e} for e in ['high','medium']]} for mid in ['gpt-6.1-sol','gpt-6-sol']], 'nextCursor':None}
 else:v={}
 print(json.dumps({'id':r['id'],'result':v}),flush=True)
`);
  writeFileSync(join(s.bin, 'agy'), `#!/usr/bin/env python3
import sys,json
if sys.argv[1:]==['models']:print('gemini-3.8-flash-high\\tGemini Flash')
elif '--print' in sys.argv: print(json.dumps({'status':'SUCCESS','response':'MODEL_OK'}))
else:print('1.0.0')
`);
  s.db.setMeta('worker_status', JSON.stringify({ at: new Date().toISOString(), modelConfig: { protocol: 1 } }));
  const models = createDiscussionModels(s.db, { audit: () => {} });
  const fields = Object.fromEntries(models.active().rows.filter((r) => r.id !== 'primary-chair')
    .flatMap((r) => [[`${r.id}_model`, r.model], [`${r.id}_effort`, r.effort]]));
  const cfg = models.save({ ...fields, revision: 'default', 'skeptic_model': 'gpt-6-sol', 'skeptic_effort': 'medium',
    'final-review_model': 'gpt-6-sol', 'final-review_effort': 'medium' }, 'test');
  const w = startWorker(s);
  // 目录探测后还要跑完三轮修订和终审，给退出清理预留 15 秒。
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id=:id AND status='completed'", { id: s.topicId }), 45000);
  assert.ok(done, w.output());
  assert.equal(models.active().id, cfg.id);
  const state = models.info();
  assert.equal(state.pending.results.find((r) => r.id === 'skeptic').method, 'list');
  assert.equal(state.pending.results.find((r) => r.id === 'verifier').method, 'probe');
  assert.equal(state.pending.results.find((r) => r.id === 'advisor').method, 'probe');
  assert.equal(state.inventory.providers.claude.account, 'worker@example.com');
  const frozen = JSON.parse(s.db.get('SELECT snapshot FROM topic_model_configs WHERE topic_id=:id', { id: s.topicId }).snapshot);
  assert.equal(frozen.id, cfg.id);
  const archive = JSON.parse(readFileSync(join(s.discussHome, done.workdir, 'runs/r1-1/config/council-seats.json'), 'utf8'));
  assert.equal(archive.seats[1].model, 'gpt-6-sol'); assert.equal(archive.seats[1].effort, 'medium');
  const review = JSON.parse(readFileSync(join(s.discussHome, done.workdir, 'sota/final-review/1/review.json'), 'utf8'));
  assert.equal(review.entry.model, 'gpt-6-sol'); assert.equal(review.entry.effort, 'medium'); assert.equal(review.entry.sandbox, 'read-only');
});

async function adminLogin(s) {
  const login = await s.app.inject({ method: 'POST', url: '/admin/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'username=admin&password=pass-for-test-1' });
  const cookies = { rs_sess: login.cookies.find((c) => c.name === 'rs_sess').value };
  const page = await s.app.inject({ url: '/admin', cookies });
  const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
  return { cookies, csrf };
}

function manualPreflightScript(s, body) {
  mkdirSync(join(s.discussHome, 'scripts'), { recursive: true });
  writeFileSync(join(s.discussHome, 'scripts', 'quota-preflight.sh'), body);
}

const SUCCESS_VERDICT = `cat > "$QUOTA_RESULT_FILE" <<'JSON'
{"quota_level":0,"config_level":0,"seat_level":0,"overall":0,"providers":["claude","codex","agy"],"details":{"Claude":{"level":0,"lines":["余额正常"]},"Codex":{"level":0,"lines":["余额正常"]},"Antigravity":{"level":0,"lines":["余额正常"]}}}
JSON
printf 'Claude：✅ 可用\\n  - 余额正常\\nCodex：✅ 可用\\n  - 余额正常\\nAntigravity：✅ 可用\\n  - 余额正常\\n\\n结论：可以开始\\n'
exit 0
`;

test('端到端：空闲态手工刷新讨论阶段额度并原子写回心跳快照', { skip: !hasPython && '未安装 python3', timeout: 30000 }, async (t) => {
  const s = await setup('manual-idle', t);
  // 取消已排队议题，让执行器回到空闲；随后通过真实后台路由触发手工刷新。
  s.app.topics.cancel(s.topicId, 'test');
  const argsFile = join(s.home, 'manual-idle.args');
  manualPreflightScript(s, `#!/usr/bin/env bash\necho "$*" >> "${argsFile}"\n${SUCCESS_VERDICT}`);
  const w = startWorker(s, { WORKER_PREFLIGHT_POLL_SEC: '1', WORKER_HEARTBEAT_SEC: '1' });
  const online = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return h.state === 'idle' && h.preflightProtocol >= 1 && h;
  });
  assert.ok(online, w.output());
  const { cookies, csrf } = await adminLogin(s);
  const res = await s.app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh', cookies,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf },
    payload: JSON.stringify({ mode: 'discussion', stage: 'council' }),
  });
  assert.equal(res.statusCode, 202, res.body);
  const requestId = JSON.parse(res.body).request.id;
  const completed = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    const pf = h.preflight;
    return pf && pf.providers && pf.providers.Claude && pf.providers.Codex && pf.providers.Antigravity && h;
  });
  assert.ok(completed, w.output());
  assert.equal(completed.preflight.providers.Claude.bindingKey, undefined);
  assert.equal(completed.preflight.providers.Claude.scopeKind, 'discussion');
  const args = readFileSync(argsFile, 'utf8');
  assert.match(args, /--providers claude,codex,agy/);
  const status = await s.app.inject({ url: `/admin/worker/preflight?requestId=${encodeURIComponent(requestId)}`, cookies });
  const body = JSON.parse(status.body);
  assert.equal(body.requestFound, true);
  assert.equal(body.request.status, 'completed');
  assert.ok(body.request.result.providers.Claude);
});

test('端到端：waiting 暂停态手工刷新回写快照且不修改自动复查与冻结议题', { skip: !hasPython && '未安装 python3', timeout: 40000 }, async (t) => {
  const s = await setup('manual-waiting', t);
  const counter = join(s.home, 'manual-wait.count');
  const running = join(s.home, 'manual-wait.running');
  const cancelled = join(s.home, 'manual-wait.cancelled');
  manualPreflightScript(s, `#!/usr/bin/env bash
n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${counter}"
if [ "$n" -eq 3 ]; then
  mktemp -d "$TMPDIR/lease-test.XXXXXXXX" > "${running}"
  sleep 30
fi
if [ "$n" -eq 5 ]; then
  touch "${cancelled}"
  sleep 30
fi
if [ "$n" -eq 1 ]; then
  cat > "$QUOTA_RESULT_FILE" <<'JSON'
{"quota_level":0,"config_level":0,"seat_level":0,"overall":0,"providers":["claude","codex","agy"],"details":{"Claude":{"level":0,"lines":["余额正常"]},"Codex":{"level":2,"lines":["7 天窗口：已用 97% ⛔，12-31 10:00 重置"]},"Antigravity":{"level":0,"lines":["余额正常"]}}}
JSON
  printf 'Claude：✅ 可用\\nCodex：⛔ 不可用\\n  - 7 天窗口：已用 97%% ⛔，12-31 10:00 重置\\nAntigravity：✅ 可用\\n\\n结论：不建议开始\\n'
  exit 2
fi
${SUCCESS_VERDICT}`);
  const w = startWorker(s, { WORKER_PREFLIGHT_POLL_SEC: '1', WORKER_HEARTBEAT_SEC: '1' });
  const waiting = await waitFor(() => {
    const t = s.db.get('SELECT status, progress FROM topics WHERE id = :id', { id: s.topicId });
    const p = JSON.parse(t.progress || '{}');
    return t.status === 'discussing' && p.waiting?.until && p;
  });
  assert.ok(waiting, w.output());
  const until = waiting.waiting.until;
  const hb = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return h.state === 'waiting' && h.preflightProtocol >= 1 && h;
  });
  assert.ok(hb, w.output());
  const { cookies, csrf } = await adminLogin(s);
  const refresh = () => s.app.inject({
    method: 'POST', url: '/admin/worker/preflight/refresh', cookies,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf },
    payload: JSON.stringify({ mode: 'discussion', stage: 'council' }),
  });
  const res = await refresh();
  assert.equal(res.statusCode, 202, res.body);
  const refreshed = await waitFor(() => {
    const h = JSON.parse(s.db.getMeta('worker_status') || '{}');
    const pf = h.preflight;
    return pf && pf.providers && pf.providers.Codex && pf.providers.Codex.level === 0 && h;
  });
  assert.ok(refreshed, w.output());
  const after = s.db.get('SELECT status, progress, runner_type FROM topics WHERE id = :id', { id: s.topicId });
  assert.equal(after.status, 'discussing');
  assert.equal(JSON.parse(after.progress).waiting.until, until, '手工刷新不得修改自动复查截止');
  assert.equal(after.runner_type, null, '手工刷新不得改动冻结议题的执行器');
  const second = await refresh();
  assert.equal(second.statusCode, 202, second.body);
  const privateDir = await waitFor(() => existsSync(running) && readFileSync(running, 'utf8').trim());
  assert.ok(privateDir && existsSync(privateDir), w.output());
  const leaseMeta = JSON.parse(s.db.getMeta('worker_preflight_refresh'));
  assert.equal(leaseMeta.active.id, JSON.parse(second.body).request.id);
  leaseMeta.active.lease.until = new Date(Date.now() - 1).toISOString();
  s.db.setMeta('worker_preflight_refresh', JSON.stringify(leaseMeta));
  assert.ok(await waitFor(() => !existsSync(privateDir)
    && JSON.parse(s.db.getMeta('worker_status')).state === 'waiting'), w.output());

  const third = await refresh();
  assert.equal(third.statusCode, 202, third.body);
  const again = await waitFor(() => {
    const hb = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return hb.state === 'waiting' && hb.preflightSeq > refreshed.preflightSeq && hb;
  });
  assert.ok(again, w.output());
  const stillWaiting = s.db.get('SELECT progress FROM topics WHERE id = :id', { id: s.topicId });
  assert.equal(JSON.parse(stillWaiting.progress).waiting.until, until);

  const fourth = await refresh();
  assert.equal(fourth.statusCode, 202, fourth.body);
  assert.ok(await waitFor(() => existsSync(cancelled)), w.output());
  s.app.topics.cancel(s.topicId, 'test');
  const closed = await waitFor(() => {
    const pf = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return pf.state === 'idle' && pf;
  });
  assert.ok(closed, w.output());
  assert.equal(closed.preflightSeq, again.preflightSeq, '取消在途探测后不得发布新快照');

});

test('端到端：v2 冻结宿主与部署默认不同时，心跳、阶段摘要与私有归档口径一致且无误报', { skip: !hasPython && '未安装 python3', timeout: 60000 }, async (t) => {
  const s = await setup('host-v2-match', t);
  activateV2(s, { hostModel: 'claude-sonnet-5-5', hostEffort: 'high' });
  const topicPublicId = s.db.get('SELECT public_id FROM topics WHERE id = :id', { id: s.topicId }).public_id;
  const w = startWorker(s, {
    CLAUDE_HOST_MODEL: 'claude-opus-5-5', WORKER_HEARTBEAT_SEC: '1', FAKE_ACTIVITY_STAGE: 'r1',
  });
  const running = await waitFor(() => {
    const hb = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return hb.state === 'running' && hb.activity?.topic === topicPublicId
      && hb.modelConfig?.hostScope === 'topic' && hb.modelConfig?.actualHostModel === 'claude-sonnet-5-5' && hb;
  }, 20000);
  assert.ok(running, w.output());
  assert.equal(running.modelConfig.hostModel, 'claude-sonnet-5-5');
  assert.equal(running.modelConfig.hostEffort, 'high');
  assert.equal(running.modelConfig.hostModelSource, 'topic_frozen');
  assert.equal(running.modelConfig.defaultHostModel, 'claude-opus-5-5');
  assert.equal(running.modelConfig.actualHostTopic, topicPublicId);
  assert.equal(running.modelConfig.actualHostStage, 'r1');
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }), 45000);
  assert.ok(done, w.output());
  const events = s.db.all("SELECT message FROM topic_events WHERE topic_id = :id AND internal = 1", { id: s.topicId })
    .map((e) => e.message || '').join('\n');
  assert.match(events, /议题冻结/);
  assert.match(events, /会话报告 claude-sonnet-5-5/);
  assert.ok(!events.includes('与固定值不一致'), '冻结值与默认值不同且会话一致时不得误报');
  assert.ok(!events.includes('无法核实'));
  const usageRoot = join(s.discussHome, done.workdir, 'sota', 'usage');
  const usageDirs = readdirSync(usageRoot).filter((name) => existsSync(join(usageRoot, name, 'host.json')));
  assert.ok(usageDirs.length >= 7);
  for (const name of usageDirs) {
    const host = JSON.parse(readFileSync(join(usageRoot, name, 'host.json'), 'utf8'));
    assert.equal(host.requested_model, 'claude-sonnet-5-5', name);
    assert.equal(host.requested_model_source, 'topic_frozen', name);
    assert.equal(host.deployment_default_model, 'claude-opus-5-5', name);
    assert.deepEqual(host.expected_models, ['claude-sonnet-5-5'], name);
    assert.equal(host.model_verification, 'matched', name);
    assert.equal(host.init_model, 'claude-sonnet-5-5', name);
  }
  const idle = await waitFor(() => {
    const hb = JSON.parse(s.db.getMeta('worker_status') || '{}');
    return hb.state === 'idle' && hb.modelConfig?.hostScope === 'idle' && hb;
  }, 10000);
  assert.ok(idle, w.output());
  assert.equal(idle.modelConfig.hostModel, 'claude-opus-5-5');
  assert.equal(idle.modelConfig.hostEffort, '');
  assert.equal(idle.modelConfig.actualHostModel, '');
  assert.equal(idle.modelConfig.defaultHostModel, 'claude-opus-5-5');
  assert.equal(idle.modelConfig.actualHostTopic, '');
});

test('端到端：会话偏离冻结宿主且恰好等于部署默认值时仍告警并保留原值归档', { skip: !hasPython && '未安装 python3', timeout: 60000 }, async (t) => {
  const s = await setup('host-v2-mismatch', t);
  activateV2(s, { hostModel: 'claude-sonnet-5-5', hostEffort: 'high' });
  const w = startWorker(s, {
    CLAUDE_HOST_MODEL: 'claude-opus-5-5', FAKE_INIT_MODEL: 'claude-opus-5-5', WORKER_HEARTBEAT_SEC: '1',
  });
  const done = await waitFor(() => s.db.get("SELECT * FROM topics WHERE id = :id AND status = 'completed'", { id: s.topicId }), 45000);
  assert.ok(done, w.output());
  const events = s.db.all("SELECT message FROM topic_events WHERE topic_id = :id AND internal = 1", { id: s.topicId })
    .map((e) => e.message || '').join('\n');
  assert.match(events, /与固定值不一致/);
  assert.match(events, /预期 claude-sonnet-5-5/);
  assert.match(events, /报告 claude-opus-5-5/);
  assert.ok(!events.includes('无法核实'));
  const usageRoot = join(s.discussHome, done.workdir, 'sota', 'usage');
  const usageDirs = readdirSync(usageRoot).filter((name) => existsSync(join(usageRoot, name, 'host.json')));
  assert.ok(usageDirs.length >= 7);
  for (const name of usageDirs) {
    const host = JSON.parse(readFileSync(join(usageRoot, name, 'host.json'), 'utf8'));
    assert.equal(host.requested_model, 'claude-sonnet-5-5', name);
    assert.equal(host.deployment_default_model, 'claude-opus-5-5', name);
    assert.equal(host.init_model, 'claude-opus-5-5', name);
    assert.equal(host.model_verification, 'mismatch', name);
  }
});

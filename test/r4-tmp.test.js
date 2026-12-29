// 第四轮自动续修配置解析与合成协议样本自洽检查（协议主回归见 topics.test.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAutoR4Topics } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createDiscussionModels, computeConfigDigest } from '../src/services/discussion-models.js';

test('DISCUSS_AUTO_R4_TOPICS 解析：空白关闭、去空白、去重与非法整组关闭', () => {
  assert.deepEqual(parseAutoR4Topics(undefined), { topics: [], valid: true });
  assert.deepEqual(parseAutoR4Topics('   '), { topics: [], valid: true });
  assert.deepEqual(parseAutoR4Topics(' a1 , b-2,a1 '), { topics: ['a1', 'b-2'], valid: true });
  for (const bad of ['a*', 'a,b c', 'a,,b', 'a/b', 42, [1], ['ok', 'bad*'], 'x'.repeat(41)]) {
    assert.equal(parseAutoR4Topics(bad).valid, false, String(bad));
    assert.deepEqual(parseAutoR4Topics(bad).topics, []);
  }
});

test('r4-auto-revision 合成正例样本结构与摘要格式自洽', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/r4-auto-revision.json', import.meta.url), 'utf8'));
  assert.equal(fx.commit, 'bd6b750968d0b039b3293e9d877d5ef14a8c5639');
  assert.equal(fx.frozenConfig.protocol, 2);
  assert.equal(fx.frozenConfig.council.seats.length, 5);
  assert.ok(fx.frozenConfig.council.seats.some((s) => s.routeId === 'route-deepseek-compat'));
  assert.match(fx.archiveDigest, /^[0-9a-f]{64}$/);
  assert.equal(fx.evidence.verdict.status, 'completed');
  assert.equal(fx.evidence.verdict.seat_verdicts.length, 5);
  assert.equal(fx.evidence.verdict.strong_objections.length, 1);
  assert.equal(fx.evidence.verdict.strong_objections[0].seat, 'skeptic');
  assert.equal(fx.evidence.verdict.blocking[0].quoteDigest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('r4-auto-revision 冻结配置可通过站点 protocol 2 校验并产出稳定摘要', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/r4-auto-revision.json', import.meta.url), 'utf8'));
  const db = openDb(':memory:');
  try {
    db.setMeta('discussion_execution_settings_v2', JSON.stringify({
      changeId: 'fx', active: structuredClone(fx.frozenConfig), pending: null, inventory: null, refresh: null,
    }));
    const models = createDiscussionModels(db, { audit: () => {} });
    const active = models.active();
    assert.equal(active.protocol, 2);
    assert.match(computeConfigDigest(active), /^[0-9a-f]{64}$/);
  } finally { db.close(); }
});

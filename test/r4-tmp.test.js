// 第四轮自动续修配置解析与合成协议样本自洽检查（协议主回归见 topics.test.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAutoR4Topics } from '../src/config.js';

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
  assert.equal(fx.commit, '5b228194e990cb848513e4eb55d771062977d825');
  assert.equal(fx.frozenConfig.protocol, 1);
  assert.equal(fx.frozenConfig.rows.length, 6);
  assert.match(fx.archiveDigest, /^[0-9a-f]{64}$/);
  assert.equal(fx.evidence.verdict.status, 'completed');
  assert.equal(fx.evidence.verdict.seat_verdicts.length, 5);
  assert.equal(fx.evidence.verdict.strong_objections.length, 1);
  assert.equal(fx.evidence.verdict.blocking[0].quoteDigest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

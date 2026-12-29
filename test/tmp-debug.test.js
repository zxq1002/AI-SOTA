// 第四轮有限自动续修协议样本自洽检查（完整站点事务回归见 test/topics.test.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('r4-auto-revision protocol 2 混合五席样本的兼容证明与上游映射自洽', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/r4-auto-revision.json', import.meta.url), 'utf8'));
  const seats = fx.frozenConfig.council.seats;
  const bindings = fx.frozenConfig.bindings;
  const compatSeats = seats.filter((s) => {
    const b = bindings[s.bindingRef];
    return b.runnerType === 'claude' && s.routeId && !['native', 'route-anthropic-native'].includes(s.routeId);
  });
  assert.ok(compatSeats.length > 0);
  assert.ok(seats.some((s) => !bindings[s.bindingRef].routeId || bindings[s.bindingRef].routeId === 'native'));
  const proofs = fx.evidence.verdict.seat_origin_proofs;
  assert.equal(proofs.length, 5);
  for (const seat of compatSeats) {
    const binding = bindings[seat.bindingRef];
    const route = fx.frozenConfig.routes.find((r) => r.id === seat.routeId);
    const proof = proofs.find((p) => p.seatId === seat.id);
    const mapped = route.models[binding.modelId] || route.models['*'];
    const upstream = mapped.upstreamModel === '*' ? binding.modelId : mapped.upstreamModel;
    assert.equal(proof.requestModel, binding.modelId);
    assert.equal(proof.actualModel, upstream);
    assert.equal(proof.expectedModel, upstream);
    assert.ok(proof.actualModel !== proof.requestModel, '正例需覆盖请求别名与上游模型不同的映射');
    assert.ok(Array.isArray(proof.requestCorrelationIds) && proof.requestCorrelationIds.length > 0);
    assert.equal(new Set(proof.requestCorrelationIds).size, proof.requestCorrelationIds.length);
    assert.equal(proof.responseSha256.length, proof.requestCorrelationIds.length);
    assert.ok(proof.artifactSha256['independent-advice']);
    assert.ok(proof.artifactSha256['cross-critique']);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

function firstTwo(input) {
  return Array.from(input.trim()).slice(0, 2).join('');
}

test('runner250-codex trims and takes the first two ASCII characters', () => {
  assert.equal(firstTwo(' abc '), 'ab');
});

test('runner250-codex trims and takes the first two Unicode code points', () => {
  assert.equal(firstTwo(' 😀ab '), '😀a');
  assert.equal(firstTwo(' a😀b '), 'a😀');
});

import test from 'node:test';
import assert from 'node:assert/strict';

function firstTwo(input) {
  return input.trim().slice(0, 2);
}

test('runner250-codex trims and takes the first two ASCII characters', () => {
  assert.equal(firstTwo(' abc '), 'ab');
});

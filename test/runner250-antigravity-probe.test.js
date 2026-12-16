import { test } from 'node:test';
import assert from 'node:assert/strict';

function trimPrefixTwo(input) {
  return String(input).trim().slice(0, 2);
}

test('runner250-antigravity: trims whitespace and returns first two ASCII characters', () => {
  assert.equal(trimPrefixTwo(' abc '), 'ab');
  assert.equal(trimPrefixTwo('  a  '), 'a');
  assert.equal(trimPrefixTwo('   '), '');
});

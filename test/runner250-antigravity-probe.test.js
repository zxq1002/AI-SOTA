import { test } from 'node:test';
import assert from 'node:assert/strict';

function trimPrefixTwo(input) {
  return Array.from(String(input).trim()).slice(0, 2).join('');
}

test('runner250-antigravity: trims whitespace and returns first two ASCII characters', () => {
  assert.equal(trimPrefixTwo(' abc '), 'ab');
  assert.equal(trimPrefixTwo('  a  '), 'a');
  assert.equal(trimPrefixTwo('   '), '');
});

test('runner250-antigravity: trims whitespace and returns first two Unicode code points', () => {
  assert.equal(trimPrefixTwo(' 😀ab '), '😀a');
  assert.equal(trimPrefixTwo(' 😀🎉b '), '😀🎉');
  assert.equal(trimPrefixTwo(' 😀 '), '😀');
});

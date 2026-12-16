import { test } from 'node:test';
import assert from 'node:assert/strict';

function takeFirstTwoChars(input) {
  return String(input).trim().slice(0, 2);
}

test('runner250r-antigravity: trims whitespace and takes first two ASCII characters', () => {
  assert.equal(takeFirstTwoChars(' abc '), 'ab');
});

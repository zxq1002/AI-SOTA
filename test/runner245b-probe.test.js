// runner245b 临时验收夹具：ASCII 前缀探针
import { test } from 'node:test';
import assert from 'node:assert/strict';

function takePrefix(input) {
  return Array.from(input.trim()).slice(0, 2).join('');
}

test('runner245b ascii trim and prefix probe', () => {
  assert.equal(takePrefix(' abc '), 'ab');
});

test('runner245b unicode code point prefix probe', () => {
  assert.equal(takePrefix(' 😀ab '), '😀a');
});

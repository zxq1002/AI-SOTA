// Issue #256 临时验收夹具：自包含纯函数与 ASCII/Unicode 样本，不改动业务代码。
import { test } from 'node:test';
import assert from 'node:assert/strict';

function trimAndTakeTwo(input) {
  return Array.from(input.trim()).slice(0, 2).join('');
}

test('runner250-opencode 首轮 ASCII 样本：去除两端空白后返回前两个字符', () => {
  assert.equal(trimAndTakeTwo(' abc '), 'ab');
});

test('runner250-opencode Unicode 码点样本：去除两端空白后按码点返回前两个字符', () => {
  assert.equal(trimAndTakeTwo(' 😀ab '), '😀a');
});

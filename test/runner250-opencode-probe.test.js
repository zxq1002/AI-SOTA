// Issue #256 临时验收夹具：自包含纯函数与首轮 ASCII 样本，不改动业务代码。
import { test } from 'node:test';
import assert from 'node:assert/strict';

function trimAndTakeTwo(input) {
  return input.trim().slice(0, 2);
}

test('runner250-opencode 首轮 ASCII 样本：去除两端空白后返回前两个字符', () => {
  assert.equal(trimAndTakeTwo(' abc '), 'ab');
});

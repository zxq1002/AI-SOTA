// #246 OpenCode 隔离自测临时夹具（Relates to #246）
import test from 'node:test';
import assert from 'node:assert/strict';

function trimAndTakeFirstTwo(input) {
  return input.trim().slice(0, 2);
}

test('runner245: 去除两端空白后截取前两个字符', () => {
  assert.equal(trimAndTakeFirstTwo(' abc '), 'ab');
});

// PushPlus 共享客户端：分类重试、3 秒/9 秒退避、结构化回执、停止业务码与送达未知
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPushNotifier, PushPlusError, PUSH_CODE_STOP_ACCOUNT, PUSH_CODE_STOP_OTHER } from '../src/lib/pushplus.js';

const cfg = { pushplus: { token: 'test-token' } };
const msg = { title: '标题', content: '正文' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// 官方 /send 异步响应：code 200 时流水号直接放在 data 字段（字符串），见消息接口文档
const accepted = (data) => json({ code: 200, msg: '请求成功', data });
const timeoutError = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; return e; };

// 逐步响应：第 i 次调用取 steps[i]，越界沿用最后一步；函数值表示抛出；Response 每次调用克隆一份
function responder(steps) {
  const calls = [];
  const fetchImpl = async () => {
    calls.push(calls.length);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (typeof step === 'function') throw step();
    return step instanceof Response ? step.clone() : step;
  };
  fetchImpl.callCount = () => calls.length;
  return fetchImpl;
}

test('未配置令牌返回 null', () => {
  assert.equal(createPushNotifier({}), null);
  assert.equal(createPushNotifier({ pushplus: {} }), null);
});

test('受理返回结构化回执；受理即停不等待', async () => {
  const fetchImpl = responder([accepted('3cbc5eab19fe512e80677540fbde332a')]);
  const waits = [];
  const pusher = createPushNotifier(cfg, fetchImpl);
  const receipt = await pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } });
  assert.deepEqual(receipt, { status: 'accepted', serial: '3cbc5eab19fe512e80677540fbde332a', attempts: 1 });
  assert.equal(fetchImpl.callCount(), 1);
  assert.deepEqual(waits, []);
});

test('受理但缺少流水号时 serial 为 null；data 为对象时按 batchSend 形态取 shortCode', async () => {
  const missing = createPushNotifier(cfg, responder([accepted(null), accepted(''), accepted(undefined)]));
  for (let i = 0; i < 3; i++) {
    const receipt = await missing.send(msg);
    assert.deepEqual(receipt, { status: 'accepted', serial: null, attempts: 1 });
  }
  // 兜底：若上游按 batchSend 形态返回对象，取 shortCode（或 data）作为流水号
  const shaped = createPushNotifier(cfg, responder([json({ code: 200, data: { shortCode: 'SC-9', code: 200 } })]));
  assert.deepEqual(await shaped.send(msg), { status: 'accepted', serial: 'SC-9', attempts: 1 });
  const nested = createPushNotifier(cfg, responder([json({ code: 200, data: { data: 'NEST-1' } })]));
  assert.deepEqual(await nested.send(msg), { status: 'accepted', serial: 'NEST-1', attempts: 1 });
  // 兜底字段是嵌套对象或数字流水号以外的类型时不 stringify 成垃圾流水号
  const garbage = createPushNotifier(cfg, responder([json({ code: 200, data: { shortCode: { x: 1 }, data: { y: 2 } } })]));
  assert.deepEqual(await garbage.send(msg), { status: 'accepted', serial: null, attempts: 1 });
  const numeric = createPushNotifier(cfg, responder([json({ code: 200, data: 20261120 })]));
  assert.deepEqual(await numeric.send(msg), { status: 'accepted', serial: '20261120', attempts: 1 });
});

test('首次超时、第二次受理：按 3 秒退避重试一次', async () => {
  const fetchImpl = responder([timeoutError, accepted('SP-2')]);
  const waits = [];
  const pusher = createPushNotifier(cfg, fetchImpl);
  const receipt = await pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } });
  assert.deepEqual(receipt, { status: 'accepted', serial: 'SP-2', attempts: 2 });
  assert.deepEqual(waits, [3000]);
});

test('连续三次超时：3 秒、9 秒退避后拒绝，保留「请求超时，送达未知」', async () => {
  const fetchImpl = responder([timeoutError]);
  const waits = [];
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } }), (e) => {
    assert.ok(e instanceof PushPlusError);
    assert.equal(e.category, 'timeout');
    assert.equal(e.attempts, 3);
    assert.equal(e.outcome, 'unknown');
    assert.equal(e.timedOut, true);
    return true;
  });
  assert.deepEqual(waits, [3000, 9000], '退避参数固定为 3 秒与 9 秒');
  assert.equal(fetchImpl.callCount(), 3);
});

test('尝试次数上限为 3：更多次数也不会超出三次请求', async () => {
  const fetchImpl = responder([timeoutError]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg, { maxAttempts: 5, backoffMs: [3000, 9000, 15000], waitImpl: async () => {} }));
  assert.equal(fetchImpl.callCount(), 3);
});

test('HTTP 429 与 5xx 未明确拒绝时按退避重试；恢复后受理', async () => {
  for (const status of [429, 500, 503]) {
    const fetchImpl = responder([json({ code: 9999, msg: 'busy' }, status), accepted('SP-R')]);
    const pusher = createPushNotifier(cfg, fetchImpl);
    const receipt = await pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} });
    assert.deepEqual(receipt, { status: 'accepted', serial: 'SP-R', attempts: 2 }, `HTTP ${status} 恢复后受理`);
  }
});

test('HTTP 5xx 响应携带明确拒绝的业务码时优先停止', async () => {
  const fetchImpl = responder([json({ code: 903, msg: 'bad token' }, 503)]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
    assert.equal(e.category, 'rejected');
    assert.equal(e.code, 903);
    assert.equal(e.outcome, 'failed');
    return true;
  });
  assert.equal(fetchImpl.callCount(), 1);
});

test('HTTP 成功且业务码 500（系统异常）：额度内重试，连续三次后拒绝', async () => {
  const fetchImpl = responder([json({ code: 500, msg: 'system error' })]);
  const waits = [];
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } }), (e) => {
    assert.equal(e.category, 'server_busy');
    assert.equal(e.code, 500);
    assert.equal(e.attempts, 3);
    assert.equal(e.outcome, 'unknown');
    return true;
  });
  assert.deepEqual(waits, [3000, 9000]);
  const recovers = createPushNotifier(cfg, responder([json({ code: 500, msg: 'x' }), accepted('SP-500')]));
  assert.deepEqual(await recovers.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), { status: 'accepted', serial: 'SP-500', attempts: 2 });
});

test('业务码 900/903/905/999 立即停止：账号受限、令牌无效、未实名、服务端校验错误', async () => {
  for (const code of [...PUSH_CODE_STOP_ACCOUNT.keys()]) {
    const fetchImpl = responder([json({ code, msg: 'stop' })]);
    const pusher = createPushNotifier(cfg, fetchImpl);
    await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
      assert.equal(e.category, 'rejected', `业务码 ${code}`);
      assert.equal(e.code, code);
      assert.equal(e.attempts, 1);
      assert.equal(e.outcome, 'failed');
      assert.ok(e.message.includes(PUSH_CODE_STOP_ACCOUNT.get(code)), `业务码 ${code} 记录原因`);
      return true;
    });
    assert.equal(fetchImpl.callCount(), 1, `业务码 ${code} 不重试`);
  }
});

test('业务码 302/401/403/600/805/888 立即停止：登录、授权、数据或账户问题', async () => {
  for (const code of [...PUSH_CODE_STOP_OTHER.keys()]) {
    const fetchImpl = responder([json({ code, msg: 'stop' })]);
    const pusher = createPushNotifier(cfg, fetchImpl);
    await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
      assert.equal(e.category, 'rejected', `业务码 ${code}`);
      assert.equal(e.code, code);
      assert.equal(e.attempts, 1);
      assert.ok(e.message.includes(PUSH_CODE_STOP_OTHER.get(code)), `业务码 ${code} 记录原因`);
      return true;
    });
    assert.equal(fetchImpl.callCount(), 1, `业务码 ${code} 不重试`);
  }
});

test('HTTP 成功但业务码未知或响应无法判读：停止并标记送达未知', async () => {
  const unknownCode = createPushNotifier(cfg, responder([json({ code: 777, msg: '?' })]));
  await assert.rejects(unknownCode.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
    assert.equal(e.category, 'unknown_code');
    assert.equal(e.outcome, 'unknown');
    assert.equal(e.attempts, 1);
    return true;
  });
  const unreadable = createPushNotifier(cfg, responder([new Response('gateway junk', { status: 200 })]));
  await assert.rejects(unreadable.send(msg), (e) => {
    assert.equal(e.category, 'unreadable');
    assert.equal(e.outcome, 'unknown');
    return true;
  });
  // 缺码形态不隐式转成 0：null、空串、false 与缺失均归「响应无法判读」而非「未知业务码 0」
  for (const body of [{ msg: 'no code' }, { code: null, msg: 'x' }, { code: '', msg: 'x' }, { code: false, msg: 'x' }]) {
    const missing = createPushNotifier(cfg, responder([json(body)]));
    await assert.rejects(missing.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
      assert.equal(e.category, 'unreadable', JSON.stringify(body));
      assert.equal(e.code, null, JSON.stringify(body));
      assert.match(e.message, /无法判读/, JSON.stringify(body));
      return true;
    });
  }
});

test('响应体读取超时或断连进入重试；仅 JSON 格式错误归为无法判读', async () => {
  const hangBody = () => ({ ok: true, status: 200, json: () => Promise.reject(timeoutError()) });
  // 200 响应头后挂起响应体：按请求超时进入退避重试，恢复后受理
  const recovers = createPushNotifier(cfg, responder([hangBody(), accepted('SP-BODY')]));
  const waits = [];
  const receipt = await recovers.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } });
  assert.deepEqual(receipt, { status: 'accepted', serial: 'SP-BODY', attempts: 2 });
  assert.deepEqual(waits, [3000]);
  // 连续三次响应体超时：3 秒、9 秒退避后拒绝，保留「请求超时，送达未知」
  const alwaysHang = createPushNotifier(cfg, responder([hangBody()]));
  await assert.rejects(alwaysHang.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
    assert.equal(e.category, 'timeout');
    assert.equal(e.attempts, 3);
    assert.equal(e.timedOut, true);
    return true;
  });
  // 响应体读取中断连（非超时、非 JSON 语法错误）：按连接失败重试
  const dropped = () => ({ ok: true, status: 200, json: () => Promise.reject(new TypeError('terminated')) });
  const reconnect = createPushNotifier(cfg, responder([dropped(), accepted('SP-DROP')]));
  assert.deepEqual(await reconnect.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }),
    { status: 'accepted', serial: 'SP-DROP', attempts: 2 });
  // JSON 语法错误（无法判读）不重试
  const badJson = createPushNotifier(cfg, responder([{ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token')) }]));
  await assert.rejects(badJson.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
    assert.equal(e.category, 'unreadable');
    assert.equal(e.attempts, 1);
    return true;
  });
});

test('其他 HTTP 拒绝（4xx）：不重试，缺少可判读回执标记送达未知', async () => {
  const fetchImpl = responder([json({ msg: 'nope' }, 403)]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
    assert.equal(e.category, 'http_rejected');
    assert.equal(e.httpStatus, 403);
    assert.equal(e.outcome, 'unknown');
    assert.equal(e.attempts, 1);
    return true;
  });
  assert.equal(fetchImpl.callCount(), 1);
});

test('简报共用客户端默认单次发送：失败不重试', async () => {
  const fetchImpl = responder([timeoutError]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  await assert.rejects(pusher.send(msg), (e) => {
    assert.equal(e.attempts, 1);
    assert.equal(e.category, 'timeout');
    return true;
  });
  assert.equal(fetchImpl.callCount(), 1);
});

test('连接失败按可恢复处理：重试后受理', async () => {
  const fetchImpl = responder([() => new Error('ECONNRESET'), accepted('SP-N')]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  const receipt = await pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} });
  assert.deepEqual(receipt, { status: 'accepted', serial: 'SP-N', attempts: 2 });
});

test('明确拒绝的 HTTP 状态在响应体读取失败时按 HTTP 拒绝处理，不重试', async () => {
  for (const status of [401, 403]) {
    // 已收到明确拒绝的响应头、读取响应体时超时：不再发起第二次请求
    const hang = () => ({ ok: false, status, json: () => Promise.reject(timeoutError()) });
    const fetchImpl = responder([hang()]);
    await assert.rejects(createPushNotifier(cfg, fetchImpl).send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
      assert.equal(e.category, 'http_rejected', `HTTP ${status}`);
      assert.equal(e.httpStatus, status);
      assert.equal(e.attempts, 1);
      return true;
    });
    assert.equal(fetchImpl.callCount(), 1, `HTTP ${status} 不重试`);
    // 响应体断连形态同样按 HTTP 拒绝
    const drop = () => ({ ok: false, status, json: () => Promise.reject(new TypeError('terminated')) });
    const fetchImpl2 = responder([drop()]);
    await assert.rejects(createPushNotifier(cfg, fetchImpl2).send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} }), (e) => {
      assert.equal(e.category, 'http_rejected', `HTTP ${status} 断连`);
      assert.equal(e.attempts, 1);
      return true;
    });
    assert.equal(fetchImpl2.callCount(), 1);
  }
  // 429 与 5xx 的响应体读取超时保留为暂时故障，按退避重试
  for (const status of [429, 503]) {
    const hang = () => ({ ok: status < 500, status, json: () => Promise.reject(timeoutError()) });
    const fetchImpl = responder([hang(), accepted(`SP-${status}`)]);
    const receipt = await createPushNotifier(cfg, fetchImpl).send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async () => {} });
    assert.deepEqual(receipt, { status: 'accepted', serial: `SP-${status}`, attempts: 2 }, `HTTP ${status}`);
  }
});

test('首次超时、后续明确拒绝：停止重试并保留业务码，整次通知按「请求超时，送达未知」记录', async () => {
  const fetchImpl = responder([timeoutError, json({ code: 900, msg: '受限' })]);
  const pusher = createPushNotifier(cfg, fetchImpl);
  const waits = [];
  await assert.rejects(pusher.send(msg, { maxAttempts: 3, backoffMs: [3000, 9000], waitImpl: async (ms) => { waits.push(ms); } }), (e) => {
    assert.equal(e.category, 'rejected');
    assert.equal(e.code, 900);
    assert.equal(e.attempts, 2);
    // 首次超时的请求可能已被上游受理：整次通知终态为「请求超时，送达未知」，业务码与尝试次数保留
    assert.equal(e.timedOut, true);
    assert.ok(e.message.includes('业务码 900'));
    return true;
  });
  assert.deepEqual(waits, [3000]);
  assert.equal(fetchImpl.callCount(), 2);
});

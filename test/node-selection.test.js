import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeNodes } from '../lib/node-selection.js';

test('按成功延迟排序，忽略异常、超时和无效响应', async () => {
  const progress = [];
  const values = { slow: 180, fast: 21, tie: 21, zero: 0, invalid: NaN, negative: -1 };
  const result = await probeNodes(['slow', 'broken', 'fast', 'tie', 'zero', 'invalid', 'negative'], async (name) => {
    if (name === 'broken') throw new Error('timeout');
    return values[name];
  }, { onProgress: (value) => progress.push(value) });
  assert.deepEqual(result.ranked, ['fast', 'tie', 'slow']);
  assert.equal(result.results.broken, null);
  assert.equal(result.results.zero, null);
  assert.equal(result.results.invalid, null);
  assert.equal(result.results.negative, null);
  assert.equal(result.tested, 7);
  assert.deepEqual(progress.map((value) => value.tested), [1, 2, 3, 4, 5, 6, 7]);
});

test('最多同时检测四个节点，并覆盖完整节点列表', async () => {
  let active = 0;
  let peak = 0;
  const names = Array.from({ length: 91 }, (_, index) => `node-${index}`);
  const result = await probeNodes(names, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(setImmediate);
    active -= 1;
    return 30;
  });
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.equal(result.tested, 91);
  assert.equal(result.ranked.length, 91);
});

test('全部节点失败时不选中任何节点', async () => {
  const result = await probeNodes(['a', 'b'], async () => { throw new Error('unreachable'); });
  assert.deepEqual(result.ranked, []);
  assert.equal(result.tested, 2);
});

test('空节点列表不发起请求', async () => {
  let called = false;
  const result = await probeNodes([], async () => { called = true; });
  assert.equal(called, false);
  assert.equal(result.tested, 0);
});

test('取消在途测速后不调度后续节点', async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = probeNodes(['a', 'b', 'c', 'd', 'e', 'f'], async (_name, signal) => {
    calls += 1;
    await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return 1;
  }, { signal: controller.signal });
  controller.abort(new Error('cancelled by user'));
  await assert.rejects(result, /cancelled by user/);
  assert.equal(calls, 4);
});

test('已经取消时不发起任何测速', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stopped'));
  let calls = 0;
  await assert.rejects(probeNodes(['a'], async () => { calls += 1; }, { signal: controller.signal }), /stopped/);
  assert.equal(calls, 0);
});

test('节点名称与对象原型属性重名时仍可测速选择', async () => {
  const result = await probeNodes(['__proto__', 'constructor', 'toString'], async () => 7);
  assert.deepEqual(result.ranked, ['__proto__', 'constructor', 'toString']);
  assert.equal(Object.keys(result.results).length, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(result.results, '__proto__'), true);
});

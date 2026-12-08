// node --test test/limits.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict';
import { num, paging, isAddress, isHash, gate, keeper } from '../src/limits.js';
const req = (ip, query = {}) => ({ ip, query }), later = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go }; }, tick = () => new Promise(setImmediate);

test('numbers from the address bar are always usable', () => {
  for (const v of ['abc', '', undefined, null, ['1'], { a: 1 }, 'NaN', '1e9', '1.5', '0x10', '9'.repeat(30), '1;drop table txs', '١٢']) assert.equal(num(v, 25, 1, 100), 25, String(v));
  assert.deepEqual([num('-5', 25, 1, 100), num('0', 25, 1, 100), num('7', 25, 1, 100), num(' 7 ', 25, 1, 100), num('5000', 25, 1, 100)], [1, 1, 7, 7, 100]);
  assert.deepEqual(paging(req('1', { page: 'x', limit: '-1' })), { page: 0, limit: 1, offset: 0, deep: false }); assert.equal(paging(req('1', { page: '100', limit: '25' })).deep, false); assert.equal(paging(req('1', { page: '201', limit: '25' })).deep, true);
  assert.ok(Number.isSafeInteger(paging(req('1', { page: '999999999999999', limit: '100' })).offset));
});
test('only real addresses and hashes', () => {
  assert.ok(isAddress('0x' + 'aB'.repeat(20)) && isAddress('ab'.repeat(20)) && isHash('0x' + 'ab'.repeat(32)));
  for (const v of ['zz', '0x', '', null, '0x' + 'a'.repeat(39), '0x' + 'a'.repeat(41), "0x' or 1=1", ['0x' + 'a'.repeat(39)]]) { assert.ok(!isAddress(v), String(v)); assert.ok(!isHash(v), String(v)); }
});
test('expensive searches: a few at once, a share per visitor, a short line', async () => {
  let t = 0; const g = gate({ run: 2, mine: 1, wait: 2, waitMs: 80, perMinute: 5, now: () => t }), a = later(), b = later(), ran = [];
  const A = g(req('1.1.1.1'), () => { ran.push('A'); return a.p; }), A2 = g(req('1.1.1.1'), async () => { ran.push('A2'); return 'a2'; }), B = g(req('2.2.2.2'), () => { ran.push('B'); return b.p; }); await tick();
  assert.deepEqual(ran, ['A', 'B'], "the second visitor does not wait behind the first one's second search");
  const C = g(req('3.3.3.3'), async () => 'c'); await assert.rejects(g(req('4.4.4.4'), async () => 1), (e) => e.status === 503 && e.busy, 'the line is full');
  b.go('b'); assert.equal(await B, 'b'); assert.equal(await C, 'c', 'the third visitor goes before the first one\'s second search'); a.go('a'); assert.equal(await A, 'a'); assert.equal(await A2, 'a2');
  const slow = later(), S = [g(req('5.5.5.5'), () => slow.p), g(req('6.6.6.6'), () => slow.p)]; await assert.rejects(g(req('7.7.7.7'), async () => 1), (e) => e.status === 503, 'waits only so long'); slow.go(1); await Promise.all(S);
  await assert.rejects(g(req('8.8.8.8'), async () => { throw new Error('db'); }), /db/); assert.equal(await g(req('8.8.8.8'), async () => 'ok'), 'ok', 'a failure gives the place back');
  for (let i = 0; i < 5; i++) await g(req('2001:db8:1:2::' + i), async () => 1); await assert.rejects(g(req('2001:db8:1:2::99'), async () => 1), (e) => e.status === 429, 'one line is one visitor'); t = 61_000; assert.equal(await g(req('2001:db8:1:2::99'), async () => 1), 1);
});
test('an answer many people ask for is computed once', async () => {
  let t = 0, n = 0; const k = keeper(2, () => t), f = async () => ++n; assert.deepEqual(await Promise.all([k('x', 1000, f), k('x', 1000, f), k('x', 1000, f)]), [1, 1, 1]);
  t = 999; assert.equal(await k('x', 1000, f), 1); t = 2000; assert.equal(await k('x', 1000, f), 2);
  await assert.rejects(k('bad', 1000, async () => { throw new Error('x'); })); await tick(); assert.equal(await k('bad', 1000, async () => 'fine'), 'fine', 'failures are not kept');
  await k('a', 1e9, f); await k('b', 1e9, f); await k('c', 1e9, f); const before = n; await k('a', 1e9, f); assert.equal(n, before + 1, 'memory is bounded');
});

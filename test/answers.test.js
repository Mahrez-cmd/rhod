'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const REAL = Date.UTC(2026, 11, 24, 12, 0, 0), LATER = REAL + 3600_000 * 5;
/** Requests with what the real app answered, and what copies did; each a second after the other unless `apart` says how many ms. */
async function judged(real, copies, { apart = 1000, took = 5, same = false } = {}) {
  const { compare } = await import('../src/answers.ts');
  const kept = (x) => typeof x === 'string' ? { text: x } : x;
  const requests = real.map((x, i) => ({ seq: i + 1, sentAt: REAL + i * apart, body: {}, status: 200, sent: { method: 'POST', url: same ? '/same' : `/${i}`, raw: '' }, said: x === null ? undefined : { at: REAL + i * apart + took, kept: kept(x) } }));
  const { other, ...rest } = compare(requests, copies.map((c) => c.map((x, i) => x === null ? null : { at: LATER + i * 10, status: 200, kept: kept(x) })));
  return { ...rest, other: other.map((o) => o.request.seq) };
}
const ok = (of, renamed = 0) => ({ of, same: of, renamed, unsteady: 0, other: [] });

test('a counter that is one behind is noticed, from where it begins', async () => {
  const real = [1, 2, 3, 4, 5].map((n) => `{"result":${n}}`), missing = [1, 2, 2, 3, 4].map((n) => `{"result":${n}}`);
  assert.deepEqual(await judged(real, [real, real, real]), ok(5));
  assert.deepEqual(await judged(real, [missing, missing]), { of: 5, same: 2, renamed: 0, unsteady: 0, other: [3, 4, 5] });
  // Also when it is a number of ten digits, but not of this time, and when there are more answers than one in it.
  assert.deepEqual((await judged(['5000000001'], [['5000000002']])).other, [1]);
  assert.deepEqual((await judged(['[1,2]'], [['[1,2,3]']])).other, [1]);
});

test('ids and times may be new, and no more than those', async () => {
  const times = (at) => [`${at}`, `${Math.floor(at / 1000)}`, `${at}000`, `${at / 1000 + 0.25}`, new Date(at).toISOString(), new Date(at).toUTCString(), new Date(at).toISOString().slice(0, 19).replace('T', ' ')];
  assert.deepEqual(await judged(times(REAL), [times(LATER), times(LATER + 1000)]), ok(7, 7));
  const id = (n) => `{"id":"0f8fad5b-d9cb-469f-a165-7086728950${n}","token":"Zk3vQ81mLx90Tr5${n}"}`;
  assert.deepEqual(await judged([id(10), id(11)], [[id(20), id(21)]]), ok(2, 2));
  assert.deepEqual((await judged([`{"at":${REAL},"n":3}`], [[`{"at":${LATER},"n":4}`]])).other, [1]);
});

test('an id has to stand for the same one all the time', async () => {
  const [a, b] = [`${REAL}-0`, `${REAL}-1`], [x, y] = [`${LATER}-0`, `${LATER + 3}-0`];
  assert.deepEqual(await judged([a, b, `[${a},${b}]`], [[x, y, `[${x},${y}]`]]), ok(3, 3));
  assert.deepEqual((await judged([a, b, `[${a}]`], [[x, y, `[${y}]`]])).other, [3]); // it read the other one
  assert.deepEqual((await judged([a, b], [[x, x]])).other, [2]);
});

test('what differs from copy to copy says nothing, and neither does what was not kept', async () => {
  assert.deepEqual(await judged(['{"ms":3}', 'a'], [['{"ms":4}', 'a'], ['{"ms":7}', 'a']]), { of: 2, same: 1, renamed: 0, unsteady: 1, other: [] });
  assert.deepEqual(await judged([null, 'a', { hash: '1' }, { hash: '1' }], [['x', null, { hash: '2' }, { hash: '1' }]]), ok(1));
  assert.deepEqual(await judged(['a'], [[]]), ok(0));
});

test('two of the same at the same moment may have changed places, but one that is missing still shows', async () => {
  const count = (...n) => n.map(String), at = { apart: 1, took: 1.5, same: true };
  assert.deepEqual(await judged(count(1, 3, 2, 4), [count(1, 2, 3, 4)], at), ok(4));
  assert.deepEqual((await judged(count(1, 3, 2, 4), [count(1, 2, 3, 4)], { ...at, same: false })).other, [2, 3]); // not of the same request
  assert.deepEqual((await judged(count(1, 3, 2, 4), [count(1, 2, 3, 4)], { ...at, apart: 1000 })).other, [2, 3]); // not at the same moment
  assert.notDeepEqual((await judged(count(2, 3, 4, 5), [count(1, 2, 3, 4)], at)).other, []);
});

test('keeps the text of an answer, unpacked, and of a long one or no text a hash', async () => {
  const { keeper } = await import('../src/answers.ts');
  const keep = (body, encoding) => { const k = keeper(encoding); for (let i = 0; i < body.length; i += 7) k.add(body.subarray(i, i + 7)); return k.done(); };
  const text = Buffer.from('{"total":10000,"who":"Zoë"}');
  for (const [body, how] of [[text], [zlib.gzipSync(text), 'gzip'], [zlib.brotliCompressSync(text), 'br'], [zlib.deflateSync(text), 'deflate']]) assert.deepEqual(keep(body, how), { text: `${text}` });
  assert.deepEqual(keep(Buffer.alloc(0)), { text: '' });
  for (const [body, how] of [[Buffer.alloc(9000, 'a')], [zlib.gzipSync(Buffer.alloc(1e6)), 'gzip'], [Buffer.from([0xff, 0xfe, 1])], [text, 'gzip'], [text, 'zstd'], [Buffer.alloc(70_000, 'a')]]) assert.match(keep(body, how).hash, /^[0-9a-f]{64}$/);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

// Six saves; save n holds the requests up to 10n. Request 47 is the one that blame named, so save 4 is the last healthy one.
const SAVES = [1, 2, 3, 4].map((n) => ({ n }));
const ALL = Array.from({ length: 60 }, (_, i) => ({ seq: i + 1 }));
/** broken: is a machine that got just these requests, in this order? */
async function run(broken, { room = 1, trigger = 47 } = {}) {
  const { verify } = await import('../src/verify.ts');
  let copies = 0;
  const v = await verify({ saves: SAVES, trigger: ALL[trigger - 1], requestsFrom: (s) => ALL.slice(10 * s.n), room: async () => room, onStep: () => {},
    fails: async (s, requests) => { copies++; return broken([...ALL.slice(0, 10 * s.n), ...requests].map((r) => r.seq)); } });
  assert.equal(v.copies, copies);
  return { ...v, needed: v.needs.map((n) => n.request.seq) };
}
const has = (...all) => (got) => all.every((n) => got.includes(n));

test('a request that is enough by itself', async () => {
  const v = await run(has(47));
  assert.deepEqual([v.verdict, v.with, v.without, v.needed], ['reproducible', { failed: 5, of: 5 }, { failed: 0, of: 5 }, []]);
  assert.deepEqual(v.alone, { failed: 10, of: 10 });
});

test('the earlier requests that it needs, and no others, whether since the save or in it', async () => {
  for (const room of [1, 4]) {
    const near = await run(has(43, 46, 47), { room });
    assert.deepEqual([near.verdict, near.from.n, near.needed], ['reproducible', 4, [43, 46]]);
    const far = await run(has(24, 25, 38, 47), { room }); // all of them are in save 4, and 24 and 25 in save 3
    assert.deepEqual([far.verdict, far.from.n, far.needed], ['reproducible', 3, [38]]);
    assert.ok(far.needs.every((n) => n.without.failed === 0 && n.without.of === 3));
    assert.deepEqual([far.alone.failed, far.these, far.theseWithout], [0, { failed: 5, of: 5 }, { failed: 0, of: 5 }]);
  }
});

test('any ten of them will do: it finds ten', async () => {
  const v = await run((got) => got.at(-1) === 47 && got.filter((n) => n % 2 && n > 10).length > 14);
  assert.equal(v.verdict, 'reproducible');
  assert.ok(v.needs.every((n) => n.without.failed === 0));
});

test('never a cause for a failure that comes and goes, that does not come back, or that comes without the request', async () => {
  let n = 0;
  const chance = (p) => { n = (n * 1103515245 + 12345) % 2147483648; return n / 2147483648 < p; };
  let sure = 0;
  for (let i = 0; i < 300; i++) if ((await run((got) => has(47)(got) && chance(0.5))).verdict === 'reproducible') sure++;
  assert.ok(sure <= 1, `${sure} of 300 were called reproducible`); // by luck, 15 copies in a row: 1 in 32,768
  assert.equal((await run(() => false)).verdict, 'not reproduced');
  assert.equal((await run(() => true)).verdict, 'fails without it');
  assert.equal((await run((got) => has(47)(got) || chance(0.4))).verdict, 'inconclusive');
});

test('ends after a while, and says so, when there is too much to leave out', async () => {
  const { verify } = await import('../src/verify.ts');
  const many = Array.from({ length: 3000 }, (_, i) => ({ seq: i + 1 }));
  const v = await verify({ saves: [{ n: 0 }], trigger: many[2999], requestsFrom: () => many, room: async () => 4, onStep: () => {},
    fails: async (_, r) => r.at(-1)?.seq === 3000 && r.filter((x) => x.seq % 7 === 0).length === 428 });
  assert.equal(v.smallest, false);
  assert.ok(v.copies < 450, `${v.copies}`);
});

test('replays that lost a request count neither for nor against', async () => {
  // Without the trigger they look healthy, but only because a request got no answer.
  const v = await run((got) => got.includes(47) ? true : null);
  assert.equal(v.verdict, 'inconclusive');
  assert.deepEqual(v.without, { failed: 0, of: 5, unanswered: 5 });
  assert.match(v.why, /no answer/);
  assert.equal((await run(() => null)).verdict, 'inconclusive'); // and not 'not reproduced'
  // While it searches, a smaller set that does not get through is no smaller set.
  const s = await run((got) => !got.includes(44) ? null : has(43, 47)(got));
  assert.notDeepEqual(s.needed, [43]);
});

test('says whether the whole recording without the request leads to the failure as well', async () => {
  const once = await run(has(43, 47));
  assert.deepEqual([once.verdict, once.rest], ['reproducible', { failed: 0, of: 5 }]);
  const again = await run((got) => got.includes(43) && (got.includes(47) || got.includes(55))); // 55 does the same, later
  assert.deepEqual([again.verdict, again.rest], ['reproducible', { failed: 5, of: 5 }]);
  assert.equal((await run(has(60), { trigger: 60 })).rest, undefined); // nothing came after it
});

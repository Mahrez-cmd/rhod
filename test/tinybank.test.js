'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../demo/server.js');

let dir, file, server, base;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinybank-'));
  file = path.join(dir, 'ledger.json');
  server = createServer(file);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const send = async (body) => {
  const r = await fetch(base + '/transfer', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('starts with 10 accounts of 1,000 and verifies', async () => {
  assert.deepEqual((await get('/state')).body, { balances: Array(10).fill(1000), lastSeq: 0 });
  assert.deepEqual(await get('/verify'), { status: 200, body: { ok: true, total: 10000, expected: 10000 } });
});

test('a normal transfer moves money, keeps the total and is in the ledger', async () => {
  assert.equal((await send({ seq: 123, from: 3, to: 7, amount: 50 })).body.applied, true);
  const { body } = await get('/state');
  assert.equal(body.balances[3], 950);
  assert.equal(body.balances[7], 1050);
  assert.equal(body.lastSeq, 123);
  assert.equal((await get('/verify')).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { lastSeq: 123, balances: body.balances });
});

test('planted bug: 137 from account 4 creates money', async () => {
  await send({ seq: 1, from: 4, to: 2, amount: 137 });
  const v = await get('/verify');
  assert.equal(v.status, 500);
  assert.equal(v.body.total, 10137);
  const { balances } = (await get('/state')).body;
  assert.equal(balances[4], 1000);
  assert.equal(balances[2], 1137);
});

test('the bug needs both 137 and account 4', async () => {
  await send({ seq: 1, from: 5, to: 2, amount: 137 });
  await send({ seq: 2, from: 4, to: 2, amount: 136 });
  await send({ seq: 3, from: 2, to: 4, amount: 137 });
  assert.equal((await get('/verify')).status, 200);
});

test('the same seq twice applies once, and older seqs are ignored', async () => {
  const t = { seq: 5, from: 0, to: 1, amount: 10 };
  assert.equal((await send(t)).body.applied, true);
  assert.equal((await send(t)).body.applied, false);
  assert.equal((await send({ ...t, seq: 4 })).body.applied, false);
  const { body } = await get('/state');
  assert.equal(body.balances[0], 990);
  assert.equal(body.lastSeq, 5);
});

test('bad or unaffordable transfers change nothing', async () => {
  const good = { seq: 1, from: 0, to: 1, amount: 10 };
  for (const bad of ['nope', 'null', { ...good, seq: 0 }, { ...good, from: 10 }, { ...good, to: 0 }, { ...good, amount: -5 }, { ...good, amount: 1.5 }]) {
    assert.equal((await send(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await send({ ...good, amount: 1001 })).status, 409);
  assert.deepEqual((await get('/state')).body, { balances: Array(10).fill(1000), lastSeq: 0 });
});

test('if the ledger cannot be written, memory does not change', async () => {
  fs.mkdirSync(file + '.tmp');
  assert.equal((await send({ seq: 1, from: 0, to: 1, amount: 10 })).status, 500);
  assert.equal((await get('/state')).body.lastSeq, 0);
});

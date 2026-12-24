'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp, createDb } = require('../demo/split.js');

const listen = (server, t) => new Promise((ok) => { t.after(() => server.close()); server.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}`)); });

test('the two machines agree until the planted transfer, and each alone looks fine', async (t) => {
  const db = await listen(createDb(), t), app = await listen(createApp(db), t);
  const send = async (seq, from, to, amount) => (await fetch(app + '/transfer', { method: 'POST', body: JSON.stringify({ seq, from, to, amount }) })).status;
  const verify = async () => (await fetch(app + '/verify')).status;
  assert.equal(await send(1, 4, 2, 100), 200);
  assert.equal(await send(1, 4, 2, 100), 200); // seen before: ignored
  assert.equal(await send(2, 4, 4, 1), 400);
  assert.equal(await send(2, 0, 1, 5000), 409);
  assert.equal(await verify(), 200);
  assert.equal(await send(2, 4, 2, 137), 200);
  assert.equal(await verify(), 500);
  const { balances } = await (await fetch(db + '/state')).json();
  assert.equal(balances.reduce((a, b) => a + b), 10_000); // the database by itself is right
});

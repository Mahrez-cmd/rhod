'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createQueue, parse } = require('../demo/redis-queue.js');

test('reads the replies of Redis, and waits for the rest of one', () => {
  const text = '*4\r\n:3\r\n$-1\r\n$2\r\nab\r\n*1\r\n+OK\r\n';
  assert.deepEqual(parse(text), [[3, null, 'ab', ['OK']], text.length]);
  for (let i = 0; i < text.length; i++) assert.equal(parse(text.slice(0, i)), null);
  assert.equal(parse('-ERR no\r\n')[0].message, 'ERR no');
});

test('applies a command once, and compares the lag with the jobs that are left', async (t) => {
  let seq = null, lag = 1, sent = [];
  const redis = async (...words) => {
    sent.push(words.join(' '));
    switch (words[0]) {
      case 'GET': return seq;
      case 'SET': seq = String(words[2]); return 'QUEUED';
      case 'EXEC': return ['7-0', 'OK'];
      case 'XINFO': return [['name', 'workers', 'last-delivered-id', '6-0', 'lag', lag]];
      case 'XRANGE': return [['7-0', ['job', '7']]];
      default: return 'OK';
    }
  };
  const server = await createQueue(redis);
  t.after(() => server.close());
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const send = async (body) => { const r = await fetch(url + '/do', { method: 'POST', body: JSON.stringify(body) }); return [r.status, (await r.json()).applied]; };
  const verify = async () => (await fetch(url + '/verify')).status;

  const add = { seq: 7, command: ['XADD', 'jobs', '7-0', 'job', '7'] };
  assert.deepEqual(await send(add), [200, true]);
  assert.deepEqual(await send(add), [200, false]);
  assert.equal(sent.filter((s) => s.startsWith('XADD')).length, 1);
  assert.deepEqual(await send({ seq: 8, command: ['FLUSHALL'] }), [400, undefined]);
  assert.equal(await verify(), 200);
  lag = 3;
  assert.equal(await verify(), 500);
  lag = null; // Redis does not know
  assert.equal(await verify(), 200);
});

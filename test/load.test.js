'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../demo/server.js');

let dir, log, server, url;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-'));
  log = path.join(dir, 'run/requests.jsonl');
  server = createServer(path.join(dir, 'ledger.json'));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const load = (...args) => new Promise((ok) => {
  execFile(process.execPath, [path.join(__dirname, '../demo/load.ts'), '--url', url, '--log', log, ...args],
    (e, stdout, stderr) => ok({ code: e ? e.code : 0, stdout, stderr }));
});
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const verify = async () => (await fetch(url + '/verify')).status;
const bugs = () => lines().filter((l) => l.body.from === 4 && l.body.amount === 137).map((l) => l.seq);

test('200 requests with the bug at 150: log is complete and in order, verify fails', async () => {
  const before = Date.now();
  const r = await load('--count', '200', '--bug-at', '150', '--rate', '1000');
  assert.equal(r.code, 0, r.stderr);
  const l = lines();
  assert.deepEqual(l.map((x) => x.seq), Array.from({ length: 200 }, (_, i) => i + 1));
  assert.ok(l.every((x, i) => x.status === 200 && x.body.seq === x.seq && x.sentAt >= (l[i - 1]?.sentAt ?? before)));
  assert.deepEqual(bugs(), [150]);
  assert.equal(await verify(), 500);
});

test('--bug-at 0 sends no bug and verify passes', async () => {
  assert.equal((await load('--count', '200', '--bug-at', '0', '--rate', '1000')).code, 0);
  assert.deepEqual(bugs(), []);
  assert.equal(await verify(), 200);
});

test('default count: 3,000 requests all accepted, bug in the middle and printed', async () => {
  const r = await load('--rate', '1000');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(lines().length, 3000);
  const [bug] = bugs();
  assert.equal(bugs().length, 1);
  assert.ok(bug > 1000 && bug <= 2000);
  assert.match(r.stdout, new RegExp(`bug at seq ${bug}\\b`));
  assert.equal(await verify(), 500);
});

test('keeps the asked rate', async () => {
  await load('--count', '41', '--bug-at', '0', '--rate', '40');
  const l = lines();
  const took = l[40].sentAt - l[0].sentAt;
  assert.ok(took >= 950 && took < 1500, `took ${took} ms, wanted about 1000`);
});

test('refuses a used tinybank and bad options, and leaves the log alone', async () => {
  await load('--count', '5', '--bug-at', '0', '--rate', '1000');
  const r = await load('--count', '5');
  assert.equal(r.code, 2);
  assert.match(r.stderr, /reset-app/);
  assert.equal((await load('--count', '5', '--bug-at', '6')).code, 2);
  assert.equal((await load('--rate', '0')).code, 2);
  assert.equal(lines().length, 5);
});

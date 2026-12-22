'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REWIND = path.join(__dirname, '../bin/rewind.ts');
const T0 = new Date(2026, 11, 22, 14, 0, 0).getTime();
let dir, env, app, brokenFrom, silent;

const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
const copyNow = () => read('machines.json').find((m) => m.labels.rewind === 'copy');

// Stands in for the app in whichever copy is open: broken from save `brokenFrom` on.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bisect-'));
  silent = false;
  app = http.createServer((req, res) => {
    if (silent) return;
    const { args } = copyNow();
    const n = Number(args[args.indexOf('--point') + 1].slice(4));
    res.writeHead(req.url === '/verify' && n < brokenFrom ? 200 : 500).end();
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  env = { ...process.env, REWIND_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, FAKE_ADDRESS: '127.0.0.1', REWIND_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
});
afterEach(async () => { app.closeAllConnections(); await new Promise((ok) => app.close(ok)); fs.rmSync(dir, { recursive: true }); });

function saves(count, failed = []) {
  fs.writeFileSync(env.REWIND_TIMELINE, JSON.stringify(Array.from({ length: count }, (_, i) => {
    const askedAt = T0 + i * 5000, bad = failed.includes(i + 1);
    return { point: `pnt_${i + 1}`, name: `rw-bank-${askedAt}`, machine: 'mch_1', askedAt, readyAt: bad ? null : askedAt + 300, status: bad ? 'failed' : 'ready' };
  })));
}
function bisect(...args) {
  const p = spawn(REWIND, ['bisect', '--port', String(app.address().port), '--log', path.join(dir, 'requests.jsonl'), ...args], { env });
  p.text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.text += d; });
  p.done = new Promise((ok) => p.on('close', (code) => ok({ code, text: p.text })));
  return p;
}
const clean = () => { assert.equal(copyNow(), undefined); assert.deepEqual(read('disks.json'), []); };

test('finds the break wherever it is, in few checks, and leaves no copies', async () => {
  saves(16);
  for (const at of [2, 9, 16]) {
    brokenFrom = at;
    const { code, text } = await bisect().done;
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`between save ${at - 1} .* and save ${at} `));
    assert.ok((text.match(/^save /gm)).length <= 6, text);
    clean();
  }
});

test('names the requests in between, and skips failed saves', async () => {
  saves(5, [3]);
  brokenFrom = 4;
  // one request a second, seq 1 at the first save
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), Array.from({ length: 21 }, (_, i) => JSON.stringify({ seq: i + 1, sentAt: T0 + i * 1000 })).join('\n') + '\n');
  const { text } = await bisect().done;
  assert.match(text, /between save 2 .* and save 4 /);
  // save 2 at 5 s is seq 6, save 4 at 15 s is seq 16; one more before, in case it was on its way
  assert.match(text, /seq 5 to 16 \(12 of them\)/);
});

test('says so when there is nothing to find', async () => {
  saves(4);
  brokenFrom = 99;
  let r = await bisect().done;
  assert.equal(r.code, 1);
  assert.match(r.text, /newest save is healthy/);
  brokenFrom = 1;
  r = await bisect().done;
  assert.match(r.text, /oldest save is already broken/);
  clean();
  assert.match((await bisect('--from', '4').done).text, /at least two/);
  assert.match((await bisect('--to', '9').done).text, /rows of rewind list/);
});

test('no answer is not taken for broken, and Ctrl-C removes the copy', async () => {
  saves(4);
  silent = true;
  env.REWIND_ANSWER_LIMIT_MS = '500';
  const r = await bisect().done;
  assert.equal(r.code, 1);
  assert.match(r.text, /did not answer/);
  clean();

  env.REWIND_ANSWER_LIMIT_MS = '30000';
  const asked = new Promise((ok) => app.once('request', ok));
  const p = bisect();
  await asked;
  p.kill('SIGINT');
  assert.match((await p.done).text, /stopping, and removing the copy/);
  clean();
});

'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts');
const T0 = new Date(2026, 11, 22, 14, 0, 0).getTime();
const SAVES = 6; // one every 5 s; one request a second, seq 1 at the first save
let dir, env, app, bug, current, received, silentAt;

const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
const copyNow = () => read('machines.json').find((m) => m.labels.rhod === 'copy');

// Stands in for tinybank in whichever copy is open. Save n holds everything up to seq 5n - 4,
// and the bank is broken once seq `bug` has been applied.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blame-'));
  [current, received, silentAt] = [null, [], null];
  app = http.createServer(async (req, res) => {
    const m = copyNow();
    if (current?.id !== m.id) {
      const n = Number(m.args[m.args.indexOf('--point') + 1].slice(4));
      current = { id: m.id, seq: 5 * n - 4 };
    }
    let text = '';
    for await (const d of req) text += d;
    if (req.url === '/transfer') {
      const { seq } = JSON.parse(text);
      if (seq === silentAt) return;
      received.push(seq);
      current.seq = Math.max(current.seq, seq);
    }
    res.writeHead(req.url === '/verify' && bug && current.seq >= bug ? 500 : 200).end('{"total":1}');
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, FAKE_ADDRESS: '127.0.0.1', RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(Array.from({ length: SAVES }, (_, i) => {
    const askedAt = T0 + i * 5000;
    return { point: `pnt_${i + 1}`, name: `rhod-bank-${askedAt}`, machine: 'mch_1', askedAt, readyAt: askedAt + 300, status: 'ready' };
  })));
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), Array.from({ length: 30 }, (_, i) =>
    JSON.stringify({ seq: i + 1, sentAt: T0 + i * 1000, body: { seq: i + 1, from: 4, to: 2, amount: 100 + i }, status: 200 })).join('\n') + '\n');
});
afterEach(async () => { app.closeAllConnections(); await new Promise((ok) => app.close(ok)); fs.rmSync(dir, { recursive: true }); });

async function rhod(command, ...args) {
  const p = spawn(RHOD, [command, '--port', String(app.address().port), '--log', path.join(dir, 'requests.jsonl'), ...args], { env });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const code = await new Promise((ok) => p.on('close', ok));
  assert.equal(copyNow(), undefined, 'a copy was left open');
  assert.deepEqual(read('disks.json'), []);
  return { code, text };
}

test('names the request after a bisect, wherever it is between two saves', async () => {
  for (bug of [12, 14, 16]) { // just after save 3, in the middle, and the last before save 4
    const b = await rhod('bisect');
    assert.match(b.text, /between save 3 .* and save 4 /);
    received = [];
    const { code, text } = await rhod('blame');
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`Seq ${bug} broke the data, sent at 2026-12-22 14:00:${bug - 1}.000`));
    assert.match(text, new RegExp(`"seq":${bug},"from":4,"to":2,"amount":${99 + bug}}`));
    assert.match(text, new RegExp(`Suggested fix, .*\\n  rhod fix --try 'block={"amount":${99 + bug}}' --port \\d+ --log \\S+requests\\.jsonl\\n$`));
    // starts 2 s before the save (seq 9), and one more; in order; stops at the culprit
    assert.deepEqual(received, Array.from({ length: bug - 7 }, (_, i) => i + 8));
  }
});

test('runs the bisect itself when there is none, or an old one', async () => {
  bug = 14;
  fs.writeFileSync(path.join(dir, 'bisect.json'), JSON.stringify({ good: 'pnt_old', bad: 'pnt_older' }));
  const { text } = await rhod('blame');
  assert.match(text, /It broke between save 3/);
  assert.match(text, /Seq 14 broke the data/);
});

test('uses the last bisect only when it asked the same health check', async () => {
  bug = 14;
  await rhod('bisect');
  let { text } = await rhod('blame');
  assert.match(text, /^Using the last bisect: it broke between save 3 and save 4/);
  assert.match(text, /Seq 14 broke the data/);
  ({ text } = await rhod('blame', '--path', '/state')); // which never breaks
  assert.doesNotMatch(text, /Using the last bisect/);
  assert.match(text, /No request broke the data: the newest save is healthy/);
});

test('a log cut off by a crash is used as far as it goes', async () => {
  bug = 14;
  fs.appendFileSync(path.join(dir, 'requests.jsonl'), '{"seq":31,"sen');
  fs.writeFileSync(path.join(dir, 'bisect.json'), '');
  const { text } = await rhod('blame');
  assert.match(text, /skipped 1 damaged line of/);
  assert.match(text, /Seq 14 broke the data/);
});

test('reports that no request broke the data', async () => {
  bug = 0;
  let r = await rhod('blame');
  assert.equal(r.code, 0);
  assert.match(r.text, /No request broke the data: the newest save is healthy/);
  r = await rhod('blame', '--good', '1', '--bad', '6');
  assert.equal(r.code, 0);
  assert.match(r.text, /No request broke the data: the copy was healthy after every one/);
  assert.match(r.text, /Replayed 26 of 26/);
});

test('errors are not mistaken for a culprit, and still close the copy', async () => {
  bug = 14;
  env.RHOD_ANSWER_LIMIT_MS = '500';
  silentAt = 12;
  let r = await rhod('blame', '--good', '3', '--bad', '4');
  assert.equal(r.code, 1);
  assert.match(r.text, /did not answer/);
  r = await rhod('blame', '--good', '4', '--bad', '5');
  assert.match(r.text, /already broken/);
  assert.match((await rhod('blame', '--good', '4')).text, /both --good and --bad/);
  assert.match((await rhod('blame', '--good', '4', '--bad', '3')).text, /earlier save/);
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), '');
  assert.match((await rhod('blame', '--good', '3', '--bad', '4')).text, /no requests from that time/);
});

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
let dir, env, app, bug, current, received, silentAt, sees;

const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
const copyNow = () => read('machines.json').find((m) => m.labels.rhod === 'copy');

// Stands in for tinybank in whichever copy is open. Save n holds everything up to seq 5n - 4,
// and the bank is broken once seq `bug` has been applied.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blame-'));
  [current, received, silentAt, sees] = [null, [], null, (broken) => broken];
  let copy = 0;
  app = http.createServer(async (req, res) => {
    const m = copyNow();
    if (current?.id !== m.id) {
      const n = Number(m.args[m.args.indexOf('--point') + 1].slice(4));
      current = { id: m.id, seq: 5 * n - 4 };
      copy++;
    }
    let text = '';
    for await (const d of req) text += d;
    if (req.url === '/transfer') {
      const { seq } = JSON.parse(text);
      if (seq === silentAt) return;
      received.push(seq);
      current.seq = Math.max(current.seq, seq);
    }
    res.writeHead(req.url === '/verify' && sees(bug > 0 && current.seq >= bug, copy) ? 500 : 200).end('{"total":1}');
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, FAKE_ADDRESS: '127.0.0.1', FAKE_IN_USE: '7e9' /* room for one copy at a time */, RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(Array.from({ length: SAVES }, (_, i) => {
    const askedAt = T0 + i * 5000;
    return { point: `pnt_${i + 1}`, name: `rhod-bank-${askedAt}`, machine: 'mch_1', askedAt, readyAt: askedAt + 300, status: 'ready' };
  })));
  fs.writeFileSync(path.join(dir, 'requests.jsonl'), Array.from({ length: 30 }, (_, i) =>
    JSON.stringify({ seq: i + 1, sentAt: T0 + i * 1000, body: { seq: i + 1, from: 4, to: 2, amount: 100 + i % 25 }, status: 200 })).join('\n') + '\n');
});
afterEach(async () => { app.closeAllConnections(); await new Promise((ok) => app.close(ok)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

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
    assert.match(text, new RegExp(`Seq ${bug} triggers the failure, sent at 2026-12-22 14:00:${bug - 1}.000`));
    assert.match(text, new RegExp(`"seq":${bug},"from":4,"to":2,"amount":${99 + bug}}`));
    assert.match(text, new RegExp(`Suggested fix, .*\\n  rhod fix --try 'block={"amount":${99 + bug}}' --port \\d+ --log \\S+requests\\.jsonl\\n$`));
    // starts 2 s before the save (seq 9), and one more; in order; stops at the culprit
    const once = Array.from({ length: bug - 7 }, (_, i) => i + 8);
    // and then the same on six new copies, every other time without the culprit
    assert.deepEqual(received, [once, ...Array(3).fill([once, once.slice(0, -1)]).flat()].flat());
    assert.match(text, /Checked again on 6 new copies: broken 15 of 15 times with it, 0 of 15 without\./);
  }
});

test('runs the bisect itself when there is none, or an old one', async () => {
  bug = 14;
  fs.writeFileSync(path.join(dir, 'bisect.json'), JSON.stringify({ good: 'pnt_old', bad: 'pnt_older' }));
  const { text } = await rhod('blame');
  assert.match(text, /It broke between save 3/);
  assert.match(text, /Seq 14 triggers the failure/);
});

test('uses the last bisect only when it asked the same health check', async () => {
  bug = 14;
  await rhod('bisect');
  let { text } = await rhod('blame');
  assert.match(text, /^Using the last bisect: it broke between save 3 and save 4/);
  assert.match(text, /Seq 14 triggers the failure/);
  ({ text } = await rhod('blame', '--path', '/state')); // which never breaks
  assert.doesNotMatch(text, /Using the last bisect/);
  assert.match(text, /Nothing to look for: the newest save is healthy/);
});

test('a log cut off by a crash is used as far as it goes', async () => {
  bug = 14;
  fs.appendFileSync(path.join(dir, 'requests.jsonl'), '{"seq":31,"sen');
  fs.writeFileSync(path.join(dir, 'bisect.json'), '');
  const { text } = await rhod('blame');
  assert.match(text, /skipped 1 damaged line of/);
  assert.match(text, /Seq 14 triggers the failure/);
});

test('reports that no request triggers the failure', async () => {
  bug = 0;
  let r = await rhod('blame');
  assert.equal(r.code, 0);
  assert.match(r.text, /Nothing to look for: the newest save is healthy/);
  r = await rhod('blame', '--good', '1', '--bad', '6');
  assert.equal(r.code, 0);
  assert.match(r.text, /Not reproduced: the copy was healthy after every request, in 3 of 3 replays/);
  assert.match(r.text, /Replayed 26 of 26/);
});

test('names no request when new copies do not agree', async () => {
  bug = 13;
  let missed = 0;
  for (const [how, verdict, counts, ...more] of [
    [(broken) => broken && ++missed % 2 === 0, 'INCONCLUSIVE', /after seq 14, .*broken [6-9] of 15 times with it and [6-9] of 15 without/, '--verify'], // the check misses it every other time, so blame stops one too late
    [(broken, copy) => broken && copy === 1, 'NOT REPRODUCED', /broken 0 of 15 times with it and 0 of 15 without/],
    [(broken, copy) => broken || copy > 1, 'NOT THIS REQUEST', /broken 15 of 15 times with it and 15 of 15 without/],
    [(broken, copy) => broken && copy !== 4, 'INCONCLUSIVE', /broken 10 of 15 times with it and 0 of 15 without/], // the same in one copy, not in all
  ]) {
    let first = 0;
    sees = (broken, copy) => how(broken, copy - (first ||= copy) + 1);
    const { code, text } = await rhod('blame', '--good', '3', '--bad', '4', ...more);
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`^${verdict}: it failed after seq \\d+, but on 6 new copies`, 'm'));
    assert.match(text, counts);
    assert.doesNotMatch(text, /triggers the failure|^REPRODUCIBLE|rhod fix/m);
    const kept = read('blame.json');
    assert.equal(kept.request, null);
    assert.ok(text.includes(kept.unsure));
    assert.equal(kept.suspect.seq, kept.span.at + 8); // the replay begins with seq 8
    assert.equal(kept.again.copies, 6);
  }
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

/** The same requests as rhod record --proxy writes them down: without a number in them, so sending one twice would count twice. */
function recorded() {
  const saves = read('timeline.json').map((s, i) => ({ ...s, holds: 5 * i + 101 }));
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(saves));
  const lines = Array.from({ length: 30 }, (_, i) => ({ seq: 101 + i, sentAt: T0 + i * 1000, method: 'PUT', url: `/plain?n=${i}`,
    headers: { 'content-type': 'text/plain', 'x-who': 'me', host: 'bank' }, raw: Buffer.from(`pay ${i}`).toString('base64') }));
  [lines[12], lines[13]] = [lines[13], lines[12]]; // written when each has ended, which can be in another order
  fs.writeFileSync(path.join(dir, 'recorded.jsonl'), lines.map((r) => JSON.stringify(r) + '\n').join(''));
  const got = [];
  app.removeAllListeners('request');
  app.on('request', async (req, res) => {
    const m = copyNow();
    if (current?.id !== m.id) current = { id: m.id, count: 5 * (Number(m.args[m.args.indexOf('--point') + 1].slice(4)) - 1) + 1 };
    let text = '';
    for await (const d of req) text += d;
    if (req.url.startsWith('/plain')) { current.count++; got.push([req.method, req.url, req.headers['x-who'], text]); }
    res.writeHead(req.url === '/verify' && current.count >= 14 ? 500 : 200).end(`${current.count}`);
  });
  return got;
}
async function plain(command, ...args) {
  const p = spawn(RHOD, [command, '--port', String(app.address().port), ...args], { env });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const code = await new Promise((ok) => p.on('close', ok));
  return { code, text };
}

test('replays recorded requests as they were, each once, and only those that the save does not hold', async () => {
  const got = recorded();
  const { code, text } = await plain('blame');
  assert.equal(code, 0, text);
  assert.match(text, /Replaying request 112 to 116 on a copy of save 3/);
  assert.match(text, /Request 114 triggers the failure, .*\n  \{"request":"PUT \/plain\?n=13","body":"pay 13"\}/);
  assert.deepEqual(got.slice(0, 3), [11, 12, 13].map((i) => ['PUT', `/plain?n=${i}`, 'me', `pay ${i}`]));
  assert.equal(got.length, 3 + 3 * (3 + 2));
});

test('--check: a command judges the copies, and one that cannot tell is no verdict', async () => {
  recorded();
  const { code, text } = await plain('blame', '--check', 'c=$(curl -s $RHOD_URL/count); echo "count $c"; [ $c -lt 14 ]');
  assert.equal(code, 0, text);
  assert.match(text, /Request 114 triggers the failure/);
  assert.match(text, /After it, the check said: count 14/);
  env.RHOD_ANSWER_LIMIT_MS = '600';
  const unsure = await plain('blame', '--good', '1', '--bad', '2', '--check', 'echo no idea; exit 7');
  assert.equal(unsure.code, 1);
  assert.match(unsure.text, /could not tell whether the copy is healthy.*no idea/);
});

test('says so when requests may be missing, or one was too big to keep', async () => {
  recorded();
  const log = path.join(dir, 'recorded.jsonl');
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  Object.assign(lines[11], { method: 'not recorded', url: '', raw: '' });
  fs.writeFileSync(log, lines.map((r) => JSON.stringify(r) + '\n').join(''));
  assert.match((await plain('blame')).text, /requests may be missing/);
  Object.assign(lines[11], { method: 'PUT', raw: null });
  fs.writeFileSync(log, lines.map((r) => JSON.stringify(r) + '\n').join(''));
  const big = await plain('blame');
  assert.equal(big.code, 1);
  assert.match(big.text, /request 112, PUT .* was too big to be recorded/);
});

test('says what is not certain about a replay: requests half in the save, never answered, or answered otherwise', async () => {
  recorded();
  const log = path.join(dir, 'recorded.jsonl');
  const answers = [...Array(30).keys()].filter((i) => i !== 11).map((i) => ({ seq: 101 + i, status: i === 12 ? 409 : 200 }));
  fs.appendFileSync(log, answers.map((r) => JSON.stringify(r) + '\n').join(''));
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(read('timeline.json').map((s) => ({ ...s, open: [103] }))));
  const { text } = await plain('blame', '--good', '3', '--bad', '4');
  assert.match(text, /still being answered when this save was made.*: 103 \(PUT \/plain\?n=2\)/);
  assert.match(text, /never answered in the recording.*: 112 \(PUT/);
  assert.match(text, /answered 1 of them with another status.*: 113\n/);
  assert.match(text, /Request 114 triggers the failure/);
});

test('tries its answer again on four copies at once when there is room, and one at a time with --ways 1', async () => {
  const seqs = new Map(); // of every copy, by its address
  let most = 0;
  const server = http.createServer(async (req, res) => {
    const open = read('machines.json').filter((m) => m.labels.rhod === 'copy'), m = open.find((x) => x.address === req.socket.localAddress);
    if (!m) return req.socket.destroy(); // not listed yet, so rhod asks again
    most = Math.max(most, open.length);
    let text = '';
    for await (const d of req) text += d;
    if (req.url === '/transfer') seqs.set(m.id, Math.max(seqs.get(m.id) ?? 0, JSON.parse(text).seq));
    res.writeHead(req.url === '/verify' && seqs.get(m.id) >= 14 ? 500 : 200).end('{}');
  });
  await new Promise((ok) => server.listen(0, '0.0.0.0', ok));
  Object.assign(env, { FAKE_ADDRESS: 'each', FAKE_IN_USE: '1e9' });
  try {
    for (const [ways, wanted] of [[[], 4], [['--ways', '1'], 1]]) {
      most = 0;
      const p = spawn(RHOD, ['blame', '--good', '3', '--bad', '4', '--port', String(server.address().port), '--log', path.join(dir, 'requests.jsonl'), ...ways], { env });
      let text = '';
      for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
      assert.equal(await new Promise((ok) => p.on('close', ok)), 0, text);
      assert.match(text, /Seq 14 triggers the failure[^]*Checked again on 6 new copies: broken 15 of 15 times with it, 0 of 15 without/);
      assert.equal(most, wanted);
      assert.deepEqual(copyNow(), undefined);
    }
  } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
});

test('names no request when one that the app had answered gets no answer from the copies', async () => {
  recorded();
  const log = path.join(dir, 'recorded.jsonl');
  fs.appendFileSync(log, Array.from({ length: 30 }, (_, i) => JSON.stringify({ seq: 101 + i, status: 200 }) + '\n').join(''));
  let dropped = false, copy = 0;
  app.removeAllListeners('request');
  app.on('request', async (req, res) => {
    const m = copyNow();
    if (current?.id !== m.id) { current = { id: m.id, bad: false }; copy++; }
    for await (const _ of req);
    if (req.url === '/plain?n=12' && copy > 1) { dropped = true; return req.socket.destroy(); } // it answered in the recording, and on the first copy
    if (req.url === '/plain?n=13') current.bad = true;
    res.writeHead(req.url === '/verify' && current.bad ? 500 : 200).end();
  });
  const { text } = await plain('blame', '--good', '3', '--bad', '4');
  assert.ok(dropped);
  assert.doesNotMatch(text, /triggers the failure/);
  assert.match(text, /INCONCLUSIVE: .*request 114.* no request is named/);
  assert.match(text, /On 6 of 6 copies a request got no answer, though the real app had answered it/);
  assert.equal(read('blame.json').request, null);
  // One that never had an answer, in the recording neither, is no reason.
  fs.writeFileSync(log, fs.readFileSync(log, 'utf8').replace('{"seq":113,"status":200}', '{"seq":113,"status":null}'));
  copy = 0;
  assert.match((await plain('blame', '--good', '3', '--bad', '4')).text, /Request 114 triggers the failure/);
});

test('an answer that begins and does not end is an answer', async () => {
  recorded();
  fs.appendFileSync(path.join(dir, 'recorded.jsonl'), Array.from({ length: 30 }, (_, i) => JSON.stringify({ seq: 101 + i, status: 200 }) + '\n').join(''));
  app.removeAllListeners('request');
  app.on('request', async (req, res) => {
    const m = copyNow();
    if (current?.id !== m.id) current = { id: m.id, bad: false };
    for await (const _ of req);
    if (req.url === '/plain?n=12') { res.writeHead(200).write('first'); return setTimeout(() => res.destroy(), 50); }
    if (req.url === '/plain?n=13') current.bad = true;
    res.writeHead(req.url === '/verify' && current.bad ? 500 : 200).end();
  });
  assert.match((await plain('blame', '--good', '3', '--bad', '4')).text, /Request 114 triggers the failure/);
});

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
let dir, env, app, brokenFrom, broken, silent, most;

const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
const copies = () => read('machines.json').filter((m) => m.labels.rhod === 'copy');

// Stands in for the app in whichever copy is open: broken from save `brokenFrom` on.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bisect-'));
  [silent, most, broken] = [false, 0, null];
  app = http.createServer((req, res) => {
    const open = copies();
    most = Math.max(most, open.length);
    const copy = open.find((m) => m.address === req.socket.localAddress);
    if (!copy) return req.socket.destroy(); // not listed yet: no answer, so rhod asks again
    const { args } = copy;
    const n = Number(args[args.indexOf('--point') + 1].slice(4));
    if (silent === true || silent === n) return;
    res.writeHead(req.url === '/verify' && (broken ? broken[n - 1] !== 'B' : n < brokenFrom) ? 200 : 500).end();
  });
  await new Promise((ok) => app.listen(0, '0.0.0.0', ok));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, FAKE_ADDRESS: 'each', RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
});
afterEach(async () => { app.closeAllConnections(); await new Promise((ok) => app.close(ok)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

function saves(count, failed = []) {
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(Array.from({ length: count }, (_, i) => {
    const askedAt = T0 + i * 5000, bad = failed.includes(i + 1);
    return { point: `pnt_${i + 1}`, name: `rhod-bank-${askedAt}`, machine: 'mch_1', askedAt, readyAt: bad ? null : askedAt + 300, status: bad ? 'failed' : 'ready' };
  })));
}
function bisect(...args) {
  const p = spawn(RHOD, ['bisect', '--port', String(app.address().port), '--log', path.join(dir, 'requests.jsonl'), ...args], { env });
  p.text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.text += d; });
  p.done = new Promise((ok) => p.on('close', (code) => ok({ code, text: p.text })));
  return p;
}
const clean = () => { assert.deepEqual(copies(), []); assert.deepEqual(read('disks.json'), []); };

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
  assert.match(r.text, /newest save is healthy, so there is no failure that lasted until then\. Healthy means that \/verify answered 200; what else it said was not looked at\. Checked 1 of 4 saves; rhod bisect --all/);
  r = await bisect('--all').done;
  assert.equal(r.code, 1);
  assert.match(r.text, /all 4 saves are healthy, so there is nothing to find/);
  brokenFrom = 1;
  r = await bisect().done;
  assert.match(r.text, /oldest save is already broken/);
  clean();
  assert.match((await bisect('--from', '4').done).text, /at least two/);
  assert.match((await bisect('--to', '9').done).text, /rows of rhod list/);
});

test('no answer is not taken for broken, and Ctrl-C removes the copy', async () => {
  saves(4);
  silent = true;
  env.RHOD_ANSWER_LIMIT_MS = '500';
  const r = await bisect().done;
  assert.equal(r.code, 1);
  assert.match(r.text, /did not answer/);
  clean();

  env.RHOD_ANSWER_LIMIT_MS = '30000';
  const asked = new Promise((ok) => app.once('request', ok));
  const p = bisect();
  await asked;
  p.kill('SIGINT');
  assert.match((await p.done).text, /stopping, and removing what is open/);
  clean();
});

test('--ways 4 finds the same break in fewer rounds, four copies at a time', async () => {
  saves(60);
  for (const at of [2, 31, 60]) {
    brokenFrom = at;
    most = 0;
    const { code, text } = await bisect('--ways', '4').done;
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`between save ${at - 1} .* and save ${at} `));
    assert.ok((text.match(/^round /gm)).length <= 4, text);
    assert.ok(most > 1 && most <= 4, `${most} at once`);
    clean();
  }
});

test('--ways 4 on a short list, and with room for fewer copies', async () => {
  for (const count of [2, 3, 5]) {
    saves(count);
    brokenFrom = count;
    assert.match((await bisect('--ways', '4').done).text, new RegExp(`between save ${count - 1} .* and save ${count} `));
  }
  saves(16);
  brokenFrom = 9;
  env.FAKE_IN_USE = '6e9'; // 3 GB free: two copies of 1 GB and some to spare
  most = 0;
  const { text } = await bisect('--ways', '4').done;
  assert.match(text, /between save 8 .* and save 9 /);
  assert.match(text, /2 copies at once/);
  assert.ok(most <= 2, `${most} at once`);
  clean();
  assert.match((await bisect('--ways', '0').done).text, /--ways must be/);
});

test('--ways 4: one copy that does not answer ends the search and every copy is removed', async () => {
  saves(16);
  brokenFrom = 9;
  silent = 16;
  env.RHOD_ANSWER_LIMIT_MS = '1500';
  const r = await bisect('--ways', '4').done;
  assert.equal(r.code, 1);
  assert.match(r.text, /did not answer/);
  clean();
});

test('--all finds a failure that went away again, and every break when there are several', async () => {
  for (const [pattern, breaks, pair] of [
    ['HHHBBBHH', [/^  healthy at save 3, broken at save 4, healthy again at save 7$/m], [3, 4]],
    ['HBBHHHBB', [/^  healthy at save 1, broken at save 2, healthy again at save 4: rhod blame --good 1 --bad 2$/m, /^  healthy at save 6, broken at save 7, and from then on$/m], [6, 7]],
    ['HHBHHHHB', [/save 3, healthy again at save 4: rhod blame --good 2 --bad 3$/m, /^  healthy at save 7, broken at save 8, and from then on$/m], [7, 8]],
    ['BBHHB', [/^  broken at save 1, healthy again at save 3$/m, /^  healthy at save 4, broken at save 5/m], [4, 5]],
    ['HHHB', [], [3, 4]],
  ]) {
    saves(pattern.length);
    broken = pattern;
    for (const ways of pattern === 'HHHB' ? ['1', '4'] : ['4']) {
      const { code, text } = await bisect('--all', '--ways', ways).done;
      assert.equal(code, 0, text);
      assert.match(text, new RegExp(`^It broke between save ${pair[0]} .* and save ${pair[1]} `, 'm'));
      assert.match(text, new RegExp(`Checked ${pattern.length} of ${pattern.length} saves`));
      for (const b of breaks) assert.match(text, b);
      assert.equal((text.match(/^  .*broken at save/gm) ?? []).length, breaks.length, text);
      assert.deepEqual([read('bisect.json').good, read('bisect.json').bad], pair.map((n) => `pnt_${n}`));
      clean();
    }
  }
  saves(3);
  broken = 'BBH';
  assert.match((await bisect('--all').done).text, /oldest save is already broken/);
});

test('without --all, says so when the saves that it checked were broken more than once', async () => {
  saves(8);
  broken = 'HBBHHHBB';
  const { code, text } = await bisect('--ways', '4').done;
  assert.equal(code, 0, text);
  assert.match(text, /^It was broken 2 times, as far as these saves show; --all checks every one:/m);
  clean();
});

test('a page that sends the asker elsewhere is not healthy because that other page is', async () => {
  saves(6);
  brokenFrom = 4;
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    const copy = copies().find((m) => m.address === req.socket.localAddress);
    if (!copy) return req.socket.destroy();
    const n = Number(copy.args[copy.args.indexOf('--point') + 1].slice(4));
    if (req.url === '/verify' && n >= brokenFrom) return res.writeHead(302, { location: '/login' }).end();
    res.writeHead(200).end('please log in');
  });
  const { code, text } = await bisect().done;
  assert.equal(code, 0, text);
  assert.match(text, /It broke between save 3 .* and save 4/);
  assert.match(text, /broken +\(302\)/);
  clean();
});

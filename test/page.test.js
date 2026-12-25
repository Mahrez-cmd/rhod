'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts');
const T0 = new Date(2026, 11, 22, 14, 0, 0).getTime();
let dir, env, page;
const put = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-'));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  put('points.json', []);
  put('timeline.json', [1, 2, 3, 4].map((n) => ({ point: n === 3 ? null : `pnt_${n}`, name: `rhod-my-bank-${T0 + n}`, machine: 'mch_1', askedAt: T0 + n, readyAt: T0, status: n === 3 ? 'failed' : 'ready', ...(n === 4 ? { error: '500 on GET /<b>' } : {}) })));
  put('bisect.json', { good: 'pnt_2', bad: 'pnt_4', checks: [{ point: 'pnt_4', healthy: false }, { point: 'pnt_1', healthy: true }, { point: 'pnt_2', healthy: true }] });
  put('blame.json', { good: 'pnt_2', bad: 'pnt_4', request: { seq: 9, sentAt: T0 + 3, body: { text: '</script>' } } });
});
afterEach(() => { page?.kill('SIGKILL'); page = undefined; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

async function serve() {
  const spare = http.createServer().listen(0, '127.0.0.1');
  await new Promise((ok) => spare.on('listening', ok));
  const { port } = spare.address();
  await new Promise((ok) => spare.close(ok));
  page = spawn(RHOD, ['page', '--port', String(port)], { env });
  await new Promise((ok, no) => { page.stdout.on('data', ok); page.on('exit', no); });
  return `http://127.0.0.1:${port}`;
}

test('shows the search and its result, and only when they are of this recording', async () => {
  const { pageData } = await import('../src/page.ts');
  let d = pageData(env.RHOD_TIMELINE);
  assert.equal(d.machine, 'my-bank');
  assert.deepEqual(d.saves.map((s) => s.ready), [true, true, false, true]);
  assert.deepEqual(d.steps, [{ save: 4, healthy: false }, { save: 1, healthy: true }, { save: 2, healthy: true }]);
  assert.deepEqual([d.good, d.bad, d.blame.request.seq], [2, 4, 9]);
  assert.equal(d.blame.from, 2);
  put('blame.json', { good: 'pnt_2', bad: 'pnt_4', request: { seq: 9 }, verified: { from: 'pnt_1', needs: [] } });
  assert.equal(pageData(env.RHOD_TIMELINE).blame.from, 1); // --verify went further back
  put('blame.json', { good: 'pnt_1', bad: 'pnt_4', request: { seq: 9 } }); // of an earlier search
  assert.equal(pageData(env.RHOD_TIMELINE).blame, null);
  put('bisect.json', { checks: [{ point: 'pnt_4', healthy: false }] }); // still searching
  d = pageData(env.RHOD_TIMELINE);
  assert.deepEqual([d.steps.length, d.good, d.bad], [1, 0, 0]);
  put('bisect.json', { good: 'pnt_2', bad: 'pnt_x', checks: [{ point: 'pnt_x', healthy: false }] });
  assert.deepEqual(pageData(env.RHOD_TIMELINE).steps, []);
  fs.rmSync(env.RHOD_TIMELINE);
  assert.deepEqual(pageData(env.RHOD_TIMELINE).saves, []);
});

test('--save writes one file that stands alone', () => {
  const file = path.join(dir, 'page.html');
  const r = spawnSync(RHOD, ['page', '--save', file], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /const live = false;/);
  assert.equal(text.split('</script>').length, 3); // the one in the data is escaped
  assert.equal(JSON.parse(/id="data">(.*)<\/script>/.exec(text)[1]).blame.request.body.text, '</script>');
});

test('the page opens and closes copies, and nothing else can', async () => {
  const url = await serve();
  assert.match(await (await fetch(url)).text(), /const live = true;/);
  assert.equal((await (await fetch(url + '/data')).json()).saves.length, 4);
  const post = async (p, body, headers = { 'x-rhod': 'page' }) => { const r = await fetch(url + p, { method: 'POST', headers, body: JSON.stringify(body) }); return [r.status, await r.json()]; };

  assert.equal((await post('/open', { point: 'pnt_1' }, {}))[0], 403);
  const otherName = await new Promise((ok) => http.get(url, { headers: { host: 'evil.example' } }, (r) => { r.resume(); ok(r.statusCode); }));
  assert.equal(otherName, 403);
  assert.deepEqual(await post('/open', { point: 'pnt_9' }), [404, { error: 'this save is gone' }]);
  assert.equal(read('disks.json').length, 0);

  const [status, copy] = await post('/open', { point: 'pnt_1' });
  assert.deepEqual([status, copy.name, copy.address], [200, 'rhod-copy-1', '10.0.0.9']);
  assert.match((await post('/close', { name: 'web-1' }))[1].error, /no copy called web-1/);
  assert.equal((await post('/close', { name: copy.name }))[0], 200);
  assert.deepEqual(read('disks.json'), []);
  const end = new Promise((ok) => page.on('exit', ok));
  page.kill('SIGINT');
  assert.equal(await end, 0);
});

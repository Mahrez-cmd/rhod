'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const RHOD = path.join(__dirname, '../bin/rhod.ts');
let dir, env, running;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, RHOD_TIMELINE: path.join(dir, 'run/timeline.json'), RHOD_READY_LIMIT_MS: '1000' };
  put('points.json', []);
});
afterEach(() => { running?.kill('SIGKILL'); running = undefined; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }); // the guard may still be at work in it

const put = (f, v) => fs.writeFileSync(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
const points = () => JSON.parse(fs.readFileSync(path.join(dir, 'points.json'), 'utf8'));
const timeline = () => { try { return JSON.parse(fs.readFileSync(env.RHOD_TIMELINE, 'utf8')); } catch { return []; } };
function start(...args) {
  running = spawn(RHOD, ['record', '--machine', 'bank', '--every', '200ms', ...args], { env });
  running.text = '';
  for (const s of [running.stdout, running.stderr]) s.on('data', (d) => { running.text += d; });
  return running;
}
async function until(what) { for (let i = 0; i < 300; i++) { if (what()) return; await sleep(50); } assert.fail('waited too long: ' + running?.text); }
async function ctrlC(p) { const end = new Promise((ok) => p.on('exit', ok)); p.kill('SIGINT'); assert.equal(await end, 0, p.text); }
const saved = (p) => (p.text.match(/ saved rhod-/g) ?? []).length;

test('keeps the newest saves only, and Ctrl-C leaves a correct timeline', async () => {
  put('points.json', [{ id: 'pnt_other', name: 'rhod-bank-5', of: 'mch_1', labels: {}, ready: true }]);
  const p = start('--keep', '3');
  await until(() => saved(p) >= 6);
  await ctrlC(p);
  const t = timeline();
  assert.equal(t.length, 3);
  assert.deepEqual(t.map((s) => s.askedAt), t.map((s) => s.askedAt).sort());
  for (const s of t) {
    assert.equal(s.status, 'ready');
    assert.equal(s.name, `rhod-bank-${s.askedAt}`);
    assert.ok(s.readyAt >= s.askedAt);
  }
  // a point that rhod did not make is untouched, whatever its name
  assert.deepEqual(points().map((x) => x.id), ['pnt_other', ...t.map((s) => s.point)]);
  assert.ok(!fs.existsSync(path.join(dir, 'run/recorder.pid')));
  const { stdout } = spawnSync(RHOD, ['list'], { env, encoding: 'utf8' });
  assert.match(stdout, /#\s+TIME\s+STATUS\n\s+1  [\d-]+ [\d:.]+  ready\n\s+2 .*\n\s+3 .*ready\n$/);
});

test('"not possible right now" is tried once more after a second', async () => {
  put('plan', 'not-now\nok\nnot-now\nnot-now\nok');
  const p = start('--keep', '5');
  await until(() => saved(p) >= 2);
  await ctrlC(p);
  const t = timeline();
  assert.deepEqual(t.slice(0, 3).map((s) => s.status), ['ready', 'failed', 'ready']);
  assert.equal(t[1].point, null);
});

test('a save that never becomes ready is marked failed and removed', async () => {
  put('plan', 'ok\nnever-ready\nok');
  const p = start('--keep', '5');
  await until(() => saved(p) >= 2);
  await ctrlC(p);
  const t = timeline();
  assert.deepEqual(t.slice(0, 3).map((s) => s.status), ['ready', 'failed', 'ready']);
  assert.ok(t[1].point);
  assert.ok(!points().some((x) => x.id === t[1].point));
});

test('after a crash it takes in its lost saves and drops those that are gone', async () => {
  const lab = { rhod: 'record' };
  put('points.json', [{ id: 'pnt_b', name: 'rhod-bank-2000', of: 'mch_1', labels: lab, ready: true }, { id: 'pnt_x', name: 'rhod-other-1', of: 'mch_9', labels: lab, ready: true }]);
  fs.mkdirSync(path.join(dir, 'run'));
  put('run/timeline.json', [{ point: 'pnt_a', name: 'rhod-bank-1000', machine: 'mch_1', askedAt: 1000, readyAt: 1001, status: 'ready' },
    { point: 'pnt_x', name: 'rhod-other-1', machine: 'mch_9', askedAt: 1, readyAt: 2, status: 'ready' }]);
  put('run/recorder.pid', '999999999');
  const p = start('--keep', '10');
  await until(() => saved(p) >= 1);
  await ctrlC(p);
  assert.equal(timeline()[0].point, 'pnt_b');
  assert.match(p.text, /saves of other machines left alone: 1;/);
  assert.ok(points().some((x) => x.id === 'pnt_x'));
});

test('a pid file left by a crash does not block, even when something else of rhod has that pid', async (t) => {
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'rhod.ts', 'page']);
  t.after(() => other.kill());
  fs.mkdirSync(path.join(dir, 'run'));
  put('run/recorder.pid', String(other.pid));
  const p = start('--keep', '5');
  await until(() => saved(p) >= 1);
  await ctrlC(p);
});

test('of several recorders started at once, one runs, also when a crash left a pid file', async (t) => {
  fs.mkdirSync(path.join(dir, 'run'));
  put('run/recorder.pid', '999999999');
  const all = Array.from({ length: 6 }, () => {
    const p = spawn(RHOD, ['record', '--machine', 'bank', '--every', '200ms', '--keep', '5'], { env });
    p.text = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.text += d; });
    p.on('exit', () => { p.over = true; });
    return p;
  });
  t.after(() => { for (const p of all) p.kill('SIGKILL'); });
  await until(() => all.filter((p) => p.over).length === 5 && all.some((p) => !p.over && saved(p) >= 2));
  for (const p of all.filter((x) => x.over)) assert.match(p.text, /already running/);
  await ctrlC(all.find((p) => !p.over));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'run')), ['timeline.json']);
});

test('one recorder at a time, clear errors, and a storage warning', async () => {
  const p = start('--keep', '60');
  await until(() => saved(p) >= 1);
  assert.match(p.text, /warning: 60 saves can need up to 61 GB/);
  const run = (...a) => spawnSync(RHOD, a, { env, encoding: 'utf8' });
  assert.match(run('record', '--machine', 'bank').stderr, /already running/);
  assert.match(run('record', '--machine', 'nope').stderr, /no machine is called nope/);
  assert.match(run('record', '--machine', 'bank', '--every', 'soon').stderr, /--every/);
  assert.match(run('record', '--machine', 'bank', '--keep', '0').stderr, /--keep/);
  await ctrlC(p);
});

test('it stops by itself before the storage is full, counting what virtax keeps back', () => {
  // 20 GB is free and the machine has 1 GB.
  const r = spawnSync(RHOD, ['record', '--machine', 'bank', '--every', '200ms', '--keep', '5'], { env: { ...env, FAKE_RESERVE: '18.5e9' }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warning: 5 saves can need up to 6 GB of storage and 2 GB is left/);
  assert.equal(r.stdout.split(' saved rhod-').length - 1, 1);
  assert.match(r.stdout, /stopping: the storage is almost full \(1\.5 GB left\).*\n.*stopped; 1 saves/);
});

test('before virtax takes no more saves it removes all and starts over, but not when one is of an error', async (t) => {
  env.RHOD_MOST_SAVES = '4';
  const p = start('--keep', '3');
  await until(() => /starting over/.test(p.text) && saved(p) >= 6);
  await ctrlC(p);
  assert.ok(timeline().every((s) => s.layers <= 4));
  assert.equal((p.text.split('starting over')[0].match(/ saved rhod-/g)).length, 4);
  assert.deepEqual(points().map((x) => x.id), timeline().map((s) => s.point));

  const { broken, args, get } = await appBehindProxy(t);
  broken.add('/verify');
  const q = start('--keep', '3', ...args);
  await until(() => saved(q) >= 1);
  await get('/verify');
  await until(() => /stopping: .*virtax takes no more[^]*still passed on/.test(q.text));
  const had = saved(q);
  broken.add('/other');
  assert.equal((await get('/other')).status, 500);
  broken.clear();
  assert.equal((await get('/after')).status, 200, 'its clients are cut off');
  await sleep(500);
  assert.equal(saved(q), had, 'a save, though it said no more');
  assert.ok(!fs.readFileSync(path.join(dir, 'run/recorded.jsonl'), 'utf8').includes('/after'));
  await ctrlC(q);
  assert.ok(timeline().some((s) => s.error));
});

for (const [version, node, on] of [
  ['0.1.19', { build: 'f4b34be023851dd2', applies: { from: 5, to: 9 } }, false],
  ['0.1.20', { build: 'd9ad17fef3331ffd', applies: { from: 5, to: 9 } }, true],
  ['0.1.21', { build: '8c7846ee18fee6db', applies: { from: 5, to: 10 } }, true],
  ['a later one', { build: 'ffff', applies: { from: 7, to: 12 } }, true],
  ['one that cannot be read', { build: 'ffff' }, false],
]) test(`virtax ${version}: ${on ? 'goes on past' : 'stops at'} the limit of 0.1.19 when one of the saves is of an error`, async (t) => {
  Object.assign(env, { RHOD_MOST_SAVES: '4', FAKE_NODE: JSON.stringify(node) });
  const { broken, args, get } = await appBehindProxy(t);
  const p = start('--keep', '3', ...args);
  await until(() => saved(p) >= 1);
  broken.add('/verify');
  await get('/verify');
  await until(() => on ? saved(p) >= 9 : /stopping: .*virtax takes no more/.test(p.text));
  await ctrlC(p);
  assert.doesNotMatch(p.text, on ? /stopping: |starting over/ : /starting over/);
  assert.equal(errors().length, 1);
  assert.ok(on ? timeline().at(-1).layers >= 9 : saved(p) <= 5, p.text);
  assert.deepEqual(points().map((x) => x.id), timeline().map((s) => s.point));
});

test('several machines: all stand still while each is captured, and their points stay and go together', async () => {
  put('plan', 'ok\nok\nok\nnot-now\nok\nok'); // the second save: one machine cannot, so both are asked again
  const p = start('--machine', 'web-1', '--keep', '2');
  await until(() => saved(p) >= 4);
  await ctrlC(p);
  const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').match(/^machine (pause|capture|resume)/gm).map((c) => c[8]).join('');
  assert.match(calls, /^(ppccrr)+$/);
  // Not before both points are ready: virtax may otherwise let one run before it takes its point.
  const order = fs.readFileSync(path.join(dir, 'calls'), 'utf8').match(/^(machine (capture|resume)|point wait)/gm).map((c) => c.split(' ')[1][0]).join('');
  assert.match(order, /^ccwwrr/);
  const t = timeline();
  assert.equal(t.length, 2);
  for (const s of t) {
    assert.equal(s.machine, 'mch_1');
    assert.deepEqual(s.others.map((o) => o.machine), ['mch_2']);
    assert.ok(s.spreadMs >= 0 && s.heldMs >= s.spreadMs);
  }
  assert.deepEqual(points().map((x) => x.id).sort(), t.flatMap((s) => [s.point, s.others[0].point]).sort());
  assert.match(p.text, /2 machines captured within \d+ ms, held for \d+ ms/);

  // A crash before the last one was written down: it is taken in whole. Recording one of them alone leaves all of these be.
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(t.slice(0, 1)));
  const again = start('--machine', 'web-1', '--keep', '9');
  await until(() => saved(again) >= 1);
  await ctrlC(again);
  assert.deepEqual(timeline()[1].others, t[1].others);
  const n = points().length, alone = start('--keep', '9');
  await until(() => saved(alone) >= 1);
  await ctrlC(alone);
  assert.match(alone.text, new RegExp(`saves of other machines left alone: ${n};`));
  assert.ok(points().length > n);
});

/** An app on this computer, and a free port for the proxy. `broken` holds the paths that answer 500. */
async function appBehindProxy(t) {
  const broken = new Set();
  const app = http.createServer(async (req, res) => {
    let text = '';
    for await (const d of req) text += d;
    if (req.url === '/hang') return;
    if (req.url === '/cut') { res.writeHead(200, { 'content-length': '10' }).write('half'); return setTimeout(() => res.destroy(), 50); }
    res.writeHead(broken.has(req.url.split('?')[0]) ? 500 : 200, { 'x-app': 'yes' }).end(`${req.method} ${req.url} ${text}`);
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const spare = http.createServer().listen(0, '127.0.0.1');
  await new Promise((ok) => spare.on('listening', ok));
  const listen = spare.address().port;
  await new Promise((ok) => spare.close(ok));
  env.FAKE_ADDRESS = '127.0.0.1';
  const url = `http://127.0.0.1:${listen}`;
  return { app, broken, listen, url, args: ['--proxy', String(listen), '--port', String(app.address().port)],
    get: async (p, init) => { const r = await fetch(url + p, init); return { status: r.status, app: r.headers.get('x-app'), text: await r.text() }; } };
}
const errors = () => timeline().filter((s) => s.error);

test('--proxy passes requests on and saves once when a request begins to fail', async (t) => {
  const { broken, args, get } = await appBehindProxy(t);
  const p = start('--every', '1m', '--keep', '5', ...args); // the last --every counts
  await until(() => saved(p) >= 1);
  assert.deepEqual(await get('/transfer?a=1', { method: 'POST', body: 'hello' }), { status: 200, app: 'yes', text: 'POST /transfer?a=1 hello' });
  await assert.rejects(get('/cut'));
  assert.equal(errors().length, 0);

  broken.add('/verify');
  assert.deepEqual(await get('/verify?x=1'), { status: 500, app: 'yes', text: 'GET /verify?x=1 ' });
  await until(() => saved(p) >= 2);
  for (let i = 0; i < 5; i++) await get('/verify');
  await ctrlC(p);
  assert.deepEqual(timeline().map((s) => [s.status, s.error]), [['ready', undefined], ['ready', '500 on GET /verify']]);
  assert.match(p.text, /because of 500 on GET \/verify/);
  const { stdout } = spawnSync(RHOD, ['list'], { env, encoding: 'utf8' });
  assert.match(stdout, /2  [\d-]+ [\d:.]+  ready  500 on GET \/verify\n$/);
});

test('an error save and the one before it outlive --keep, and a repaired request is saved when it fails again', async (t) => {
  const { broken, args, get } = await appBehindProxy(t);
  const p = start('--keep', '2', ...args);
  await until(() => saved(p) >= 2);
  broken.add('/verify');
  await get('/verify');
  await until(() => errors().length === 1);
  const [before, error] = timeline().slice(timeline().findIndex((s) => s.error) - 1);
  const n = saved(p);
  await until(() => saved(p) >= n + 4);
  await get('/verify'); // still broken: no second save
  assert.equal(errors().length, 1);
  assert.deepEqual(timeline().slice(0, 2).map((s) => s.point), [before.point, error.point]);

  broken.clear();
  await get('/verify');
  broken.add('/verify');
  await get('/verify');
  await until(() => errors().length === 2);
  await ctrlC(p);
  const t2 = timeline();
  assert.deepEqual(t2.map((s) => s.askedAt), t2.map((s) => s.askedAt).sort());
  assert.deepEqual(points().map((x) => x.id), t2.map((s) => s.point));

  const next = start('--keep', '2'); // the next recording lets them go
  await until(() => saved(next) >= 3);
  await ctrlC(next);
  assert.equal(timeline().length, 2);
  assert.equal(errors().length, 0);
});

test('an error whose save fails is tried again at the next error', async (t) => {
  const { broken, args, get } = await appBehindProxy(t);
  put('plan', 'ok\nnever-ready\nok');
  const p = start('--every', '3s', '--keep', '5', ...args);
  await until(() => saved(p) >= 1);
  broken.add('/verify');
  await until(() => { get('/verify').catch(() => {}); return errors().some((s) => s.status === 'ready'); });
  await ctrlC(p);
  assert.deepEqual(errors().map((s) => s.status), ['failed', 'ready']);
});

test('--proxy: 502 and one save when the app is gone, none when the client leaves, and clear errors for ports', async (t) => {
  const { app, listen, args, get } = await appBehindProxy(t);
  const p = start('--every', '1m', ...args);
  await until(() => saved(p) >= 1);
  await assert.rejects(get('/hang', { signal: AbortSignal.timeout(200) }));
  await sleep(300);
  assert.equal(errors().length, 0);
  app.closeAllConnections();
  await new Promise((ok) => app.close(ok));
  const r = await get('/verify');
  assert.equal(r.status, 502);
  assert.match(r.text, /no answer from the app/);
  await until(() => saved(p) >= 2);
  await get('/verify');
  await ctrlC(p);
  assert.deepEqual(timeline().map((s) => s.error), [undefined, 'no answer on GET /verify']);

  const other = http.createServer().listen(listen, '127.0.0.1');
  await new Promise((ok) => other.on('listening', ok));
  t.after(() => other.close());
  const run = (...a) => spawnSync(RHOD, ['record', '--machine', 'bank', ...a], { env, encoding: 'utf8' });
  assert.match(run('--proxy', String(listen)).stderr, /port \d+ is in use/);
  assert.ok(!fs.existsSync(path.join(dir, 'run/recorder.pid')));
  assert.match(run('--proxy', 'x').stderr, /--proxy must be a port/);
});

test('--proxy writes every request down, and keeps new ones out until the save is ready', async (t) => {
  const { args, get } = await appBehindProxy(t);
  const all = () => fs.readFileSync(path.join(dir, 'run/recorded.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const lines = () => all().filter((r) => r.sentAt);
  env.RHOD_READY_LIMIT_MS = '1500';
  put('plan', 'ok\nnever-ready');
  const p = start('--every', '2s', '--keep', '5', ...args);
  await until(() => saved(p) >= 1);
  await get('/pay?a=1', { method: 'POST', body: 'one', headers: { 'x-who': 'me' } });
  await get('/pay', { method: 'POST', body: Buffer.alloc(10_000_001) });
  const [first, big] = lines();
  assert.deepEqual([first.seq, first.method, first.url, first.headers['x-who'], Buffer.from(first.raw, 'base64').toString()], [1, 'POST', '/pay?a=1', 'me', 'one']);
  assert.deepEqual([big.seq, big.raw], [2, null]);
  assert.equal(fs.statSync(path.join(dir, 'run/recorded.jsonl')).mode & 0o777, 0o600);
  assert.equal(timeline()[0].holds, 0);
  assert.deepEqual(all().filter((r) => 'status' in r), [{ seq: 1, status: 200 }, { seq: 2, status: 200 }]);
  const [said, long] = all().filter((r) => r.kept);
  assert.deepEqual([said.seq, said.kept], [1, { text: 'POST /pay?a=1 one' }]);
  assert.match(long.kept.hash, /^[0-9a-f]{64}$/); // 10 MB came back

  // The second save never becomes ready: a request meanwhile waits until that is given up, and then goes through.
  await until(() => points().length === 2);
  const asked = performance.now();
  assert.equal((await get('/late')).status, 200);
  assert.ok(performance.now() - asked > 700, 'it did not wait');
  await until(() => saved(p) >= 2);
  await ctrlC(p);
  const last = timeline().at(-1);
  assert.equal(last.holds, 3);

  // The next recorder goes on counting, and marks that it does not know what came in between.
  const next = start('--every', '1m', '--keep', '5', ...args);
  await until(() => saved(next) >= 1);
  await get('/again');
  await ctrlC(next);
  assert.deepEqual(lines().slice(-2).map((r) => [r.seq, r.method]), [[4, 'not recorded'], [5, 'GET']]);
});

const phases = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'machines.json'), 'utf8')).map((m) => m.phase); } catch { return []; } };

test('several machines go on when a save of them never becomes ready', async () => {
  put('plan', 'ok\nok\nok\nnever-ready');
  const p = start('--machine', 'web-1', '--keep', '5');
  await until(() => saved(p) >= 2);
  await ctrlC(p);
  assert.ok(timeline().some((s) => s.status === 'failed'));
  assert.deepEqual(phases(), ['running', 'running']);
  assert.equal(points().length, 2 * timeline().filter((s) => s.status === 'ready').length);
});

for (const [how, signal, limit] of [['is killed', 'SIGKILL', '60000'], ['hangs', 'SIGSTOP', '1500']]) {
  test(`several machines go on when the recorder ${how} while it holds them`, async (t) => {
    Object.assign(env, { RHOD_READY_LIMIT_MS: '30000', RHOD_HOLD_LIMIT_MS: limit });
    put('plan', 'ok\nok\nok\nnever-ready');
    const p = start('--machine', 'web-1');
    await until(() => points().length === 4 && phases().every((x) => x === 'paused'));
    process.kill(p.pid, signal);
    t.after(() => { try { process.kill(p.pid, 'SIGKILL'); } catch { /* it is gone */ } });
    await until(() => phases().length === 2 && phases().every((x) => x === 'running'));
  });
}

test('--proxy: a save tells which requests were still being answered, and what is not plain HTTP is refused', async (t) => {
  const { args, get, listen } = await appBehindProxy(t);
  const p = start('--every', '1500ms', '--keep', '5', ...args);
  await until(() => saved(p) >= 1);
  const long = get('/hang').catch(() => {});
  await until(() => saved(p) >= 3);
  await get('/after');
  await until(() => saved(p) >= 5);
  const t1 = timeline();
  assert.equal(t1[0].open, undefined);
  assert.deepEqual([t1[2].holds, t1[2].open], [1, [1]]);
  assert.deepEqual([t1.at(-1).holds, t1.at(-1).open], [2, [1]]);
  const status = await new Promise((ok) => http.get({ port: listen, headers: { connection: 'upgrade', upgrade: 'websocket' }, agent: false }, (r) => { r.resume(); ok(r.statusCode); }));
  assert.equal(status, 501);
  await ctrlC(p);
  await long;
});

test('--proxy: a full disk keeps no request from the app, and what is missing in the recording is said', async (t) => {
  const { args, get } = await appBehindProxy(t);
  // No file may grow over 16 KB, which to the recorder looks like a full disk.
  running = spawn('bash', ['-c', 'trap "" XFSZ; ulimit -f 16; exec "$0" "$@"', RHOD, 'record', '--machine', 'bank', '--every', '300ms', '--keep', '50', ...args], { env });
  const p = running;
  p.text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.text += d; });
  await until(() => saved(p) >= 1);
  for (let i = 1; i <= 40; i++) assert.deepEqual(await get(`/pay?n=${i}`, { method: 'POST', body: 'x'.repeat(900) }), { status: 200, app: 'yes', text: `POST /pay?n=${i} ${'x'.repeat(900)}` });
  const before = saved(p);
  await until(() => saved(p) >= before + 2);
  await ctrlC(p);
  assert.match(p.text, /warning: \d+ requests? passed on but not written down/);
  const saves = timeline(), log = path.join(dir, 'run/recorded.jsonl');
  assert.equal(saves.at(-1).holds, 40);
  const { requestsBetween } = await import('../src/requests.ts');
  const said = t.mock.method(console, 'error', () => {});
  const got = requestsBetween(log, saves[0], saves.at(-1));
  assert.ok(got.length >= 5 && got.length < 40, `${got.length} written`);
  const all = said.mock.calls.map((c) => c.arguments[0]).join('\n');
  assert.match(all, new RegExp(`${40 - got.length} of the 40 requests between these saves are missing in the recording`));
});

test('the journal goes on after the disk was full, and a half-written line spoils no other', async (t) => {
  const { Journal } = await import('../src/journal.ts');
  const { readRequests } = await import('../src/requests.ts');
  const file = path.join(dir, 'j/recorded.jsonl'), journal = new Journal(file, []);
  const put = (seq) => journal.write({ seq, sentAt: seq, method: 'GET', url: `/${seq}`, headers: {}, raw: '' });
  put(1);
  const { syncBuiltinESMExports } = require('node:module');
  const real = fs.writeFileSync;
  fs.writeFileSync = (fd, text) => { fs.writeSync(fd, text.slice(0, 9)); throw new Error('ENOSPC: no space left on device'); };
  syncBuiltinESMExports();
  try { put(2); put(3); } finally { fs.writeFileSync = real; syncBuiltinESMExports(); }
  put(4);
  put(5);
  assert.match(journal.trouble(), /^2 requests passed on but not written down, .*ENOSPC/);
  assert.equal(journal.trouble(), null);
  journal.close();
  put(6); // of no use any more, but no error either
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(readRequests(file).map((r) => r.seq), [1, 4, 5]);
});

test('--proxy: goes on, and still passes requests on, when the list of saves cannot be written', async (t) => {
  const { args, get } = await appBehindProxy(t);
  const p = start('--keep', '5', ...args);
  await until(() => saved(p) >= 1);
  fs.mkdirSync(env.RHOD_TIMELINE + '.tmp'); // in the way of the file that it writes first
  await until(() => /could not write .*timeline\.json, trying again/.test(p.text));
  assert.equal((await get('/a')).status, 200);
  const had = saved(p);
  await until(() => saved(p) >= had + 2);
  assert.equal(p.text.split('could not write').length, 2, 'said once');
  fs.rmdirSync(env.RHOD_TIMELINE + '.tmp');
  await until(() => /timeline\.json is written again/.test(p.text));
  await ctrlC(p);
  assert.deepEqual(points().map((x) => x.id), timeline().map((s) => s.point));
});

test('--proxy: output to a full disk does not end it', { skip: !fs.existsSync('/dev/full') }, async (t) => {
  const { args, get } = await appBehindProxy(t);
  running = spawn(RHOD, ['record', '--machine', 'bank', '--every', '200ms', ...args], { env, stdio: ['ignore', fs.openSync('/dev/full', 'w'), fs.openSync('/dev/full', 'w')] });
  running.text = '';
  await until(() => timeline().length >= 3);
  assert.equal((await get('/a')).status, 200);
  await ctrlC(running);
});

'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts');
const at = (h, m, s, ms = 0) => new Date(2026, 11, 22, h, m, s, ms).getTime();
let dir, env;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copies-'));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
  const save = (n, askedAt, status = 'ready') => ({ point: `pnt_${n}`, name: `rhod-bank-${askedAt}`, machine: 'mch_1', askedAt, readyAt: askedAt + 300, status });
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify([save(1, at(14, 2, 0)), save(2, at(14, 2, 5, 250)), save(3, at(14, 2, 10), 'failed'), save(4, at(14, 2, 15))]));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const rhod = (args, more = {}) => spawnSync(RHOD, args, { env: { ...env, ...more }, encoding: 'utf8' });
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return []; } };
const names = () => read('machines.json').map((m) => m.name);

test('times and which save they mean', async () => {
  const { parseTime, saveAt } = await import('../src/copies.ts');
  const now = at(15, 0, 0);
  assert.equal(parseTime('14:02:06', now), at(14, 2, 6));
  assert.equal(parseTime('14:02:05.25', now), at(14, 2, 5, 250));
  assert.equal(parseTime('16:00:00', now), at(16, 0, 0) - 86_400_000);
  assert.equal(parseTime('2026-12-22 16:00:00', now), at(16, 0, 0));
  for (const t of ['2pm', '25:00:00', '14:75:00', '2026-02-31 10:00:00']) assert.throws(() => parseTime(t, now), /--at/);
  const saves = read('timeline.json');
  assert.equal(saveAt(saves, at(14, 2, 6)).point, 'pnt_2');
  assert.equal(saveAt(saves, at(14, 2, 5, 250)).point, 'pnt_2');
  assert.equal(saveAt(saves, at(14, 2, 5)).point, 'pnt_1');
  assert.equal(saveAt(saves, at(14, 2, 12)).point, 'pnt_2'); // 3 failed
  assert.throws(() => saveAt(saves, at(14, 1, 0)), /no save at or before/);
});

test('open, freeze, resume and close touch only copies', () => {
  let r = rhod(['open', '--index', '2']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^rhod-copy-1  10\.0\.0\.9  started in [\d.]+ s\nfrom save 2, 2026-12-22 14:02:05\.250\n$/);
  const { args } = read('machines.json').at(-1);
  assert.equal(args[args.indexOf('--point') + 1], 'pnt_2');
  const [own] = read('networks.json');
  assert.equal(own.name, 'rhod-copy-1');
  assert.equal(args[args.indexOf('--net') + 1], `eth0=${own.id}`); // not net_1, the original's
  assert.equal(args[args.indexOf('--egress') + 1], 'eth0=none');
  assert.match(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), /machine exec mch_\w+ .*machine-id/);

  r = rhod(['open', '--at', '2026-12-22 14:02:20', '--freeze']);
  assert.match(r.stdout, /^rhod-copy-2 .*frozen\nfrom save 4/);
  assert.equal(read('machines.json').at(-1).phase, 'paused');
  assert.equal(rhod(['resume', 'rhod-copy-2']).status, 0);
  assert.equal(read('machines.json').at(-1).phase, 'running');

  assert.match(rhod(['close', 'web-1']).stderr, /no copy called web-1/);
  assert.match(rhod(['resume', 'bank']).stderr, /no copy called bank/);
  assert.equal(rhod(['close', 'rhod-copy-1']).stdout, 'closed rhod-copy-1\n');
  assert.deepEqual(read('networks.json').map((n) => n.name), ['rhod-copy-2']);
  assert.deepEqual(names(), ['bank', 'web-1', 'rhod-copy-2']);
  assert.equal(rhod(['close', '--all']).stdout, 'closed rhod-copy-2\n');
  assert.deepEqual(names(), ['bank', 'web-1']);
  assert.deepEqual(read('disks.json'), []);
  assert.deepEqual(read('networks.json'), []);
  const net = (name, rhod) => ({ id: `net_${name}`, name, labels: { rhod } });
  fs.writeFileSync(path.join(dir, 'networks.json'), JSON.stringify([net('rhod-copy-7', 'copy'), net('rhod-copy-8', 'demo'), net('mine', 'copy')]));
  assert.equal(rhod(['close', '--all']).stdout, 'no copies are open\n'); // and removes what a crash left
  assert.deepEqual(read('networks.json').map((n) => n.name), ['rhod-copy-8', 'mine']);
});

test('copies opened by several rhods at once get names of their own', async () => {
  const runs = Array.from({ length: 5 }, () => new Promise((ok) => {
    const p = spawn(RHOD, ['open', '--index', '1'], { env });
    let text = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
    p.on('close', (code) => ok({ code, text }));
  }));
  for (const { code, text } of await Promise.all(runs)) assert.equal(code, 0, text);
  const opened = names().filter((n) => n.startsWith('rhod-copy-'));
  assert.equal(opened.length, 5);
  assert.equal(new Set(opened).size, 5, opened.join(' '));
});

test('resume of a copy that runs already asks nothing of the machine', () => {
  assert.equal(rhod(['open', '--index', '1']).status, 0);
  const r = rhod(['resume', 'rhod-copy-1']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'calls'), 'utf8'), /machine resume/);
});

test('with the helper in the machine, it does the freeze and the machine id', () => {
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8');
  const has = { FAKE_HELPER: '{}' };
  let r = rhod(['open', '--index', '1'], has);
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls(), /(machine call mch_\w+ rhod-helper \/rhod\.Helper\/Resume\n){2}/); // it was not ready at first
  r = rhod(['open', '--index', '1', '--freeze'], has);
  assert.match(r.stdout, /^rhod-copy-2 .*frozen\n/);
  assert.match(calls(), /\/rhod\.Helper\/Hold/);
  assert.doesNotMatch(calls(), /machine (exec|pause)/);
  assert.equal(rhod(['resume', 'rhod-copy-2'], has).status, 0);
  assert.match(calls().trim().split('\n').at(-1), /\/Resume$/);
  assert.doesNotMatch(calls(), /machine resume/);
  // A cluster that still has the helper under its old name.
  r = rhod(['open', '--index', '1'], { ...has, FAKE_HELPER_NAME: 'rewind-helper' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls(), /machine call mch_\w+ rewind-helper \/rewind\.Helper\/Resume\n/);
});

test('--disk-only boots a machine like the original, without the memory of the save', () => {
  const r = rhod(['open', '--index', '1', '--disk-only'], { FAKE_HELPER: '{}' });
  assert.equal(r.status, 0, r.stderr);
  const { args } = read('machines.json').at(-1);
  assert.ok(!args.includes('--point'));
  assert.equal(args[args.indexOf('--memory') + 1], String(1e9));
  assert.equal(args[args.indexOf('--env') + 1], 'PATH=/bin');
  assert.equal(args[args.indexOf('--egress') + 1], 'eth0=none'); // still cut off
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['sh', '-c', 'run the app']);
  const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8');
  assert.match(calls, /machine exec .*machine-id/);
  assert.doesNotMatch(calls, /machine call/); // no copy of a point, so the helper has nothing to do
  assert.match(rhod(['open', '--index', '1', '--disk-only'], { FAKE_FILES: '["x"]' }).stderr, /cannot have the secrets/);
  assert.deepEqual(read('disks.json').length, 1); // only that of the first copy
});

test('a save of several machines opens and closes as one copy, on one network', () => {
  const saves = read('timeline.json');
  saves[0].others = [{ machine: 'mch_2', point: 'pnt_1b' }];
  fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify(saves));
  let r = rhod(['open', '--index', '1', '--freeze']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^rhod-copy-1  /);
  const opened = read('machines.json').slice(2), after = (m, o) => m.args[m.args.indexOf(o) + 1];
  assert.deepEqual(opened.map((m) => [m.name, after(m, '--point'), m.phase]), [['rhod-copy-1-2', 'pnt_1b', 'paused'], ['rhod-copy-1', 'pnt_1', 'paused']]);
  assert.equal(after(opened[0], '--net'), after(opened[1], '--net'));
  assert.equal(read('networks.json').length, 1);
  assert.equal(rhod(['resume', 'rhod-copy-1']).status, 0);
  assert.deepEqual(read('machines.json').slice(2).map((m) => m.phase), ['running', 'running']);
  assert.match(rhod(['open', '--index', '2']).stdout, /^rhod-copy-2  /);
  assert.equal(rhod(['close', 'rhod-copy-1']).stdout, 'closed rhod-copy-1\n');
  assert.deepEqual(names(), ['bank', 'web-1', 'rhod-copy-2']);
  assert.equal(rhod(['open', '--index', '1'], { FAKE_IN_USE: '7e9' }).status, 1); // room for one of the two only
  assert.equal(rhod(['close', '--all']).stdout, 'closed rhod-copy-2\n');
  assert.deepEqual([read('networks.json'), read('disks.json')], [[], []]);
});

test('what the helper could not do is done from outside', () => {
  const calls = () => { const f = path.join(dir, 'calls'), text = fs.readFileSync(f, 'utf8'); fs.rmSync(f); return text; };
  let r = rhod(['open', '--index', '1', '--freeze'], { FAKE_HELPER: '{"frozen":false,"problem":"no app"}' });
  assert.match(r.stderr, /had a problem: no app/);
  let c = calls();
  assert.match(c, /machine pause/);
  assert.doesNotMatch(c, /machine exec/);
  r = rhod(['open', '--index', '1', '--freeze'], { FAKE_HELPER: 'silent' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /going on without the helper in the copy: vx machine call: no answer/);
  c = calls();
  assert.match(c, /machine exec .*machine-id/);
  assert.match(c, /machine pause/);
});

test('a failed open leaves nothing behind', () => {
  assert.match(rhod(['open', '--index', '1'], { FAKE_CREATE_FAILS: '1' }).stderr, /no room/);
  assert.deepEqual(read('networks.json'), []);
  assert.deepEqual(read('disks.json'), []);
  assert.match(rhod(['open', '--index', '1'], { FAKE_IN_USE: '8e9' }).stderr, /not enough memory/);
  assert.deepEqual(read('disks.json'), []);
});

test('Ctrl-C while a copy starts removes it', async () => {
  const p = spawn(RHOD, ['open', '--index', '1'], { env: { ...env, FAKE_SLOW_CREATE: '1' } });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const done = new Promise((ok) => p.on('close', ok));
  const calls = () => { try { return fs.readFileSync(path.join(dir, 'calls'), 'utf8'); } catch { return ''; } };
  while (!calls().includes('machine create')) await new Promise((ok) => setTimeout(ok, 20));
  p.kill('SIGINT');
  assert.equal(await done, 1);
  assert.match(text, /removing the copy \(Ctrl-C again to quit at once\)\nerror: stopped\n$/);
  assert.deepEqual(names(), ['bank', 'web-1']);
  assert.deepEqual(read('disks.json'), []);
  assert.deepEqual(read('networks.json'), []);
});

test('close --all goes on after a copy it cannot remove, and removes disks a crash left', () => {
  for (let i = 0; i < 3; i++) assert.equal(rhod(['open', '--index', '1']).status, 0);
  const lost = (name, rhod) => ({ id: `dsk_${name}`, name, labels: { rhod } });
  fs.writeFileSync(path.join(dir, 'disks.json'), JSON.stringify([...read('disks.json'), lost('rhod-copy-9-boot', 'copy'), lost('rhod-copy-8-boot', 'demo')]));
  const r = rhod(['close', '--all'], { FAKE_STUCK: 'rhod-copy-1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /rhod-copy-1 is stuck/);
  assert.deepEqual(names(), ['bank', 'web-1', 'rhod-copy-1']);
  assert.equal(rhod(['close', '--all']).status, 0);
  assert.deepEqual(names(), ['bank', 'web-1']);
  assert.deepEqual(read('disks.json').map((d) => d.name), ['rhod-copy-8-boot']);
  // The number of a disk that is there without its machine is not used again.
  fs.writeFileSync(path.join(dir, 'disks.json'), JSON.stringify([lost('rhod-copy-9-boot', 'copy')]));
  assert.match(rhod(['open', '--index', '1']).stdout, /^rhod-copy-10 /);
});

test('a copy does not take the last of the storage', () => {
  const r = rhod(['open', '--index', '1'], { FAKE_RESERVE: '18.8e9' }); // of 20 GB free
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not enough storage: 1\.1 GB is left above what virtax keeps back/);
  assert.deepEqual(names(), []);
  assert.deepEqual(read('disks.json'), []);
});

test('a search says which copies are there already', () => {
  const none = rhod(['bisect', '--from', '9']).stderr;
  assert.doesNotMatch(none, /note:/);
  rhod(['open', '--index', '1']);
  fs.writeFileSync(path.join(dir, 'networks.json'), JSON.stringify([{ id: 'net_x', name: 'rhod-copy-4', labels: { rhod: 'copy' } }])); // all that is left of one
  assert.match(rhod(['bisect', '--from', '9']).stderr, /^note: rhod-copy-1, rhod-copy-4 are there already: .*rhod close --all/);
});

test('wrong choices are explained', () => {
  assert.match(rhod(['open', '--index', '3']).stderr, /save 3 failed/);
  assert.match(rhod(['open', '--index', '9']).stderr, /no save 9/);
  assert.match(rhod(['open']).stderr, /either --at or --index/);
  assert.match(rhod(['open', '--at', '14:02:06', '--index', '1']).stderr, /either --at or --index/);
  assert.match(rhod(['close']).stderr, /or --all/);
  assert.match(rhod(['open', '--index', 'x']).stderr, /--index must be a row of rhod list, not x/);
  assert.match(rhod(['bisect', '--port', 'x']).stderr, /--port must be a port/);
  assert.match(rhod(['bisect', '--path', 'verify']).stderr, /--path must start with a \//);
  assert.match(rhod(['blame', '--send-to', 'x']).stderr, /--send-to must start with a \//);
  assert.match(rhod(['open', '--index', '1'], { RHOD_VX: '/no/vx' }).stderr, /vx is not installed/);
  assert.match(rhod(['open', '--index', '1'], { RHOD_VX: '', HOME: dir, VIRTAX_API_KEY: '' }).stderr, /there is no Virtax API key/);
  fs.writeFileSync(env.RHOD_TIMELINE, '');
  assert.match(rhod(['list']).stderr, /timeline\.json is damaged/);
  fs.rmSync(env.RHOD_TIMELINE);
  for (const c of ['bisect', 'blame']) assert.match(rhod([c]).stderr, /there are no saves yet/);
});

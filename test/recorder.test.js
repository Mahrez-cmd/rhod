'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const REWIND = path.join(__dirname, '../bin/rewind.ts');
let dir, env, running;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
  env = { ...process.env, REWIND_VX: path.join(__dirname, '../fixtures/fake-vx.js'), FAKE_DIR: dir, REWIND_TIMELINE: path.join(dir, 'run/timeline.json'), REWIND_READY_LIMIT_MS: '1000' };
  put('points.json', []);
});
afterEach(() => { running?.kill('SIGKILL'); running = undefined; fs.rmSync(dir, { recursive: true, force: true }); });

const put = (f, v) => fs.writeFileSync(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v));
const points = () => JSON.parse(fs.readFileSync(path.join(dir, 'points.json'), 'utf8'));
const timeline = () => { try { return JSON.parse(fs.readFileSync(env.REWIND_TIMELINE, 'utf8')); } catch { return []; } };
function start(...args) {
  running = spawn(REWIND, ['record', '--machine', 'bank', '--every', '200ms', ...args], { env });
  running.text = '';
  for (const s of [running.stdout, running.stderr]) s.on('data', (d) => { running.text += d; });
  return running;
}
async function until(what) { for (let i = 0; i < 300; i++) { if (what()) return; await sleep(50); } assert.fail('waited too long: ' + running?.text); }
async function ctrlC(p) { const end = new Promise((ok) => p.on('exit', ok)); p.kill('SIGINT'); assert.equal(await end, 0, p.text); }
const saved = (p) => (p.text.match(/ saved rw-/g) ?? []).length;

test('keeps the newest saves only, and Ctrl-C leaves a correct timeline', async () => {
  put('points.json', [{ id: 'pnt_other', name: 'rw-bank-5', of: 'mch_1', labels: {}, ready: true }]);
  const p = start('--keep', '3');
  await until(() => saved(p) >= 6);
  await ctrlC(p);
  const t = timeline();
  assert.equal(t.length, 3);
  assert.deepEqual(t.map((s) => s.askedAt), t.map((s) => s.askedAt).sort());
  for (const s of t) {
    assert.equal(s.status, 'ready');
    assert.equal(s.name, `rw-bank-${s.askedAt}`);
    assert.ok(s.readyAt >= s.askedAt);
  }
  // a point that rewind did not make is untouched, whatever its name
  assert.deepEqual(points().map((x) => x.id), ['pnt_other', ...t.map((s) => s.point)]);
  assert.ok(!fs.existsSync(path.join(dir, 'run/recorder.pid')));
  const { stdout } = spawnSync(REWIND, ['list'], { env, encoding: 'utf8' });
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
  const lab = { rewind: 'record' };
  put('points.json', [{ id: 'pnt_b', name: 'rw-bank-2000', of: 'mch_1', labels: lab, ready: true }, { id: 'pnt_x', name: 'rw-other-1', of: 'mch_9', labels: lab, ready: true }]);
  fs.mkdirSync(path.join(dir, 'run'));
  put('run/timeline.json', [{ point: 'pnt_a', name: 'rw-bank-1000', machine: 'mch_1', askedAt: 1000, readyAt: 1001, status: 'ready' }]);
  put('run/recorder.pid', '999999999');
  const p = start('--keep', '10');
  await until(() => saved(p) >= 1);
  await ctrlC(p);
  assert.equal(timeline()[0].point, 'pnt_b');
  assert.ok(points().some((x) => x.id === 'pnt_x'));
});

test('one recorder at a time, clear errors, and a storage warning', async () => {
  const p = start('--keep', '60');
  await until(() => saved(p) >= 1);
  assert.match(p.text, /warning: 60 saves can need up to 61 GB/);
  const run = (...a) => spawnSync(REWIND, a, { env, encoding: 'utf8' });
  assert.match(run('record', '--machine', 'bank').stderr, /already running/);
  assert.match(run('record', '--machine', 'nope').stderr, /no machine is called nope/);
  assert.match(run('record', '--machine', 'bank', '--every', 'soon').stderr, /--every/);
  assert.match(run('record', '--machine', 'bank', '--keep', '0').stderr, /--keep/);
  await ctrlC(p);
});

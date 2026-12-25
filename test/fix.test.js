'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts');
let dir, env;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-'));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, FAKE_ADDRESS: '127.0.0.1', RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  put('points.json', '[]'); put('calls', ''); put('new.js', 'new line\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const put = (f, v) => fs.writeFileSync(path.join(dir, f), v);
const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8');

test('fix tries each on a copy of its own, and never touches the machine', async (t) => {
  put('timeline.json', JSON.stringify([1, 2].map((n) => ({ point: `pnt_${n}`, name: `rhod-bank-${n}000`, machine: 'mch_1', askedAt: n * 1000, readyAt: n * 1000 + 100, status: 'ready' }))));
  put('requests.jsonl', [1, 2, 3, 4].map((seq) => JSON.stringify({ seq, sentAt: 1000 + seq * 100, body: { seq, from: seq === 3 ? 4 : 1 } })).join('\n'));
  // The app of every copy: a request from 4 breaks it, unless the new file is in place.
  let copy = 0, broken = false;
  const app = http.createServer(async (req, res) => {
    const now = calls().split('machine create').length, last = calls().split('machine create').at(-1);
    if (now !== copy) { copy = now; broken = false; }
    let text = '';
    for await (const d of req) text += d;
    if (req.method === 'POST' && JSON.parse(text).from === 4 && !last.includes('fs write')) broken = true;
    res.statusCode = broken && req.method === 'GET' ? 500 : 200;
    res.end('{}');
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  t.after(() => app.close());
  const run = (...more) => new Promise((ok) => {
    const p = spawn(RHOD, ['fix', '--good', '1', '--bad', '2', '--port', String(app.address().port), '--log', path.join(dir, 'requests.jsonl'), ...more], { env });
    let text = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
    p.on('close', (code) => ok({ code, text }));
  });
  const file = `file=${path.join(dir, 'new.js')}:/app/x.js`;
  const r = await run('--try', 'restart', '--try', 'block={"from":4}', '--try', file);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /BROKEN  \(500\)  no fix; after seq 3\nBROKEN  \(500\)  restart; after seq 3\nholds   \(200\)  block=\{"from":4\}; 1 blocked\nholds   \(200\)  file=/);
  assert.match(r.text, /holds with: block=\{"from":4\}; file=.*\nThe real machine was not changed\.\n$/);
  assert.doesNotMatch(calls(), /machine (stop|start|exec|fs write) mch_1\b/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'networks.json'))), []);
  for (const [bad, why] of [['reboot', /a fix is/], ['block=[1]', /a block fix/], ['file=/no/such:/x', /no file/]]) assert.match((await run('--try', bad)).text, why);
});

test('apply shows the change and makes it only when the name is typed in a terminal', () => {
  const fix = `file=${path.join(dir, 'new.js')}:/app/x.js`;
  const typed = (answer, ...args) => spawnSync('script', ['-qec', [RHOD, 'apply', ...args].map((a) => `'${a}'`).join(' '), '/dev/null'], { env, input: answer, encoding: 'utf8', timeout: 20_000 }).stdout;
  const changes = () => calls().match(/machine (stop|start|fs write|exec) /g) ?? [];
  assert.match(spawnSync(RHOD, ['apply', fix, '--machine', 'bank'], { env, input: 'bank\n', encoding: 'utf8' }).stderr, /confirmed in a terminal/);
  for (const answer of ['yes\n', '\n', '\x04']) assert.match(typed(answer, fix, '--machine', 'bank'), /Nothing was changed/);
  assert.match(typed('bank\n', 'block={"a":1}', '--machine', 'bank'), /not a change to the machine/);
  assert.deepEqual(changes(), []);
  const text = typed('bank\n', fix, '--machine', 'bank');
  assert.match(text, /-old line\r?\n\+new line/);
  assert.match(text, /Applied to bank/);
  assert.match(calls(), /machine fs write mch_1 \/app\/x\.js .*\nmachine stop mch_1 --wait\nmachine start mch_1 --wait\n/);
});

test('suggests keeping out what only the bad request has', async () => {
  const { suggest } = await import('../src/fix.ts');
  const log = [{ from: 1, amount: 137 }, { from: 4, amount: 5 }, { from: 4, amount: 137 }, { from: 2, amount: 9 }].map((b, i) => ({ seq: i + 1, sentAt: 0, body: { seq: i + 1, ...b } }));
  assert.deepEqual(suggest(log[2], log), { from: 4, amount: 137 }); // neither alone is enough
  assert.deepEqual(suggest(log[3], log), { from: 2 });
  const same = [1, 2].map((seq) => ({ seq, sentAt: 0, body: { seq, command: ['READ'] } }));
  assert.equal(suggest(same[1], same), null);
});

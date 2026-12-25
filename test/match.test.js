'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts'), T0 = new Date(2026, 11, 24, 14, 0, 0).getTime();
let dir, env, app, current, extra, clock, silent;
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

// An app that keeps the numbers it was sent. Save n of 4 holds 1 to 5n, and it is broken from 13 on. `extra`: what only save 3 has.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'match-'));
  [current, extra, clock, silent] = [null, [], false, false];
  const start = (m) => { const n = Number(m.args[m.args.indexOf('--point') + 1].slice(4)); return { id: m.id, has: [...Array(5 * n).keys()].map((i) => i + 1).concat(n === 3 ? extra : []) }; };
  app = http.createServer((req, res) => {
    const m = read('machines.json').find((x) => x.labels.rhod === 'copy');
    if (current?.id !== m.id) current = start(m);
    const add = /^\/add\/(\d+)$/.exec(req.url);
    if (add) { current.has.push(Number(add[1])); return res.end(`{"count":${current.has.length},"at":${Date.now()}}`); }
    if (req.url === '/state') return res.end(silent ? '' : `${current.has.join('\n')}${clock ? `\n${process.hrtime.bigint()}` : ''}`);
    res.writeHead(req.url === '/verify' && current.has.includes(13) ? 500 : 200).end('ok');
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, VIRTAX_API: dir, FAKE_ADDRESS: '127.0.0.1', FAKE_IN_USE: '7e9' /* room for one copy at a time */, RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  fs.writeFileSync(path.join(dir, 'points.json'), '[]');
  saves((n) => ({ holds: 5 * n, open: [] }));
  fs.writeFileSync(path.join(dir, 'recorded.jsonl'), Array.from({ length: 20 }, (_, i) =>
    `${JSON.stringify({ seq: i + 1, sentAt: T0 + i * 1000, method: 'POST', url: `/add/${i + 1}`, headers: {}, raw: '' })}\n${JSON.stringify({ seq: i + 1, status: 200 })}\n`).join(''));
});
afterEach(async () => { app.closeAllConnections(); await new Promise((ok) => app.close(ok)); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
const saves = (more) => fs.writeFileSync(env.RHOD_TIMELINE, JSON.stringify([1, 2, 3, 4].map((n) => {
  const askedAt = T0 + n * 5000 - 500;
  return { point: `pnt_${n}`, name: `rhod-app-${askedAt}`, machine: 'mch_1', askedAt, readyAt: askedAt + 300, status: 'ready', ...more(n) };
})));
async function blame(...args) {
  const p = spawn(RHOD, ['blame', '--good', '2', '--bad', '3', '--port', String(app.address().port), ...args], { env });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const code = await new Promise((ok) => p.on('close', ok));
  assert.ok(!read('machines.json').some((m) => m.labels.rhod === 'copy'), 'a copy was left open');
  return { code, text };
}

test('names the request when the replays end in what the broken save holds', async () => {
  const { code, text } = await blame('--state', '/state');
  assert.equal(code, 0, text);
  assert.match(text, /The replay is true to what happened: 3 of 3 replays of all 5 ended in just what save 3 of the real machine holds, by --state \(15 lines/);
  assert.match(text, /Request 13 triggers the failure/);
  const { matched, span, again } = read('blame.json');
  assert.deepEqual(matched, { same: 3, of: 3, lines: 15 });
  assert.deepEqual(span, { of: 5, at: 2, needs: [] });
  assert.deepEqual(again, { copies: 6, lost: 0, with: { failed: 15, of: 15 }, without: { failed: 0, of: 15 } });
});

test('names none when the real machine holds something that the replays do not lead to, and shows where', async () => {
  extra = [99];
  const { code, text } = await blame('--state', '/state', '--verify');
  assert.equal(code, 0, text);
  assert.match(text, /NOT PROVEN: 3 of 3 replays of all 5 did not end in what save 3 .*no request is named/);
  assert.match(text, /line 16\n    real: 99\n    copy: \(no such line\)/);
  assert.doesNotMatch(text, /triggers the failure|REPRODUCIBLE/);
  assert.equal(read('blame.json').request, null);
  assert.deepEqual(read('blame.json').matched.differ, [{ line: 16, real: '99', copy: null }]);
  assert.match((await blame()).text, /Request 13 triggers/, 'without --state it is not compared');
});

test('a state that cannot judge a replay is an error, not a proof', async () => {
  clock = true;
  let r = await blame('--state', '/state');
  assert.equal(r.code, 1);
  assert.match(r.text, /something else about two copies of the same save/);
  [clock, silent] = [false, true];
  r = await blame('--state', '/state');
  assert.equal(r.code, 1);
  assert.match(r.text, /said nothing about the copy/);
  r = await blame('--state', 'echo cannot tell; exit 1');
  assert.equal(r.code, 1);
  assert.match(r.text, /gave no state: cannot tell/);
  saves(() => ({}));
  r = await blame('--state', '/state', '--log', path.join(dir, 'recorded.jsonl'));
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.text, /triggers the failure/);
});

test('shows of a long line only the part around the first difference', async () => {
  const { differences } = await import('../src/match.ts');
  const [a, b] = ['x'.repeat(500) + 'A' + 'y'.repeat(500), 'x'.repeat(500) + 'B' + 'y'.repeat(500)];
  const [d, ...more] = differences(`same\n${a}`, `same\n${b}`);
  assert.equal(more.length, 0);
  assert.equal(d.line, 2);
  assert.match(d.real, /^\.\.\.x{50}Ay{49}\.\.\.$/);
  assert.match(d.copy, /^\.\.\.x{50}By{49}\.\.\.$/);
});

test('without --state too, says whether the copies answered as the recording has it', async () => {
  const log = path.join(dir, 'recorded.jsonl'), before = fs.readFileSync(log, 'utf8');
  const said = (count) => fs.writeFileSync(log, before + Array.from({ length: 20 }, (_, i) =>
    `${JSON.stringify({ seq: i + 1, at: T0 + i * 1000 + 5, kept: { text: `{"count":${count(i + 1)},"at":${T0 + i * 1000 + 3}}` } })}\n`).join(''));
  said((n) => n);
  let r = await blame();
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Request 13 triggers the failure/);
  assert.match(r.text, /on 6 copies: 3 of 3 requests got the answer that the real app gave, 3 of them but for ids and times\./);
  assert.doesNotMatch(r.text, /warning/);
  assert.deepEqual(read('blame.json').answers, { of: 3, same: 3, renamed: 3, unsteady: 0, other: 0 });
  said((n) => n < 12 ? n : n + 1); // something else had added one just before request 12
  r = await blame();
  assert.match(r.text, /1 of 3 requests got the answer/);
  assert.match(r.text, /warning: so this replay is not quite what happened\. 2 got another answer [^]*request 12 \{"request":"POST \/add\/12"\}\n    real: 200 \{"count":13,.*\n    copy: 200 \{"count":12,/);
  const { answers } = read('blame.json');
  assert.equal(answers.other, 2);
  assert.deepEqual([answers.first.seq, answers.first.body], [12, { request: 'POST /add/12' }]);
  assert.match(answers.first.real, /"count":13/);
});

test('--verify leaves all its counts for the page', async () => {
  const { code, text } = await blame('--verify');
  assert.equal(code, 0, text);
  const { span, verified: v } = read('blame.json');
  assert.equal(v.verdict, 'reproducible');
  assert.deepEqual([v.with, v.without, v.needs], [{ failed: 5, of: 5 }, { failed: 0, of: 5 }, []]);
  assert.equal(v.from, 'pnt_1'); // alone it is enough, so it went back as far as it could
  assert.deepEqual(span, { of: 10, at: 7, needs: [] });
  assert.ok(v.copies > 10 && v.alone.failed === v.alone.of);
});

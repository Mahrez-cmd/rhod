'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const RHOD = path.join(__dirname, '../bin/rhod.ts');

test('whatif gives each copy one fault, says which broke, and leaves nothing behind', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatif-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const put = (f, v) => fs.writeFileSync(path.join(dir, f), v);
  put('points.json', '[]');
  put('calls', '');
  put('timeline.json', JSON.stringify([{ point: 'pnt_1', name: 'rhod-bank-1000', machine: 'mch_1', askedAt: 1000, readyAt: 1100, status: 'ready' }]));
  put('requests.jsonl', [1, 2, 3, 4, 5, 6, 7, 8].map((seq) => JSON.stringify({ seq, sentAt: 700 + seq * 100, // the save, at 1000, holds the first two
     body: { seq } })).join('\n'));
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8');
  // The app of every copy: it does not survive a crash.
  let always = false, sent = 0;
  const app = http.createServer((req, res) => {
    if (req.method === 'POST') { sent++; return res.end('{}'); }
    res.statusCode = always && sent || calls().split('machine create').at(-1).includes('machine start') ? 500 : 200;
    res.end('{}');
  });
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  t.after(() => app.close());
  const env = { ...process.env, RHOD_VX: path.join(__dirname, 'fixtures/fake-vx'), FAKE_DIR: dir, FAKE_ADDRESS: '127.0.0.1', RHOD_TIMELINE: path.join(dir, 'timeline.json') };
  const whatif = (...more) => new Promise((ok) => {
    const p = spawn(RHOD, ['whatif', '--port', String(app.address().port), '--log', path.join(dir, 'requests.jsonl'), ...more], { env });
    let text = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
    p.on('close', (code) => ok({ code, text }));
  });

  const r = await whatif('--index', '1', '--count', '5');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /each sent seq 2 to 6,/);
  assert.match(r.text, /no fault +healthy  \(200\)\ncrash and restart, bank +BROKEN   \(500\)\nfreeze for 3 s, bank +healthy .*\nno network for 3 s, bank +healthy .*\nfull disk, bank +healthy /);
  assert.match(r.text, /\/verify fails after: crash and restart, bank\n$/);
  assert.equal(sent, 25);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'networks.json'))), []);
  assert.doesNotMatch(calls(), /machine (stop|pause|exec|start) mch_1\b/); // never the original

  always = true; sent = 0;
  assert.match((await whatif('--index', '1')).text, /breaks without any fault/);
  assert.match((await whatif()).text, /--index is needed/);
});

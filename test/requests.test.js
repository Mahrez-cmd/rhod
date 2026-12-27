'use strict';
// Reading a recording a block at a time: lines longer than a block, letters cut in two by a block's edge, and a
// recording too big to be one string (past 2 ** 29 bytes), which blame, bisect, fix and a restarted recorder must still read.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rhod-requests-'));
// What console.error said while fn ran.
function quietly(fn) {
  const said = [], was = console.error;
  console.error = (...a) => said.push(a.join(' '));
  try { return [fn(), said]; } finally { console.error = was; }
}
const openFiles = () => fs.readdirSync('/proc/self/fd').length;

test('lines longer than a block, letters of several bytes, an empty line and a cut-off last line', async () => {
  const { readLines, eachLine } = await import('../src/requests.ts');
  const dir = tmp(), log = path.join(dir, 'recorded.jsonl');
  const texts = ['é'.repeat(700_000), '€'.repeat(400_000) + '🦆'.repeat(100_000), 'ok'];
  // 'é' takes two bytes and starts at an odd place, so the edge of the first 1 MB block falls in the middle of one.
  const lines = texts.map((text, i) => JSON.stringify({ seq: i + 1, text }));
  fs.writeFileSync(log, `${lines[0]}\n${lines[1]}\n\n${lines[2]}\n{"seq":4,"text":"${'ü'.repeat(300_000)}`);
  assert.ok(Buffer.byteLength(lines[0]) > 1 << 20 && Buffer.byteLength(lines[1]) > 1 << 20);

  const [all, said] = quietly(() => readLines(log));
  assert.deepEqual(all.map((r) => r.seq), [1, 2, 3]);
  assert.deepEqual(all.map((r) => r.text), texts);
  assert.deepEqual(said, [`skipped 1 damaged line of ${log}`]);

  // Stopping early still closes the file.
  const before = openFiles();
  for (const r of eachLine(log)) { assert.equal(r.seq, 1); break; }
  assert.equal(openFiles(), before);
  assert.deepEqual(readLines(path.join(dir, 'none.jsonl')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a recording past 2 ** 29 bytes is read, and a new Journal goes on with it', async () => {
  const { readRequests, LOST } = await import('../src/requests.ts');
  const { Journal } = await import('../src/journal.ts');
  const dir = tmp(), log = path.join(dir, 'recorded.jsonl');
  const request = (seq) => JSON.stringify({ seq, sentAt: 1_700_000_000_000 + seq, method: 'POST', url: '/orders', headers: { 'content-type': 'application/json' }, raw: Buffer.from(JSON.stringify({ n: seq })).toString('base64') }) + '\n';
  const answer = (seq) => JSON.stringify({ seq, status: 200 }) + '\n';
  // A sparse file: three requests, then a newline every MB with nothing written in between (holes, read as zero bytes,
  // so each of those lines is damaged), then three more requests past 2 ** 29 bytes. Only a few blocks are really on disk.
  const fd = fs.openSync(log, 'w');
  let at = 0;
  for (let seq = 1; seq <= 3; seq++) { const s = request(seq) + answer(seq); fs.writeSync(fd, s, at); at += Buffer.byteLength(s); }
  const end = 2 ** 29 + (2 << 20);
  for (let mb = 1; mb * 2 ** 20 <= end; mb++) fs.writeSync(fd, '\n', mb * 2 ** 20);
  at = end + 1;
  for (let seq = 4; seq <= 6; seq++) { const s = request(seq) + answer(seq); fs.writeSync(fd, s, at); at += Buffer.byteLength(s); }
  fs.closeSync(fd);
  assert.ok(fs.statSync(log).size > 2 ** 29);

  const [requests, said] = quietly(() => readRequests(log));
  assert.deepEqual(requests.map((r) => r.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(requests.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
  assert.deepEqual(requests[5].body, { request: 'POST /orders', n: 6 });
  assert.match(said.join('\n'), /^skipped \d+ damaged lines of /);

  // As rhod record --proxy starting again: it finds the newest number, keeps what the oldest save still needs, and goes on.
  const [journal] = quietly(() => new Journal(log, [{ status: 'ready', holds: 4 }]));
  journal.write({ seq: journal.last + 1, sentAt: Date.now(), method: 'GET', url: '/after', headers: {}, raw: '' });
  journal.close();
  assert.ok(fs.statSync(log).size < 4096);
  assert.equal((fs.statSync(log).mode & 0o777).toString(8), '600');
  assert.equal(fs.existsSync(log + '.new'), false);
  const after = readRequests(log);
  assert.deepEqual(after.map((r) => r.seq), [5, 6, 7, 8]);
  assert.equal(after[2].sent.method, LOST);
  assert.equal(after[3].sent.url, '/after');
  fs.rmSync(dir, { recursive: true, force: true });
});

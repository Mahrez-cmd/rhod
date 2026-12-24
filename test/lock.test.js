'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const LOCK = path.join(__dirname, '../src/lock.ts');
const ROUNDS = 40, PROCESSES = 6;
// Goes for each name at the same instant as the others do, and says which it got.
const RACER = `
  const { hold } = await import(process.argv[1]);
  const [what, start] = [process.argv[2], Number(process.argv[3])];
  const got = [];
  for (let i = 0; i < ${ROUNDS}; i++) {
    while (Date.now() < start + i * 25);
    if (await hold(what + i)) got.push(i);
  }
  console.log(JSON.stringify(got));
  setInterval(() => {}, 1000); // what it got stays its own until the test ends it
`;

test('of processes that go for a name at the same instant one gets it, and it is free again when that is killed', async (t) => {
  const { hold } = await import(LOCK);
  const what = `test ${process.pid} `, start = Date.now() + 1500;
  const all = Array.from({ length: PROCESSES }, () => spawn(process.execPath,
    ['--no-warnings', '--input-type=module', '-e', RACER, LOCK, what, String(start)], { stdio: ['ignore', 'pipe', 'inherit'] }));
  t.after(() => { for (const p of all) p.kill('SIGKILL'); });
  const got = await Promise.all(all.map((p) => new Promise((ok, no) => {
    p.stdout.on('data', (d) => ok(JSON.parse(d)));
    p.on('exit', () => no(new Error('it ended early')));
  })));
  assert.deepEqual(got.flat().sort((a, b) => a - b), Array.from({ length: ROUNDS }, (_, i) => i));
  assert.equal(await hold(what + 0), null);
  await Promise.all(all.map((p) => new Promise((ok) => { p.on('exit', ok); p.kill('SIGKILL'); })));

  const letGo = await hold(what + 0);
  assert.ok(letGo);
  assert.equal(await hold(what + 0), null); // nor twice by one process
  letGo();
  const again = await hold(what + 0);
  assert.ok(again);
  again();
});

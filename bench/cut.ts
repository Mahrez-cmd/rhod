#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Is a save of two machines one moment? One sends numbers to the other as fast as they are answered. In every save the receiver must not
// have a number that the sender has not sent, nor the sender an answer to one that the receiver has not got. Opens a copy of each
// save and compares. Saves them in four ways, in turns:
//   rhod       as rhod record does: both paused, and resumed when both saves are ready
//   returned   as it did until 24 December: resumed as soon as virtax had answered both captures
//   broken     wrong on purpose: the first machine is resumed before the second is captured
//   not held   nothing is paused, and the second is captured when the first save is ready
// Usage: bench/cut.ts [SAVES] [--busy]   (50 of each way, with new machines after every 10; --busy: another capture of each machine just before, and every
//                                         processor thread at work)   adds to bench/results/cut.jsonl
//        bench/cut.ts report
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withCopy } from '../src/probe.ts';
import { all, capture } from '../src/recorder.ts';
import { pointsOf, type Save } from '../src/timeline.ts';
import { poolRoom, vx } from '../src/vx.ts';

const ROOT = join(import.meta.dirname, '..'), RAW = join(ROOT, 'bench/results/cut.jsonl');
const WAYS = { rhod: 'held until both saves are ready (`rhod record`)', returned: 'held until both captures are answered (before)', broken: 'first one resumed before the second is captured (wrong on purpose)', 'not held': 'nothing held, one after the other' };
type How = keyof typeof WAYS;
const split = (what: string) => execFileSync(join(ROOT, 'scripts/split-bank.sh'), [what], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, SPLIT: join(ROOT, 'bench/cut.js') } });

async function run(count: number, busy: boolean) {
  split('start');
  const state = fs.readFileSync(join(ROOT, 'run/split.env'), 'utf8');
  const ids = ['APP', 'DB'].map((k) => new RegExp(`^${k}=(.+)$`, 'm').exec(state)![1]), [app, db] = ids;
  const load = busy ? Array.from({ length: availableParallelism() }, () => spawn('sh', ['-c', 'while :; do :; done'], { stdio: 'ignore' })) : [];
  const stop = new AbortController().signal;
  try {
    await sleep(500);
    for (let i = 0; i < count * 4; i++) {
      // Removed saves give little back while their machine exists, and without room every machine of the cluster would wait.
      if (await poolRoom() < 8 * 1024 ** 3) throw new Error('stopping: less than 8 GB of storage is left above the reserve');
      const how = (Object.keys(WAYS) as How[])[i % 4], askedAt = Date.now(), name = `rhod-splitbank-${askedAt}`;
      const save: Save = { point: null, name, machine: app, askedAt, readyAt: null, status: 'ready' };
      const extra = busy ? await all(ids, async (id) => (await vx(['machine', 'capture', id, '--name', name + '-before', '--label', 'rhod=bench'])).id as string) : [];
      const one = async (id: string): Promise<string> => (await vx(['machine', 'capture', id, '--name', name, '--label', 'rhod=record'])).id;
      const ready = (p: string) => vx(['point', 'wait', p], 30_000);
      const pause = (id: string) => vx(['machine', 'pause', id, '--wait']), resume = (id: string) => vx(['machine', 'resume', id, '--wait']);
      const began = performance.now();
      let points: string[];
      if (how === 'rhod') { const c = await capture(ids, name); points = [c.point!, c.others![0].point]; }
      else if (how === 'returned') { await all(ids, pause); points = await all(ids, one); await all(ids, resume); }
      else if (how === 'broken') { await all(ids, pause); const first = await one(app); await ready(first); await resume(app); await resume(db); points = [first, await one(db)]; }
      else { const first = await one(app); await ready(first); points = [first, await one(db)]; }
      const heldMs = Math.round(performance.now() - began);
      await Promise.all([...points, ...extra].map(ready));
      Object.assign(save, { point: points[0], others: [{ machine: db, point: points[1] }] });
      const { sent, got, still } = JSON.parse((await withCopy(save, 8080, stop, false, (ask) => ask('/verify'))).text);
      // sent may be one more than in the save, never less.
      const line = { at: new Date(askedAt).toISOString(), how, busy, sent, got, still, ahead: got - sent, ok: still && got <= sent && sent - got <= 1, ...(how === 'not held' ? {} : { heldMs }) };
      fs.appendFileSync(RAW, JSON.stringify(line) + '\n');
      await Promise.all([...pointsOf(save), ...extra].map((p) => vx(['point', 'remove', p])));
    }
  } finally {
    for (const p of load) p.kill();
    split('remove');
  }
}

function report() {
  const lines = fs.readFileSync(RAW, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  console.log('| Both saved | Worker | One moment | Farthest apart | Held, median |\n| - | - | - | - | - |');
  for (const [how, name] of Object.entries(WAYS)) for (const busy of [false, true]) {
    const of = lines.filter((l) => l.how === how && l.busy === busy);
    if (!of.length) continue;
    const ms = of.map((l) => l.heldMs).sort((a, b) => a - b)[of.length >> 1];
    console.log(`| ${name} | ${busy ? 'busy' : 'quiet'} | ${of.filter((l) => l.ok).length} of ${of.length} | ${Math.max(...of.map((l) => Math.abs(l.ahead)))} | ${ms === undefined ? '-' : `${ms} ms`} |`);
  }
}

if (process.argv[2] === 'report') report();
else for (let left = Number(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 50); left > 0; left -= 10) await run(Math.min(left, 10), process.argv.includes('--busy'));

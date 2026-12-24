#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// What one would do without Rhod: reboot and look, then replay the whole log from the first request on and check after each.
// Rhod instead goes back to the last healthy save and replays from there. Both get the same recording of tinybank and the same log.
// Usage: bench/reboot.ts [ROUNDS]   (1, about 3 minutes each: 400, 1600 and 6400 transfers, with a new tinybank for each)
//        bench/reboot.ts report     from bench/results/reboot.jsonl
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { blame } from '../src/blame.ts';
import { withCopy } from '../src/probe.ts';
import { readRequests } from '../src/requests.ts';
import { readTimeline } from '../src/timeline.ts';
import { machineAddress, machineId } from '../src/vx.ts';

const ROOT = join(import.meta.dirname, '..'), RAW = join(ROOT, 'bench/results/reboot.jsonl'), RHOD = join(ROOT, 'bin/rhod.ts');
const SIZES = [400, 1600, 6400], RATE = 100;
const middle = (n: number[]) => { const s = n.toSorted((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
const timed = async <T>(work: () => Promise<T>) => { const began = performance.now(), got = await work(); return { got, ms: Math.round(performance.now() - began) }; };

async function round(count: number) {
  const env = { ...process.env };
  for (const k of ['MACHINE', 'DISK', 'NET']) delete env[k];
  for (const s of ['remove-app.sh', 'start-app.sh']) execFileSync(join(ROOT, 'scripts', s), { stdio: 'ignore', env });
  const url = `http://${await machineAddress(await machineId('tinybank'))}:8080`;
  const recorder = spawn(RHOD, ['record', '--machine', 'tinybank', '--every', '2s', '--keep', '50'], { stdio: 'ignore' });
  const stopped = new Promise((ok) => recorder.on('close', ok));
  // The bad request comes in the last tenth, as one does that is noticed soon after.
  const bug = Math.floor(count * (0.9 + Math.random() * 0.09));
  try {
    await sleep(1500);
    await new Promise<void>((ok, no) => spawn(join(ROOT, 'demo/load.ts'), ['--url', url, '--rate', String(RATE), '--count', String(count), '--bug-at', String(bug)], { stdio: 'ignore' })
      .on('close', (code) => code ? no(new Error('the load failed')) : ok()));
    await sleep(1500);
  } finally { recorder.kill('SIGINT'); await stopped; }

  const newest = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready').at(-1)!;
  const requests = readRequests(join(ROOT, 'run/requests.jsonl')), stop = new AbortController().signal;
  const rhod = await timed(async () => execFileSync(RHOD, ['blame'], { encoding: 'utf8' }));
  // The disks of the newest save, booted: what a reboot of the machine leaves.
  const look = await timed(() => withCopy(newest, 8080, stop, true, (ask) => ask('/verify')));
  const replay = await timed(() => blame({ good: newest, requests, path: '/verify', sendTo: '/transfer', port: 8080, stop, diskOnly: true }));
  const line = { at: new Date().toISOString(), transfers: count, bug,
    rhodFound: Number(/^Seq (\d+) broke/m.exec(rhod.got)?.[1] ?? 0), rhodMs: rhod.ms, rhodReplayed: Number(/Replayed (\d+)/.exec(rhod.got)?.[1] ?? 0),
    bugSeenAfterReboot: look.got.status !== 200, rebootFound: replay.got.culprit?.seq ?? 0, rebootMs: replay.ms, rebootReplayed: replay.got.replayed };
  fs.appendFileSync(RAW, JSON.stringify(line) + '\n');
  console.log(JSON.stringify(line));
}

function report() {
  const lines = fs.readFileSync(RAW, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  console.log('| Transfers in the log | Bug still there after a reboot | Reboot and replay all | Rhod |\n| - | - | - | - |');
  for (const n of SIZES) {
    const of = lines.filter((l) => l.transfers === n), s = (k: string) => `${(middle(of.map((l) => l[k])) / 1000).toFixed(1)} s`;
    const right = (k: string) => `${of.filter((l) => l[k] === l.bug).length} of ${of.length} right`;
    console.log(`| ${n} | ${of.filter((l) => l.bugSeenAfterReboot).length} of ${of.length} | ${s('rebootMs')}, ${right('rebootFound')} | ${s('rhodMs')}, ${right('rhodFound')} |`);
  }
}

if (process.argv[2] === 'report') report();
else for (let i = Number(process.argv[2] ?? 1); i > 0; i--) for (const n of SIZES) await round(n);

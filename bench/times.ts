#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Times what rhod does, on the running tinybank: 6 saves under load, 2 copies, a bisect and a blame.
// Usage: bench/times.ts          one run, about a minute; adds a line to bench/results/times.jsonl
//        bench/times.ts report [SINCE]   the runs so far, or since a time such as 2026-12-24T20:30 (UTC), as a table
// It resets tinybank and removes its earlier saves, as a new recording would.
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { close, open } from '../src/copies.ts';
import { readTimeline } from '../src/timeline.ts';
import { machineAddress, machineId, vx, worker } from '../src/vx.ts';

const ROOT = join(import.meta.dirname, '..');
const RAW = join(ROOT, 'bench/results/times.jsonl');
const RHOD = join(ROOT, 'bin/rhod.ts');
const SAVES = 6, TRANSFERS = 460; // 23 s of load, a save every 5 s
const middle = (n: number[]) => { const s = n.toSorted((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };

function report() {
  const runs = fs.readFileSync(RAW, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => !r.note && r.at >= (process.argv[3] ?? ''));
  const row = (name: string, n: number[], unit = 's', by = 1000) =>
    console.log(`| ${name} | ${(middle(n) / by).toFixed(2)} ${unit} | ${(Math.max(...n) / by).toFixed(2)} ${unit} | ${n.length} |`);
  console.log(`| ${runs.length} runs | median | worst | measured |\n| - | - | - | - |`);
  row('App frozen during a save', runs.flatMap((r) => r.freezeMs));
  row('Longest wait for an answer between saves', runs.flatMap((r) => r.quietMs));
  row('Save ready', runs.flatMap((r) => r.readyMs));
  row('Storage counted per save', runs.map((r) => r.poolPerSave), 'MB', 1e6);
  row('Copy open', runs.flatMap((r) => r.openMs));
  row('Copy open and answering', runs.flatMap((r) => r.answerMs));
  row(`Bisect over ${SAVES} saves`, runs.map((r) => r.bisectMs));
  row('Blame', runs.map((r) => r.blameMs));
  console.log(`\nRight request named: ${runs.filter((r) => r.right).length} of ${runs.length}`);
}

/** Asks the app over and over, on one connection; the times at which it answered. */
function watch(host: string) {
  const answers: number[] = [], agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let on = true;
  const done = (async () => {
    while (on) {
      await new Promise<void>((ok) => {
        http.get({ host, port: 8080, path: '/state', agent }, (r) => { r.resume(); r.on('end', () => { answers.push(Date.now()); ok(); }); }).on('error', () => ok());
      });
      await sleep(10);
    }
    agent.destroy();
  })();
  return { answers, stop: () => { on = false; return done; } };
}

/** The longest time without an answer that overlaps from..to. */
function longestGap(answers: number[], from: number, to: number): number {
  let longest = 0;
  for (let i = 1; i < answers.length; i++) {
    if (answers[i] > from && answers[i - 1] < to) longest = Math.max(longest, answers[i] - answers[i - 1]);
  }
  return longest;
}

/** The pool's free bytes, once they have stopped changing. */
async function poolFree(): Promise<number> {
  for (let before = -1, i = 0; ; i++) {
    const now = (await worker()).poolFree;
    if (now === before || i === 10) return now;
    before = now;
    await sleep(1000);
  }
}

const run = (args: string[]) => {
  const start = performance.now();
  const out = execFileSync(RHOD, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return { ms: Math.round(performance.now() - start), out };
};

async function measure() {
  const id = await machineId('tinybank');
  execFileSync(join(ROOT, 'scripts/reset-app.sh'), { stdio: 'ignore' });
  for (const p of (await vx(['point', 'list', '--label', 'rhod=record'])).points) {
    if (p.name.startsWith('rhod-tinybank-')) await vx(['point', 'remove', p.id]);
  }
  const host = await machineAddress(id), before = await poolFree();

  const watching = watch(host);
  const record = spawn(RHOD, ['record', '--machine', 'tinybank', '--every', '5s', '--keep', String(SAVES + 1)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const recorded = new Promise((ok) => record.on('close', ok));
  let saved = 0;
  record.stdout.on('data', (d) => { saved += String(d).split(' saved rhod-').length - 1; });
  const until = async (n: number) => { while (saved < n) { if (record.exitCode !== null) throw new Error('the recorder stopped'); await sleep(50); } };
  let load = '';
  try {
    await until(1);
    const loader = spawn(join(ROOT, 'demo/load.ts'), ['--count', String(TRANSFERS), '--url', `http://${host}:8080`], { stdio: ['ignore', 'pipe', 'inherit'] });
    loader.stdout.on('data', (d) => { load += d; });
    const code = await new Promise((ok) => loader.on('close', ok));
    if (code !== 0) throw new Error(`the load generator failed: ${load}`);
    await until(SAVES);
  } finally { record.kill('SIGINT'); await recorded; await watching.stop(); }

  const saves = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready');
  const used = before - await poolFree();
  const freezeMs = saves.map((s) => longestGap(watching.answers, s.askedAt, s.readyAt! + 200));
  const quietMs = saves.slice(1).map((s, i) => longestGap(watching.answers, saves[i].readyAt! + 1200, s.askedAt - 300));

  const openMs: number[] = [], answerMs: number[] = [];
  for (const save of [saves[0], saves.at(-1)!]) {
    const start = performance.now(), copy = await open(save, false);
    openMs.push(copy.startedInMs);
    try {
      for (;;) {
        const r = await fetch(`http://${copy.address}:8080/state`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
        if (r?.ok) break;
        if (performance.now() - start > 60_000) throw new Error(`${copy.name} does not answer`);
        await sleep(50);
      }
      answerMs.push(Math.round(performance.now() - start));
    } finally { await close(copy.id); }
  }
  const bisected = run(['bisect']), blamed = run(['blame']);
  const planted = /bug at seq (\d+)/.exec(load)?.[1], found = /^Seq (\d+) triggers/m.exec(blamed.out)?.[1];
  const result = {
    at: new Date().toISOString(), saves: saves.length, freezeMs, quietMs, readyMs: saves.map((s) => s.readyAt! - s.askedAt),
    poolPerSave: Math.round(used / saves.length), openMs, answerMs, bisectMs: bisected.ms,
    checks: bisected.out.match(/^save /gm)?.length, blameMs: blamed.ms, replayed: Number(/Replayed (\d+)/.exec(blamed.out)?.[1]),
    right: planted !== undefined && planted === found,
  };
  fs.appendFileSync(RAW, JSON.stringify(result) + '\n');
  console.log(JSON.stringify(result));
}

if (process.argv[2] === 'report') report();
else if (process.argv.length > 2) { console.log('usage: bench/times.ts [report [SINCE]]'); process.exitCode = 2; }
else await measure();

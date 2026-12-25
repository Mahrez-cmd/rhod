#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// What one would do without Rhod: reboot and look, then replay the whole log from the first request on and check after each.
// Rhod instead goes back to the last healthy save and replays from there. Both get the same recording of tinybank and the same log.
// Usage: bench/reboot.ts [ROUNDS]   (1, about 3 minutes each: 400, 1600 and 6400 transfers, with a new tinybank for each)
//        bench/reboot.ts report     from bench/results/reboot.jsonl
//        bench/reboot.ts dragonfly [ROUNDS] | dragonfly report
//          the same on the bug in Dragonfly, recorded through the proxy, with logs of about 1,000 and 4,000 requests (about 6 minutes a round), and with a second
//          plain way: halve the log, with a reboot for every try and one check at its end. Raw: bench/results/reboot-dragonfly.jsonl
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { blame } from '../src/blame.ts';
import { close, open } from '../src/copies.ts';
import { withCopy } from '../src/probe.ts';
import { readRequests, type LoggedRequest } from '../src/requests.ts';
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
    rhodFound: Number(/^Seq (\d+) triggers/m.exec(rhod.got)?.[1] ?? 0), rhodMs: rhod.ms, rhodReplayed: Number(/Replayed (\d+)/.exec(rhod.got)?.[1] ?? 0),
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

const RAW_DF = join(ROOT, 'bench/results/reboot-dragonfly.jsonl'), QUEUE = [330, 1320], CHECK = `$ ${join(ROOT, 'demo/lag-check.sh')}`;

async function dragonfly(count: number) {
  const script = (...args: string[]) => execFileSync(join(ROOT, 'scripts/redis-queue.sh'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  script('start', 'alone');
  try {
    const recorder = spawn(RHOD, ['record', '--machine', 'redisqueue', '--every', '1s', '--keep', '50', '--proxy', '8083', '--port', '6379'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const stopped = new Promise((ok) => recorder.on('close', ok));
    let sentBug = 0;
    try {
      await new Promise<void>((ok, no) => { recorder.stdout!.on('data', (d) => { if (`${d}`.includes(' saved rhod-')) ok(); }); recorder.on('close', () => no(new Error('the recorder ended'))); });
      const load = spawn(join(ROOT, 'demo/plain-load.ts'), ['--url', 'http://127.0.0.1:8083', '--count', String(count), '--bug-at', String(Math.floor(count * (0.9 + Math.random() * 0.09)))], { stdio: ['ignore', 'pipe', 'ignore'] });
      let said = '';
      load.stdout!.on('data', (d) => { said += d; });
      if (await new Promise((ok) => load.on('close', ok))) throw new Error('the load failed');
      sentBug = Number(/^bug (\d+)/m.exec(said)![1]);
      await sleep(1200);
    } finally { recorder.kill('SIGINT'); await stopped; }

    const newest = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready').at(-1)!, stop = new AbortController().signal;
    // This recording only, and all of it: Dragonfly was new when it began.
    const first = readTimeline(join(ROOT, 'run/timeline.json'))[0].holds!, all = readRequests(join(ROOT, 'run/recorded.jsonl')).filter((q) => q.seq > first && q.sent!.method === 'POST');
    const isTrim = (q: LoggedRequest) => Buffer.from(q.sent!.raw!, 'base64').toString().startsWith('["XTRIM"'), bug = all.find((q) => q.sentAt >= sentBug && isTrim(q))!.seq;
    const where = { path: CHECK, sendTo: '', port: 6379, stop };
    const rhod = await timed(async () => execFileSync(RHOD, ['blame', '--port', '6379', '--check', CHECK.slice(2)], { encoding: 'utf8' }));
    const look = await timed(() => withCopy(newest, 6379, stop, true, (ask) => ask(CHECK)));
    const replay = await timed(() => blame({ good: newest, requests: all, ...where, diskOnly: true }));
    let reboots = 0;
    const halve = await timed(async () => {
      // Over one connection that is kept: a new one for each request, in a dozen replays of this log, runs the computer out of ports.
      const fails = async (n: number) => {
        reboots++;
        const copy = await open(newest, false, stop, true), agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        try {
          const send = (method: string, path: string, body?: Buffer) => new Promise<number>((ok, no) => {
            http.request({ host: copy.address!, port: 6379, method, path, agent, timeout: 10_000, headers: body && { 'content-length': body.length } }, (a) => a.resume().on('end', () => ok(a.statusCode!)).on('error', no))
              .on('timeout', function () { this.destroy(new Error('no answer in 10 s')); }).on('error', no).end(body);
          });
          for (const until = Date.now() + 20_000; ;) { try { await send('GET', '/'); break; } catch (e) { if (Date.now() > until) throw e; await sleep(50); } }
          for (const q of all.slice(0, n)) {
            const got = await send('POST', q.sent!.url, Buffer.from(q.sent!.raw!, 'base64'));
            if (got !== q.status) throw new Error(`request ${q.seq}: ${got} instead of ${q.status}`);
          }
          const { status } = spawnSync(CHECK.slice(2), { env: { ...process.env, RHOD_URL: `http://${copy.address}:6379` }, stdio: 'ignore' });
          if (status !== 0 && status !== 1) throw new Error(`the check ended with ${status}`);
          return status === 1;
        } finally { agent.destroy(); await close(copy.id); }
      };
      if (!await fails(all.length)) return 0;
      let good = 0, bad = all.length;
      while (bad - good > 1) { const n = (good + bad) >> 1; if (await fails(n)) bad = n; else good = n; }
      return all[bad - 1].seq;
    });
    const line = { at: new Date().toISOString(), mains: fs.readFileSync('/sys/class/power_supply/AC/online', 'utf8').trim() === '1', queue: count, requests: all.length, bug, bugNumber: all.findIndex((q) => q.seq === bug) + 1,
      rhodFound: Number(/^Request (\d+) triggers/m.exec(rhod.got)?.[1] ?? 0), rhodMs: rhod.ms, bugSeenAfterReboot: look.got.status !== 200, lookMs: look.ms,
      rebootFound: replay.got.culprit?.seq ?? 0, rebootMs: replay.ms, halveFound: halve.got, halveMs: halve.ms, reboots };
    fs.appendFileSync(RAW_DF, JSON.stringify(line) + '\n');
    console.log(JSON.stringify(line));
  } finally { script('remove'); }
}

function reportDragonfly() {
  const lines = fs.readFileSync(RAW_DF, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  console.log('| Requests in the log, median | Bug still there after a reboot | Reboot, replay all with a check after each | Reboot and halve | Rhod |\n| - | - | - | - | - |');
  for (const n of QUEUE) {
    const of = lines.filter((l) => l.queue === n), cell = (way: string) => `${(middle(of.map((l) => l[`${way}Ms`])) / 1000).toFixed(1)} s, ${of.filter((l) => l[`${way}Found`] === l.bug).length} of ${of.length} right`;
    if (of.length) console.log(`| ${middle(of.map((l) => l.requests))} | ${of.filter((l) => l.bugSeenAfterReboot).length} of ${of.length} | ${cell('reboot')} | ${cell('halve')} | ${cell('rhod')} |`);
  }
}

const [what, more] = process.argv.slice(2);
if (what === 'report') report();
else if (what === 'dragonfly' && more === 'report') reportDragonfly();
else if (what === 'dragonfly') for (let i = Number(more ?? 1); i > 0; i--) for (const n of QUEUE) await dragonfly(n);
else for (let i = Number(what ?? 1); i > 0; i--) for (const n of SIZES) await round(n);

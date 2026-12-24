#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Do two machines agree in a save that is taken while they are busy? Sends the bank on two machines transfers as fast as it
// answers, and saves both 40 times, in turns: held while they are captured, as Rhod does; with the two captures asked for at
// once and nothing held; with one capture after the other; and with the second only when the first save is ready. Then opens a copy of every save and asks it whether the app and the database agree.
// Usage: bench/together.ts [ROUNDS]   (1, about 2 minutes each, with new machines)   adds to bench/results/together.jsonl
//        bench/together.ts report
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withCopy } from '../src/probe.ts';
import { all, capture } from '../src/recorder.ts';
import { pointsOf, type Save } from '../src/timeline.ts';
import { machineAddress, vx } from '../src/vx.ts';

const ROOT = join(import.meta.dirname, '..'), RAW = join(ROOT, 'bench/results/together.jsonl');
const SAVES = 40;
const WAYS = { held: "Rhod's, both held", 'at once': 'two captures at once, nothing held', 'in turn': 'one capture right after the other', 'when ready': 'the second capture once the first save is ready' };
type How = keyof typeof WAYS;
const split = (what: string) => execFileSync(join(ROOT, 'scripts/split-bank.sh'), [what], { stdio: 'ignore' });
const middle = (n: number[]) => n.toSorted((a, b) => a - b)[n.length >> 1];

function load(host: string) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let on = true, sent = 0, failed = 0;
  const post = (body: unknown) => new Promise<void>((ok) => {
    http.request({ host, port: 8080, path: '/transfer', method: 'POST', agent }, (r) => { r.resume(); if (r.statusCode! >= 500) failed++; r.on('end', ok); })
      .on('error', () => { failed++; ok(); }).end(JSON.stringify(body));
  });
  const pick = (n: number) => Math.floor(Math.random() * n);
  const began = performance.now();
  const done = (async () => {
    while (on) {
      const from = pick(10), to = (from + 1 + pick(9)) % 10;
      await post({ seq: ++sent, from, to, amount: 1 + pick(100) }); // never the 137 of the planted bug
    }
    agent.destroy();
    return { sent, failed, perSecond: Math.round(sent / (performance.now() - began) * 1000) };
  })();
  return () => { on = false; return done; };
}

async function round() {
  split('start');
  const ids = ['APP', 'DB'].map((k) => new RegExp(`^${k}=(.+)$`, 'm').exec(fs.readFileSync(join(ROOT, 'run/split.env'), 'utf8'))![1]);
  const stopLoad = load(await machineAddress(ids[0]));
  const saves: (Save & { how: How })[] = [];
  try {
    await sleep(1000);
    for (let i = 0; i < SAVES; i++) {
      const how = (Object.keys(WAYS) as How[])[i % 4], askedAt = Date.now(), name = `rhod-splitbank-${askedAt}`;
      const save = { point: null, name, machine: ids[0], askedAt, readyAt: null, status: 'ready' as const, how };
      const began = performance.now();
      const one = async (id: string): Promise<string> => (await vx(['machine', 'capture', id, '--name', name, '--label', 'rhod=record'])).id;
      Object.assign(save, how === 'held' ? await capture(ids, name) : await (how === 'at once' ? all(ids, one) : one(ids[0]).then(async (point) => {
        if (how === 'when ready') await vx(['point', 'wait', point], 30_000);
        return [point, await one(ids[1])];
      }))
        .then(([point, other]) => ({ point, others: [{ machine: ids[1], point: other }], spreadMs: Math.round(performance.now() - began) })));
      await Promise.all(pointsOf(save).map((p) => vx(['point', 'wait', p], 30_000)));
      saves.push(save);
      await sleep(500);
    }
  } finally {
    const loaded = await stopLoad();
    console.log(`${loaded.sent} transfers, ${loaded.perSecond} a second, ${loaded.failed} failed`);
    for (const save of saves) {
      const answer = await withCopy(save, 8080, new AbortController().signal, false, (ask) => ask('/verify'));
      const { app, database } = JSON.parse(answer.text);
      const line = { at: new Date(save.askedAt).toISOString(), how: save.how, agree: answer.status === 200, accountsApart: app.filter((n: number, i: number) => n !== database[i]).length,
        spreadMs: save.spreadMs, heldMs: save.heldMs, ...loaded };
      fs.appendFileSync(RAW, JSON.stringify(line) + '\n');
      console.log(JSON.stringify(line));
    }
    split('remove');
  }
}

function report() {
  const lines = fs.readFileSync(RAW, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  console.log('| Save | Machines agree in the copy | Held, median | worst |\n| - | - | - | - |');
  for (const [how, name] of Object.entries(WAYS)) {
    const of = lines.filter((l) => l.how === how), ms = of.map((l) => l.heldMs);
    console.log(`| ${name} | ${of.filter((l) => l.agree).length} of ${of.length} | ${how === 'held' ? `${middle(ms)} ms | ${Math.max(...ms)} ms` : '- | -'} |`);
  }
  const rates = [...new Set(lines.map((l) => l.perSecond))];
  console.log(`\nLoad: ${Math.min(...rates)} to ${Math.max(...rates)} transfers a second.`);
}

if (process.argv[2] === 'report') report();
else for (let i = Number(process.argv[2] ?? 1); i > 0; i--) await round();

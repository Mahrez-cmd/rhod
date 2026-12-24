#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Ordinary clients of a Dragonfly, over its HTTP interface: no numbers in their requests, and several at once. One adds jobs to a queue,
// reads them and trims old ones, 40 requests a second, until its reader stops; the first trim after that takes jobs nobody has read, and
// Dragonfly 2.2.1 counts wrong from then on. Four others count visits meanwhile. Prints when it sent that trim.
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: { url: { type: 'string' }, count: { type: 'string', default: '400' }, 'bug-at': { type: 'string' } } });
const count = Number(v.count), bugAt = Number(v['bug-at'] ?? 150 + Math.floor(Math.random() * 150));
if (!v.url || !(bugAt >= 40 && bugAt <= count)) { console.error('usage: demo/plain-load.ts --url URL [--count 400] [--bug-at N, from 40]'); process.exit(2); }

async function send(...command: string[]) {
  const r = await fetch(v.url + '/api', { method: 'POST', body: JSON.stringify(command), signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  if (r.status !== 200 || !('result' in JSON.parse(text))) throw new Error(`${command.join(' ')}: ${r.status} ${text}`);
}
// The interface takes XREADGROUP only from a script.
const read = ['EVAL', "return redis.call('XREADGROUP','GROUP','workers','w','COUNT','10','STREAMS',KEYS[1],'>')", '1', 'jobs'];
await send('XGROUP', 'CREATE', 'jobs', 'workers', '0', 'MKSTREAM');
let on = true, visits = 0;
const visitors = Array.from({ length: 4 }, async () => { while (on) { await send('INCR', 'visits'); visits++; await sleep(20 + Math.random() * 40); } });
const start = performance.now();
for (let n = 1; n <= count; n++) {
  await sleep(Math.max(0, start + n * 25 - performance.now()));
  const stopped = n >= bugAt - 15; // so 15 jobs are waiting at the bug, and the trim leaves 10
  if (n === bugAt) console.log(`bug ${Date.now()}`);
  if (n === bugAt || (n % 20 === 0 && !stopped)) await send('XTRIM', 'jobs', 'MAXLEN', '10');
  else if (n % 2 || stopped) await send('XADD', 'jobs', '*', 'job', String(n));
  else await send(...read);
}
on = false;
await Promise.all(visitors);
console.log(`done: ${count} for the queue, ${visits} visits`);

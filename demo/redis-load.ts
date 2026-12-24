#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Sends jobs to the Redis queue of demo/redis-queue.js, as Redis commands with a seq, and logs them like demo/load.ts.
// A worker reads the jobs as they come, and old ones are trimmed. Once the worker falls behind: four jobs come in, all but
// the newest are trimmed, and it reads that one, at seq --bug-at. Redis 7.2.8 counts wrong from then on.
// With --stall the worker stops instead: 15 jobs come in, and the usual trim at --bug-at takes 5 to 7 that nobody has read.
// Dragonfly 2.2.1 counts wrong from then on.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: {
  url: { type: 'string' }, rate: { type: 'string', default: '20' }, count: { type: 'string', default: '200' }, 'bug-at': { type: 'string' }, stall: { type: 'boolean' },
  log: { type: 'string', default: join(import.meta.dirname, '../run/requests.jsonl') },
} });
const rate = Number(v.rate), count = Number(v.count);
const bugAt = Number(v['bug-at'] ?? Math.floor(count / 3) + 1 + Math.floor(Math.random() * count / 3));
if (!v.url || !(rate > 0) || !Number.isInteger(count) || !(bugAt === 0 || (bugAt >= (v.stall ? 16 : 6) && bugAt <= count))) {
  console.error('usage: demo/redis-load.ts --url URL [--rate 20] [--count 200] [--stall] [--bug-at SEQ, from 6, or 16 with --stall; 0 for never] [--log FILE]'); process.exit(2);
}

const add = (seq: number) => ['XADD', 'jobs', `${seq}-0`, 'job', `${seq}`];
const read = ['XREADGROUP', 'GROUP', 'workers', 'worker-1', 'COUNT', '10', 'STREAMS', 'jobs', '>'];
const trim = (keep: number) => ['XTRIM', 'jobs', 'MAXLEN', `${keep}`];
function command(seq: number): string[] {
  const before = bugAt - seq;
  if (bugAt && v.stall && before <= 15) return before === 0 ? trim(10) : add(seq);
  if (before === 0) return read;
  if (before === 1) return trim(1);
  if (before > 1 && before <= 5) return add(seq);
  return seq % 20 === 0 ? trim(10) : seq % 2 ? add(seq) : read;
}

fs.mkdirSync(dirname(v.log), { recursive: true });
if (fs.existsSync(v.log)) fs.renameSync(v.log, v.log + '.previous');
const out = fs.openSync(v.log, 'w');
console.log(`sending ${count} commands at ${rate} per second; bug at seq ${bugAt || 'none'}`);
const start = performance.now();
let refused = 0;
for (let seq = 1; seq <= count; seq++) {
  await sleep(Math.max(0, start + (seq - 1) * 1000 / rate - performance.now()));
  const body = { seq, command: command(seq) }, sentAt = Date.now();
  const r = await fetch(v.url + '/do', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  await r.arrayBuffer();
  fs.writeSync(out, JSON.stringify({ seq, sentAt, body, status: r.status }) + '\n');
  if (r.status !== 200) refused++;
}
console.log(`done: ${count} sent, ${refused} refused`);
if (refused) process.exit(1);

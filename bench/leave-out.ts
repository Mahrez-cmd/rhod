#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Does the comparison of rhod blame --state notice when one request is missing? Leaves out every request of the last recording of a Dragonfly in its
// turn, each on a copy of its own, and compares the end with what the next save holds. One that is not noticed made no difference to that end.
// Adds a line to bench/results/leave-out.jsonl. Usage: bench/leave-out.ts
import * as fs from 'node:fs';
import { join } from 'node:path';
import { copiesThatFit } from '../src/copies.ts';
import { withCopy } from '../src/probe.ts';
import { requestsBetween, type LoggedRequest } from '../src/requests.ts';
import { readTimeline, type Save } from '../src/timeline.ts';

const ROOT = join(import.meta.dirname, '..'), stop = new AbortController().signal, STATE = `$ ${join(ROOT, 'demo/dragonfly-state.sh')}`;
const saves = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready');
const state = (save: Save, some: LoggedRequest[]) => withCopy(save, 6379, stop, false, async (ask, _, send) => {
  for (const r of some) await send(r, '');
  const { status, text } = await ask(STATE);
  if (status !== 200 || !text) throw new Error(`no state: ${text}`);
  return text;
});
const command = (r: LoggedRequest) => { const c = JSON.parse(Buffer.from(r.sent!.raw!, 'base64').toString()); return c[0] === 'EVAL' ? 'XREADGROUP' : String(c[0]); };
const count: Record<string, { left_out: number; noticed: number }> = {}, unnoticed: { command: string; next: string[] }[] = [];
let pairs = 0, whole = 0;
for (let i = 0; i + 1 < saves.length; i++) {
  const requests = requestsBetween(join(ROOT, 'run/recorded.jsonl'), saves[i], saves[i + 1]);
  if (!requests.length) continue;
  const real = await state(saves[i + 1], []);
  pairs++;
  if (await state(saves[i], requests) === real) whole++; else continue;
  const ways = await copiesThatFit(saves[i], 6);
  let k = 0;
  await Promise.all(Array.from({ length: ways }, async () => {
    for (let n; (n = k++) < requests.length; ) {
      const c = command(requests[n]), seen = await state(saves[i], requests.filter((_, j) => j !== n)) !== real;
      count[c] ??= { left_out: 0, noticed: 0 }; count[c].left_out++;
      if (seen) count[c].noticed++; else unnoticed.push({ command: c, next: requests.slice(n + 1).map(command).filter((x) => x !== 'INCR').slice(0, 30) });
    }
  }));
}
const line = JSON.stringify({ at: new Date().toISOString(), pairs, whole, count, unnoticed });
fs.appendFileSync(join(ROOT, 'bench/results/leave-out.jsonl'), line + '\n');
console.log(JSON.stringify({ pairs, whole, count, unnoticed: unnoticed.map((u) => `${u.command}, then ${u.next.includes(u.command) ? `another ${u.command}` : 'no other'}`) }, null, 1));

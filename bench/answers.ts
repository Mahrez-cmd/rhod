#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// For test/live/answers.sh, on the last recording of a Dragonfly: between every two saves that follow each other, do three copies give the answers that
// the real one gave? And is it noticed when a counting request (INCR) is left out that is not the last of them? Prints counts, as JSON.
import { join } from 'node:path';
import { compare, type Said } from '../src/answers.ts';
import { copiesThatFit } from '../src/copies.ts';
import { inTurns, withCopy } from '../src/probe.ts';
import { requestsBetween, type LoggedRequest } from '../src/requests.ts';
import { readTimeline, type Save } from '../src/timeline.ts';

const ROOT = join(import.meta.dirname, '..'), stop = new AbortController().signal;
const saves = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready');
const isCount = (r: LoggedRequest) => Buffer.from(r.sent!.raw!, 'base64').toString() === '["INCR","visits"]';
/** Its answers, with null for the one that was left out. */
const answers = (save: Save, requests: LoggedRequest[], without?: LoggedRequest) => withCopy(save, 6379, stop, false, async (_, __, send) => {
  const said: Said[] = [];
  for (const r of requests) said.push(r === without ? null : (await send(r, '')).said ?? null);
  return said;
});
const total = { pairs: 0, of: 0, same: 0, renamed: 0, unsteady: 0, other: 0, left_out: 0, noticed: 0, examples: [] as unknown[] };
for (let i = 0; i + 1 < saves.length; i++) {
  const requests = requestsBetween(join(ROOT, 'run/recorded.jsonl'), saves[i], saves[i + 1]), counts = requests.filter(isCount).slice(0, -1);
  if (!requests.length) continue;
  const without = counts[Math.floor(Math.random() * counts.length)];
  const jobs = [undefined, undefined, undefined, ...(without ? [without, without] : [])];
  const said = await inTurns(jobs, () => copiesThatFit(saves[i], 5), (w) => answers(saves[i], requests, w));
  const whole = compare(requests, said.slice(0, 3));
  total.pairs++;
  for (const k of ['of', 'same', 'renamed', 'unsteady'] as const) total[k] += whole[k];
  total.other += whole.other.length;
  total.examples.push(...whole.other.slice(0, 2).map((o) => [o.request.seq, o.request.body, o.real, o.copy]));
  if (without) { total.left_out++; if (compare(requests, said.slice(3)).other.length) total.noticed++; }
}
console.log(JSON.stringify(total));

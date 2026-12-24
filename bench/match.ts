#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// For test/live/matched.sh, on the last recording of a Dragonfly: between every two saves that follow each other, does a replay of what was recorded
// end in what the later one holds? And does the comparison notice a replay without one of the requests that add something, chosen by chance? (A read or
// a trim can be made good by the next one, and then the end is the same: see bench/leave-out.ts.) Prints counts, as JSON.
import { join } from 'node:path';
import { copiesThatFit } from '../src/copies.ts';
import { match } from '../src/match.ts';
import { requestsBetween } from '../src/requests.ts';
import { readTimeline } from '../src/timeline.ts';

const ROOT = join(import.meta.dirname, '..'), stop = new AbortController().signal;
const saves = readTimeline(join(ROOT, 'run/timeline.json')).filter((s) => s.status === 'ready');
const total = { pairs: 0, same: 0, replays: 0, requests: 0, spoiled: 0, noticed: 0, wrong: [] as number[] };
for (let i = 0; i + 1 < saves.length; i++) {
  const requests = requestsBetween(join(ROOT, 'run/recorded.jsonl'), saves[i], saves[i + 1]);
  if (!requests.length) continue;
  const of = (some: typeof requests) => match({ good: saves[i], bad: saves[i + 1], requests: some, state: `$ ${join(ROOT, 'demo/dragonfly-state.sh')}`, sendTo: '', port: 6379, stop, room: (s) => copiesThatFit(s, 5) });
  const m = await of(requests), adds = requests.filter((r) => /^\["(INCR|XADD|APPEND)"/.test(Buffer.from(r.sent!.raw!, 'base64').toString()));
  const without = adds[Math.floor(Math.random() * adds.length)];
  total.pairs++; total.requests += requests.length; total.same += m.same; total.replays += m.of;
  if (m.same < m.of) { total.wrong.push(i + 1); continue; } // a spoiled one would show nothing more
  const s = await of(requests.filter((r) => r !== without));
  total.spoiled += s.of; total.noticed += s.of - s.same;
}
console.log(JSON.stringify(total));

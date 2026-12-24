// Feasibility of A and B together: from a recording made through the proxy, does the failure depend on the request that blame names,
// and which earlier ones does it need? Every answer comes from a copy of its own.
const R = process.env.HOME + '/rhod/src/';
const { withCopy } = await import(R + 'probe.ts');
const { requestsBetween } = await import(R + 'requests.ts');
const { readTimeline } = await import(R + 'timeline.ts');
const fs = await import('node:fs');
const RUN = process.env.HOME + '/rhod/run/', CHECK = '$ ' + process.env.HOME + '/rhod/demo/lag-check.sh';
const saves = readTimeline(RUN + 'timeline.json'), blamed = JSON.parse(fs.readFileSync(RUN + 'blame.json', 'utf8'));
let good = saves.find((s: any) => s.point === blamed.good); const bad = saves.find((s: any) => s.point === blamed.bad);
let all = requestsBetween(RUN + 'recorded.jsonl', good, bad), at = all.findIndex((r: any) => r.seq === blamed.request.seq);
const trigger = all[at], stop = new AbortController().signal;
let copies = 0;
const began = performance.now();
const show = (r: any) => `${r.seq} ${JSON.stringify(r.body.body)}`;

/** Does a fresh copy fail after these requests? */
const fails = (requests: any[]): Promise<boolean> => { copies++; return withCopy(good, 6379, stop, false, async (ask: any, _: any, send: any) => {
  for (const r of requests) await send(r, '');
  return (await ask(CHECK)).status !== 200;
}); };
const times = async (n: number, requests: any[]) => { let k = 0; for (let i = 0; i < n; i++) if (await fails(requests)) k++; return `${k} of ${n}`; };
const since = () => `${((performance.now() - began) / 1000).toFixed(0)} s, ${copies} copies`;

while (await fails([trigger])) {
  console.log(`save ${saves.indexOf(good) + 1}: the trigger alone is enough, so what it needs is in the save already; one save earlier`);
  good = saves[saves.indexOf(good) - 1]; if (!good) throw new Error('no earlier save');
}
console.log(`save ${saves.indexOf(good) + 1}: the trigger alone does no harm`);
all = requestsBetween(RUN + 'recorded.jsonl', good, bad); at = all.findIndex((r: any) => r.seq === trigger.seq);
const before = all.slice(0, at);
console.log(`trigger: ${show(trigger)}; ${before.length} requests before it since the save`);
console.log(`fails with all and the trigger: ${await times(5, [...before, trigger])}`);
console.log(`fails with all but the trigger: ${await times(5, before)}`);
console.log(`fails with the trigger alone:   ${await times(5, [trigger])}   (${since()})`);

// Delta debugging: drops ever smaller parts of what came before, as long as the trigger still fails after the rest.
let need = before;
for (let parts = 2; need.length;) {
  const size = Math.ceil(need.length / parts);
  let smaller: any[] | null = null;
  for (let i = 0; i < need.length && !smaller; i += size) {
    const rest = [...need.slice(0, i), ...need.slice(i + size)];
    if (await fails([...rest, trigger])) smaller = rest;
  }
  if (smaller) { need = smaller; parts = Math.max(2, parts - 1); }
  else if (size === 1) break;
  else parts = Math.min(need.length, parts * 2);
}
console.log(`\nsmallest set found, ${need.length} of ${before.length} (${since()}):`);
for (const r of need) console.log('  ' + show(r));
console.log(`fails with these and the trigger: ${await times(5, [...need, trigger])}`);
console.log(`fails with these but no trigger:  ${await times(5, need)}`);
for (const r of need.slice(0, 4)) console.log(`fails without ${r.seq}: ${await times(3, [...need.filter((x) => x !== r), trigger])}`);
console.log(`done: ${since()}`);

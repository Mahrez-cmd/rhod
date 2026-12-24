#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// For plain.sh: sends a copy of save FROM all that was recorded until save TO, and prints the visits it then has.
import { join } from 'node:path';
import { withCopy } from '../../src/probe.ts';
import { requestsBetween, type LoggedRequest } from '../../src/requests.ts';
import { readTimeline } from '../../src/timeline.ts';

const RUN = join(import.meta.dirname, '../../run'), [from, to] = process.argv.slice(2).map((n) => readTimeline(join(RUN, 'timeline.json'))[Number(n) - 1]);
const get = { seq: 0, sentAt: 0, body: null, sent: { seq: 0, sentAt: 0, method: 'POST', url: '/api', headers: {}, raw: Buffer.from('["GET","visits"]').toString('base64') } } as LoggedRequest;
await withCopy(from, 6379, new AbortController().signal, false, async (_, __, send) => {
  for (const r of requestsBetween(join(RUN, 'recorded.jsonl'), from, to)) await send(r, '');
  console.log(JSON.parse((await send(get, '')).text).result);
});

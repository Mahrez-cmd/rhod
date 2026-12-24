#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Clients that race: each adds its own mark to the end of the same value, as fast as it gets answers. What the value is in the end depends on the
// order in which Dragonfly took them, which the recorder can only guess from the order in which they came.
// Usage: demo/racing-load.ts URL [CLIENTS] [SECONDS] [PAUSE_MS]
import { setTimeout as sleep } from 'node:timers/promises';
const [url, clients = '5', seconds = '10', pause = '0'] = process.argv.slice(2), until = Date.now() + Number(seconds) * 1000;
let sent = 0;
await Promise.all(Array.from({ length: Number(clients) }, async (_, c) => {
  while (Date.now() < until) {
    const r = await fetch(url + '/api', { method: 'POST', body: JSON.stringify(['APPEND', 'race', String.fromCharCode(97 + c)]) });
    if (r.status !== 200) throw new Error(`${r.status} ${await r.text()}`);
    await r.text(); sent++;
    if (pause !== '0') await sleep(Math.random() * 2 * Number(pause));
  }
}));
console.log(`done: ${sent}`);

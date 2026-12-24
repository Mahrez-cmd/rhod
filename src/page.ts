// The timeline page: the saves as dots, how the search narrowed down, and a copy of any save at a click.
import * as fs from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { close, open } from './copies.ts';
import { explain } from './probe.ts';
import { blameFile, foundFile, readJson, readTimeline, type Blamed, type Found } from './timeline.ts';

/** What the page shows, from the files that record, bisect and blame wrote. */
export function pageData(timeline: string) {
  const all = readTimeline(timeline);
  const row = (point: string | undefined) => all.findIndex((s) => s.point !== null && s.point === point) + 1; // 0: none
  const saves = all.map((s, i) => ({ n: i + 1, point: s.point, at: s.askedAt, ready: s.status === 'ready', error: s.error }));
  let found = readJson<Found>(foundFile(timeline));
  if (found?.checks?.some((c) => !row(c.point))) found = null; // of an earlier recording
  const steps = (found?.checks ?? []).map((c) => ({ save: row(c.point), healthy: c.healthy }));
  const good = row(found?.good), bad = row(found?.bad);
  const blamed = readJson<Blamed>(blameFile(timeline));
  const same = blamed && good && blamed.good === found!.good && blamed.bad === found!.bad;
  const blame = same ? blamed.request && { ...blamed.request, verified: blamed.verified } : null, matched = same ? blamed.matched : undefined, unsure = same ? blamed.unsure : undefined, answers = same ? blamed.answers : undefined;
  const machine = /^rhod-(.+)-\d+$/.exec(all[0]?.name ?? '')?.[1] ?? 'the machine';
  return { machine, saves, steps, every: found?.all ?? false, good, bad, blame, matched, answers, unsure };
}

function html(timeline: string, live: boolean): string {
  const data = JSON.stringify(pageData(timeline)).replaceAll('<', '\\u003c');
  return fs.readFileSync(join(import.meta.dirname, 'page.html'), 'utf8').replace('LIVE;', () => `${live};`).replace('>DATA<', () => `>${data}<`);
}

/** A file that shows the run without rhod or a cluster. */
export function savePage(timeline: string, file: string) { fs.writeFileSync(file, html(timeline, false)); }

export async function servePage(timeline: string, port: number, stop: AbortSignal) {
  const mine = new Set<string>(); // copies opened from the page, removed when it stops
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, type: string, body: string) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
    };
    const json = (status: number, body: unknown) => reply(status, 'application/json', JSON.stringify(body));
    // Other web pages open in the same browser must not be able to use this one: they cannot send
    // this header, and a name of theirs that points here is not one of these.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? '')) return json(403, { error: 'wrong host' });
    try {
      const route = `${req.method} ${req.url}`;
      if (route === 'GET /') return reply(200, 'text/html; charset=utf-8', html(timeline, true));
      if (route === 'GET /data') return json(200, pageData(timeline));
      if (route !== 'POST /open' && route !== 'POST /close') return json(404, { error: 'not found' });
      if (req.headers['x-rhod'] !== 'page') return json(403, { error: 'only the page itself can do this' });
      let text = '';
      for await (const d of req) if ((text += d).length > 1000) return req.destroy();
      const asked = JSON.parse(text);
      if (route === 'POST /close') {
        if (typeof asked.name !== 'string') return json(400, { error: 'which copy?' });
        const closed = await close(asked.name);
        mine.delete(asked.name);
        return json(200, closed);
      }
      const save = readTimeline(timeline).find((s) => s.status === 'ready' && s.point === asked.point);
      if (!save) return json(404, { error: 'this save is gone' });
      const copy = await open(save, false);
      mine.add(copy.name);
      return json(200, copy);
    } catch (e) { json(500, { error: (explain(e) as Error).message }); }
  });
  await new Promise<void>((ok, no) => {
    server.once('error', (e: NodeJS.ErrnoException) => no(e.code === 'EADDRINUSE' ? new Error(`port ${port} is in use; give another one to --port`) : e));
    server.listen(port, '127.0.0.1', ok);
  });
  console.log(`The timeline is at http://127.0.0.1:${port}; Ctrl-C to stop`);
  if (!stop.aborted) await new Promise((ok) => stop.addEventListener('abort', ok));
  server.closeIdleConnections();
  await new Promise((ok) => server.close(ok)); // a copy that is being opened is finished first
  for (const name of mine) {
    await close(name).then(() => console.log(`closed ${name}`), (e) => console.error(`could not close ${name}: ${(e as Error).message}`));
  }
}

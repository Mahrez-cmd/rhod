// A small HTTP proxy in front of the app. It writes down every request, reports the status of every answer, and can hold
// requests back for a moment, so that a save has a clear place between them.
import * as http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { keeper } from './answers.ts';
import type { Journal } from './journal.ts';

const BODY_LIMIT = 10e6;    // bytes; a bigger one is passed on, but not kept
const PATIENCE_MS = 1000;   // a save waits no longer than this for a request that is being answered

export type ProxyOptions = {
  listen: number; // port on this computer
  host: string;   // where the app is
  port: number;
  journal: Journal;
  onAnswer: (request: string, status: number | null) => void; // request: "GET /verify", without the query; null: no answer
};
export type Proxy = {
  /** Lets no request in, waits for the answers of those that are, and resolves to the number of the last one, and of those that
   *  went on for too long to wait for. */
  hold: () => Promise<{ holds: number; open: number[] }>;
  release: () => void;
  /** No new requests, and those in hand get `graceMs` to end. */
  stop: (graceMs?: number) => Promise<void>;
};

export async function startProxy({ listen, host, port, journal, onAnswer }: ProxyOptions): Promise<Proxy> {
  const inHand = new Map<number, number>(); // number: since when
  let gate: Promise<void> | null = null, open = () => {};
  const server = http.createServer((req, res) => {
    // Whatever goes wrong with one request must not end the proxy for all the others.
    passOn(req, res).catch((e) => { if (res.headersSent) res.destroy(); else res.writeHead(502, { 'content-type': 'text/plain' }).end(`rhod: could not pass this on: ${e.message}\n`); });
  });
  async function passOn(req: http.IncomingMessage, res: http.ServerResponse) {
    let left = false; // the client did not wait for the answer, which says nothing about the app
    res.on('close', () => { left = !res.writableFinished; });
    while (gate) await gate;
    if (left) return;
    const request = `${req.method} ${req.url!.split('?')[0]}`, seq = ++journal.last, sentAt = Date.now();
    inHand.set(seq, performance.now());
    let body: Buffer[] | null = [], size = 0;
    req.on('data', (d) => { if ((size += d.length) > BODY_LIMIT) body = null; else body?.push(d); });
    req.on('end', () => journal.write({ seq, sentAt, method: req.method!, url: req.url!, headers: req.headers, raw: body && Buffer.concat(body).toString('base64') }));
    // A new connection for each request: a kept one may have been dropped by the app meanwhile.
    const headers = { ...req.headers, connection: 'close' };
    const up = http.request({ host, port, method: req.method, path: req.url, headers, agent: false }, (answer) => {
      const status = answer.statusCode!;
      onAnswer(request, status);
      journal.write({ seq, status });
      const { connection, 'keep-alive': _, ...rest } = answer.headers;
      try { res.writeHead(status, answer.statusMessage, rest); } catch { up.destroy(); res.destroy(); return; }
      const body = keeper(answer.headers['content-encoding']);
      answer.on('data', body.add).on('end', () => journal.write({ seq, at: Date.now(), kept: body.done() }));
      answer.on('error', () => res.destroy()); // cut off halfway: the client must see that too
      answer.pipe(res);
    });
    up.on('close', () => inHand.delete(seq)); // answered in full, or never will be
    up.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      journal.write({ seq, status: null });
      if (left) return;
      onAnswer(request, null);
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`rhod: no answer from the app: ${e.message}\n`);
    });
    res.on('close', () => { if (left) up.destroy(); });
    req.pipe(up);
  }
  // Such as a WebSocket: what goes over it could not be written down.
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\nconnection: close\r\n\r\nrhod record --proxy passes on plain HTTP only\n'));
  await new Promise<void>((ok, no) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      no(e.code === 'EADDRINUSE' ? new Error(`port ${listen} is in use; give another one to --proxy`) : e));
    server.listen(listen, '127.0.0.1', ok);
  });
  return {
    hold: async () => {
      gate = new Promise((ok) => { open = ok; });
      // One that takes longer, such as a stream of events, is in the app already and goes on in a copy.
      while ([...inHand.values()].some((since) => performance.now() - since < PATIENCE_MS)) await sleep(1);
      return { holds: journal.last, open: [...inHand.keys()] };
    },
    release: () => { gate = null; open(); },
    stop: (graceMs = 2000) => new Promise((ok) => {
      const timer = setTimeout(() => server.closeAllConnections(), graceMs);
      server.close(() => { clearTimeout(timer); ok(); });
    }),
  };
}

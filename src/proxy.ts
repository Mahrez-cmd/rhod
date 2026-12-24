// A small HTTP proxy in front of the app, which reports the status of every answer.
import * as http from 'node:http';

export type ProxyOptions = {
  listen: number; // port on this computer
  host: string;   // where the app is
  port: number;
  onAnswer: (request: string, status: number | null) => void; // request: "GET /verify", without the query; null: no answer
};

/** Resolves to a function that stops it: no new requests, and those in hand get `graceMs` to end. */
export async function startProxy({ listen, host, port, onAnswer }: ProxyOptions): Promise<(graceMs?: number) => Promise<void>> {
  const server = http.createServer((req, res) => {
    const request = `${req.method} ${req.url!.split('?')[0]}`;
    let left = false; // the client did not wait for the answer, which says nothing about the app
    // A new connection for each request: a kept one may have been dropped by the app meanwhile.
    const headers = { ...req.headers, connection: 'close' };
    const up = http.request({ host, port, method: req.method, path: req.url, headers, agent: false }, (answer) => {
      const status = answer.statusCode!;
      onAnswer(request, status);
      const { connection, 'keep-alive': _, ...rest } = answer.headers;
      res.writeHead(status, answer.statusMessage, rest);
      answer.on('error', () => res.destroy()); // cut off halfway: the client must see that too
      answer.pipe(res);
    });
    up.on('error', (e) => {
      if (res.headersSent) return res.destroy();
      if (left) return;
      onAnswer(request, null);
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`rewind: no answer from the app: ${e.message}\n`);
    });
    res.on('close', () => { if (!res.writableFinished) { left = true; up.destroy(); } });
    req.pipe(up);
  });
  await new Promise<void>((ok, no) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      no(e.code === 'EADDRINUSE' ? new Error(`port ${listen} is in use; give another one to --proxy`) : e));
    server.listen(listen, '127.0.0.1', ok);
  });
  return (graceMs = 2000) => new Promise((ok) => {
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    server.close(() => { clearTimeout(timer); ok(); });
  });
}

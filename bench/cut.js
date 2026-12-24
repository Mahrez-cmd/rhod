'use strict';
// Runs in the two machines of bench/cut.ts. `cut.js app` sends the numbers 1, 2, 3... to `cut.js db` over one connection, each as soon as
// the one before is answered, and never connects again. So `sent` is `got`, or one more, at every moment of the original. In a copy the
// connection leads nowhere, so both stay as they were in the save (one number more may be sent there, into nothing).
const http = require('node:http');
const net = require('node:net');

if (process.argv[2] === 'db') {
  let got = 0;
  net.createServer((s) => { s.setNoDelay(); s.on('error', () => {}).on('data', (d) => { got = d.readUInt32LE(d.length - 4); s.write(d); }); }).listen(9000);
  http.createServer((_, res) => res.end(String(got))).listen(8080);
} else {
  let sent = 0;
  const next = (s) => { const b = Buffer.alloc(4); b.writeUInt32LE(++sent); s.write(b); };
  const begin = () => {
    const s = net.connect(9000, 'db');
    s.setNoDelay();
    s.on('connect', () => next(s)).on('data', () => next(s)).on('error', () => { if (!sent) setTimeout(begin, 200); });
  };
  begin();
  const got = () => new Promise((ok, no) => http.get({ host: 'db', port: 8080, agent: false, timeout: 2000 }, (r) => { let t = ''; r.on('data', (d) => { t += d; }).on('end', () => ok(Number(t))); })
    .on('timeout', function () { this.destroy(new Error('no answer')); }).on('error', no));
  http.createServer(async (_, res) => {
    try {
      const before = sent, g = await got();
      res.writeHead(200).end(JSON.stringify({ ok: true, sent: before, got: g, still: sent === before }) + '\n');
    } catch (e) { res.writeHead(503).end(e.message); }
  }).listen(8080);
}

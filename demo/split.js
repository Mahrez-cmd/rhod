'use strict';
// tinybank on two machines: `split.js db` holds the accounts, `split.js app` takes the transfers, has the
// database apply them, and keeps the balances in memory as well, to answer fast. The two must always agree.
const http = require('node:http');

const ACCOUNTS = 10, EACH = 1000;
const fresh = () => ({ balances: Array(ACCOUNTS).fill(EACH), lastSeq: 0 });
const move = (balances, changes) => { for (const [account, by] of changes) balances[account] += by; };

function serve(routes) {
  return http.createServer(async (req, res) => {
    const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body) + '\n');
    try {
      const route = routes[`${req.method} ${req.url}`];
      if (!route) return reply(404, { error: 'not found' });
      let text = '';
      for await (const d of req) if ((text += d).length > 10_000) return req.destroy();
      let body;
      try { body = text && JSON.parse(text); } catch { return reply(400, { error: 'body is not JSON' }); }
      reply(...await route(body));
    } catch (e) { console.error(e); if (!res.headersSent) reply(503, { error: e.message }); }
  });
}

function createDb() {
  const data = fresh();
  return serve({
    'GET /state': () => [200, data],
    'POST /apply': ({ seq, changes }) => {
      if (seq > data.lastSeq) { move(data.balances, changes); data.lastSeq = seq; } // else it was here before
      return [200, { lastSeq: data.lastSeq }];
    },
  });
}

/** One request on a connection of its own: in a copy the database has another address, under the same name. */
function askOnce(url, method, body) {
  return new Promise((ok, no) => {
    const req = http.request(url, { method, agent: false, timeout: 1000 }, async (res) => {
      try {
        let text = '';
        for await (const d of res) text += d;
        if (res.statusCode === 200) ok(JSON.parse(text)); else no(new Error(`the database answered ${res.statusCode}`));
      } catch (e) { no(e); }
    });
    req.on('timeout', () => req.destroy(new Error('the database did not answer'))).on('error', no).end(body && JSON.stringify(body));
  });
}

function createApp(dbUrl) {
  const seen = fresh();
  // Again after a failure: the database ignores a seq it has applied.
  const db = async (method, path, body) => {
    for (let tries = 1; ; tries++) {
      try { return await askOnce(dbUrl + path, method, body); } catch (e) { if (tries === 8) throw e; }
      await new Promise((ok) => setTimeout(ok, 100));
    }
  };
  let last = Promise.resolve();
  const inTurn = (work) => (body) => { const mine = last.then(() => work(body)); last = mine.catch(() => {}); return mine; };

  const whole = (n, from, to) => Number.isSafeInteger(n) && n >= from && n <= to;
  return serve({
    'GET /state': inTurn(() => [200, seen]),
    'GET /verify': inTurn(async () => {
      const real = await db('GET', '/state');
      const ok = JSON.stringify(real.balances) === JSON.stringify(seen.balances);
      return [ok ? 200 : 500, { ok, app: seen.balances, database: real.balances }];
    }),
    'POST /transfer': inTurn(async (t) => {
      if (!t || !whole(t.seq, 1, Infinity) || !whole(t.from, 0, ACCOUNTS - 1) || !whole(t.to, 0, ACCOUNTS - 1) || t.from === t.to || !whole(t.amount, 1, Infinity)) {
        return [400, { error: 'not a transfer' }];
      }
      const { seq, from, to, amount } = t;
      if (seq <= seen.lastSeq) return [200, { applied: false, reason: 'seq already applied', lastSeq: seen.lastSeq }];
      if (seen.balances[from] < amount) return [409, { applied: false, reason: 'not enough money', lastSeq: seen.lastSeq }];
      await db('POST', '/apply', { seq, changes: [[from, -amount], [to, amount]] });
      // PLANTED BUG, on purpose (see README): after this one transfer the app's own balances miss the charge.
      const planted = amount === 137 && from === 4;
      move(seen.balances, planted ? [[to, amount]] : [[from, -amount], [to, amount]]);
      seen.lastSeq = seq;
      return [200, { applied: true, lastSeq: seq }];
    }),
  });
}

module.exports = { createApp, createDb };

if (require.main === module) {
  const server = process.argv[2] === 'db' ? createDb() : createApp(process.env.DB || 'http://db:8080');
  server.listen(8080, '0.0.0.0', () => console.log(`${process.argv[2]} on port 8080`));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
}

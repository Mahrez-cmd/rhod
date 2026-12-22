'use strict';
// tinybank: 10 accounts of 1,000 each. The total must always be 10,000.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ACCOUNTS = 10;
const TOTAL = 10_000;

function createBank(file) {
  let balances = Array(ACCOUNTS).fill(TOTAL / ACCOUNTS);
  let lastSeq = 0;

  function save(nextBalances, nextSeq) {
    const text = JSON.stringify({ lastSeq: nextSeq, balances: nextBalances }) + '\n';
    fs.writeFileSync(file + '.tmp', text);
    fs.renameSync(file + '.tmp', file); // the ledger is never half written
  }

  return {
    state: () => ({ balances: [...balances], lastSeq }),
    total: () => balances.reduce((a, b) => a + b, 0),
    transfer({ seq, from, to, amount }) {
      if (seq <= lastSeq) return { status: 200, body: { applied: false, reason: 'seq already applied', lastSeq } };
      if (balances[from] < amount) return { status: 409, body: { applied: false, reason: 'not enough money', lastSeq } };
      const next = [...balances];
      // PLANTED BUG, on purpose (see README): this one transfer creates money.
      const planted = amount === 137 && from === 4;
      if (!planted) next[from] -= amount;
      next[to] += amount;
      save(next, seq); // if this fails, nothing has changed in memory
      balances = next;
      lastSeq = seq;
      return { status: 200, body: { applied: true, lastSeq } };
    },
  };
}

function problemWith(t) {
  if (t === null || typeof t !== 'object') return 'body must be a JSON object';
  if (!Number.isSafeInteger(t.seq) || t.seq < 1) return 'seq must be a whole number from 1';
  for (const k of ['from', 'to']) {
    if (!Number.isInteger(t[k]) || t[k] < 0 || t[k] >= ACCOUNTS) return `${k} must be an account from 0 to ${ACCOUNTS - 1}`;
  }
  if (t.from === t.to) return 'from and to must differ';
  if (!Number.isSafeInteger(t.amount) || t.amount < 1) return 'amount must be a whole number from 1';
  return null;
}

function createServer(file) {
  const bank = createBank(file);
  return http.createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body) + '\n');
    };
    const route = `${req.method} ${req.url.split('?')[0]}`;
    if (route === 'GET /state') return reply(200, bank.state());
    if (route === 'GET /verify') {
      const total = bank.total();
      return reply(total === TOTAL ? 200 : 500, { ok: total === TOTAL, total, expected: TOTAL });
    }
    if (route !== 'POST /transfer') return reply(404, { error: 'not found' });

    let text = '';
    req.setEncoding('utf8');
    req.on('data', (d) => {
      text += d;
      if (text.length > 10_000) req.destroy();
    });
    req.on('end', () => {
      let t;
      try { t = JSON.parse(text); } catch { return reply(400, { error: 'body is not JSON' }); }
      const problem = problemWith(t);
      if (problem) return reply(400, { error: problem });
      try {
        const r = bank.transfer(t);
        reply(r.status, r.body);
      } catch (e) {
        console.error(e);
        reply(500, { error: 'could not write the ledger; nothing was changed' });
      }
    });
  });
}

module.exports = { createServer };

if (require.main === module) {
  const file = process.env.LEDGER || '/data/ledger.json';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const port = Number(process.env.PORT || 8080);
  const server = createServer(file).listen(port, '0.0.0.0', () => console.log(`tinybank on port ${port}`));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(); process.exit(0); });
}

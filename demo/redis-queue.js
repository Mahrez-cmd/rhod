'use strict';
// A queue of jobs in a real Redis, unchanged, with a small HTTP server in front of it, so that rhod can send it
// numbered requests. Or in Dragonfly, which takes the same commands: redis-queue.js dragonfly. A request is a Redis command: {"seq":7,"command":["XADD","jobs","7-0","job","7"]}.
// /verify compares the lag that Redis reports, how many jobs the workers still have to read, with the jobs there are.
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ALLOWED = ['XADD', 'XREADGROUP', 'XTRIM'];

/** Reads one reply of Redis from text at i: [value, where it ends], or null when it is not all there. */
function parse(text, i = 0) {
  const end = text.indexOf('\r\n', i);
  if (end < 0) return null;
  const rest = text.slice(i + 1, end), next = end + 2;
  switch (text[i]) {
    case '+': return [rest, next];
    case '-': return [new Error(rest), next];
    case ':': return [Number(rest), next];
    case '$': {
      const stop = next + Number(rest);
      if (rest === '-1') return [null, next];
      return text.length < stop + 2 ? null : [text.slice(next, stop), stop + 2];
    }
    case '*': {
      if (rest === '-1') return [null, next];
      const items = [];
      let at = next;
      for (let n = Number(rest); n > 0; n--) {
        const item = parse(text, at);
        if (!item) return null;
        items.push(item[0]); at = item[1];
      }
      return [items, at];
    }
    default: throw new Error(`Redis sent something else than a reply: ${text.slice(i, i + 40)}`);
  }
}

/** One connection to Redis: redis('GET', 'x') gives the reply; an error reply is given back, not thrown. */
function connect(port) {
  return new Promise((ok, no) => {
    const waiting = [];
    let text = '';
    const socket = net.connect(port, '127.0.0.1', () => ok((...words) => new Promise((ok, no) => {
      waiting.push({ ok, no });
      socket.write(`*${words.length}\r\n` + words.map((w) => `$${Buffer.byteLength(String(w))}\r\n${w}\r\n`).join(''));
    })));
    const lost = (e) => { no(e); for (const w of waiting.splice(0)) w.no(e); };
    socket.setEncoding('latin1').on('error', lost).on('close', () => lost(new Error('Redis closed the connection')));
    socket.on('data', (d) => {
      text += d;
      for (let reply; text && (reply = parse(text)); text = text.slice(reply[1])) waiting.shift().ok(reply[0]);
    });
  });
}

async function createQueue(redis) {
  const made = await redis('XGROUP', 'CREATE', 'jobs', 'workers', '0', 'MKSTREAM');
  if (made instanceof Error && !made.message.startsWith('BUSYGROUP')) throw made; // it is there after a restart

  const routes = {
    'POST /do': async (body) => {
      const { seq, command } = body ?? {};
      if (!Number.isSafeInteger(seq) || seq < 1 || !Array.isArray(command) || !ALLOWED.includes(command[0])) return [400, { error: 'not a request' }];
      const last = Number(await redis('GET', 'seq'));
      if (seq <= last) return [200, { applied: false, reason: 'seq already applied', lastSeq: last }];
      // Together, so that no save falls between the command and its number.
      await redis('MULTI'); await redis(...command); await redis('SET', 'seq', seq);
      const done = await redis('EXEC');
      if (done instanceof Error) return [409, { applied: false, error: done.message }];
      return done[0] instanceof Error ? [409, { applied: false, error: done[0].message }] : [200, { applied: true, reply: done[0] }];
    },
    'GET /verify': async () => {
      const [fields] = await redis('XINFO', 'GROUPS', 'jobs');
      const group = Object.fromEntries(fields.flatMap((name, i) => (i % 2 ? [] : [[name, fields[i + 1]]])));
      const left = (await redis('XRANGE', 'jobs', '(' + group['last-delivered-id'], '+')).length;
      const ok = group.lag === null || group.lag === left; // null: Redis says that it does not know
      return [ok ? 200 : 500, { ok, lag: group.lag, left }];
    },
  };
  let last = Promise.resolve(); // one request at a time
  return http.createServer(async (req, res) => {
    let text = '';
    for await (const d of req) if ((text += d).length > 10_000) return req.destroy();
    last = last.then(async () => {
      let status = 404, body = { error: 'not found' };
      try {
        const route = routes[`${req.method} ${req.url}`];
        if (route) [status, body] = await route(text && JSON.parse(text));
      } catch (e) { [status, body] = e instanceof SyntaxError ? [400, { error: 'body is not JSON' }] : [503, { error: e.message }]; }
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body) + '\n');
    });
  });
}

module.exports = { createQueue, parse };

if (require.main === module) {
  // Everything is written to disk as well, so a restart goes on with the same jobs.
  const [program, ...options] = process.argv[2] === 'dragonfly'
    ? ['dragonfly', '--bind=127.0.0.1', '--port=6379', '--dir=/data', '--proactor_threads=1', '--maxmemory=256mb', '--version_check=false', '--logtostderr']
    : ['redis-server', '--bind', '127.0.0.1', '--dir', '/data', '--save', '', '--appendonly', 'yes'];
  const server = spawn(program, options, { stdio: 'inherit' });
  server.on('exit', (code) => process.exit(code ?? 1));
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => server.kill('SIGTERM'));
  (async () => {
    let redis;
    for (let tries = 1; !redis || (await redis('PING')) !== 'PONG'; tries++) { // LOADING while it reads its data
      if (tries > 100) throw new Error('Redis does not start');
      await new Promise((ok) => setTimeout(ok, 100));
      redis ??= await connect(6379).catch(() => undefined);
    }
    (await createQueue(redis)).listen(8080, '0.0.0.0', () => console.log('the queue is on port 8080'));
  })().catch((e) => { console.error(e); process.exit(1); });
}

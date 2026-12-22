#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
// Load generator: sends transfers seq 1, 2, 3... to tinybank at a steady rate and
// writes each one to run/requests.jsonl, the request log that replay uses later.
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

type Transfer = { seq: number; from: number; to: number; amount: number };
// One line of the log. sentAt: ms, laptop clock. status: null when no answer came.
type LogLine = { seq: number; sentAt: number; body: Transfer; status: number | null; error?: string };

const HERE = import.meta.dirname;
const BUG = { from: 4, to: 2, amount: 137 };
const HELP = `Usage: demo/load.ts [--rate 20] [--count 3000] [--bug-at SEQ] [--url URL] [--log FILE]
  --rate    requests per second
  --count   how many requests to send
  --bug-at  the seq that is the planted bad transfer (137 from account 4); 0 for none;
            a random seq in the middle third unless given
  --url     where tinybank answers; unless given, a tunnel to the machine start-app.sh made
  --log     the request log (run/requests.jsonl)`;

function fail(why: string): never { console.error(why); process.exit(2); }

function options() {
  let v;
  try {
    v = parseArgs({ options: {
      rate: { type: 'string', default: '20' }, count: { type: 'string', default: '3000' },
      'bug-at': { type: 'string' }, url: { type: 'string' },
      log: { type: 'string', default: join(HERE, '../run/requests.jsonl') }, help: { type: 'boolean' },
    } }).values;
  } catch (e) { fail(`${(e as Error).message}\n${HELP}`); }
  if (v.help) { console.log(HELP); process.exit(0); }
  const rate = Number(v.rate), count = Number(v.count);
  if (!(rate > 0 && rate <= 1000)) fail('--rate must be above 0 and at most 1000');
  if (!Number.isInteger(count) || count < 1) fail('--count must be a whole number from 1');
  const third = Math.floor(count / 3);
  const bugAt = v['bug-at'] === undefined ? third + 1 + Math.floor(Math.random() * (count - 2 * third)) : Number(v['bug-at']);
  if (!Number.isInteger(bugAt) || bugAt < 0 || bugAt > count) fail(`--bug-at must be from 0 to ${count}`);
  return { rate, count, bugAt, url: v.url, log: v.log! };
}

const pick = (n: number) => Math.floor(Math.random() * n);

/** The next good transfer: one the sender can afford, never the planted one, and
 *  leaving account 4 the 137 it needs when the planted one is still to come. */
function goodTransfer(seq: number, balances: number[], bugToCome: boolean): Transfer {
  for (;;) {
    const from = pick(10), to = pick(10), amount = 1 + pick(200);
    if (from === to || (from === BUG.from && amount === BUG.amount)) continue;
    const keep = bugToCome && from === BUG.from ? BUG.amount : 0;
    if (balances[from] - amount >= keep) return { seq, from, to, amount };
  }
}

let tunnel: ChildProcess | undefined;
process.on('exit', () => tunnel?.kill());

async function openTunnel(): Promise<string> {
  const state = join(HERE, '.state');
  const machine = fs.existsSync(state) && fs.readFileSync(state, 'utf8').match(/^MACHINE=(.+)$/m)?.[1];
  if (!machine) fail('no tinybank machine: run demo/start-app.sh first, or give --url');
  const port = await new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });
  const env = { ...process.env };
  env.VIRTAX_API ??= '10.0.2.15';
  env.VIRTAX_API_KEY ??= fs.readFileSync(join(homedir(), 'virtax-one/.virtax-state/api-key'), 'utf8').trim();
  tunnel = spawn(join(homedir(), '.local/bin/vx'), ['machine', 'tunnel', machine, '8080', '--listen', `127.0.0.1:${port}`],
    { env, stdio: ['ignore', 'ignore', 'inherit'] });
  tunnel.on('error', (e) => fail(`could not start vx: ${e.message}`));
  return `http://127.0.0.1:${port}`;
}

async function firstState(url: string): Promise<{ balances: number[]; lastSeq: number }> {
  for (let i = 0; ; i++) {
    try { return await (await fetch(url + '/state', { signal: AbortSignal.timeout(5000) })).json(); }
    catch (e) { if (i === 20) fail(`tinybank does not answer at ${url}: ${(e as Error).message}`); }
    await sleep(250);
  }
}

const { rate, count, bugAt, log, ...given } = options();
const url = given.url?.replace(/\/$/, '') ?? await openTunnel();
const { balances, lastSeq } = await firstState(url);
if (lastSeq !== 0) fail(`tinybank has already applied seq ${lastSeq} and would ignore seq 1: run demo/reset-app.sh first`);

fs.mkdirSync(dirname(log), { recursive: true });
if (fs.existsSync(log)) fs.renameSync(log, log + '.previous'); // keep the last run's log
const out = fs.openSync(log, 'w');
console.log(`sending ${count} transfers at ${rate} per second; bug at seq ${bugAt || 'none'}`);

let interrupted = false;
process.on('SIGINT', () => { interrupted = true; });
const start = performance.now();
const answers: Record<string, number> = {};
let sent = 0;
// One at a time, because tinybank ignores a seq that arrives after a higher one.
// After a slow answer the next ones go out at once until the schedule is met again.
for (let seq = 1; seq <= count && !interrupted; seq++) {
  const wait = start + (seq - 1) * 1000 / rate - performance.now();
  if (wait > 0) await sleep(wait);
  const body: Transfer = seq === bugAt ? { seq, ...BUG } : goodTransfer(seq, balances, seq < bugAt);
  const line: LogLine = { seq, sentAt: Date.now(), body, status: null };
  try {
    const r = await fetch(url + '/transfer', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    line.status = r.status;
    await r.arrayBuffer();
  } catch (e) { line.error = String((e as Error).cause ?? e); }
  fs.writeSync(out, JSON.stringify(line) + '\n');
  sent++;
  const key = String(line.status ?? 'no answer');
  answers[key] = (answers[key] ?? 0) + 1;
  if (line.status === 200) {
    if (seq !== bugAt) balances[body.from] -= body.amount;
    balances[body.to] += body.amount;
  }
  if (seq === bugAt) console.log(`seq ${seq}: sent the planted bad transfer, answer ${key}`);
}
fs.fsyncSync(out);
const secs = (performance.now() - start) / 1000;
console.log(`sent ${sent} in ${secs.toFixed(1)} s; answers: ${JSON.stringify(answers)}; log: ${log}`);
process.exit(answers['200'] === count ? 0 : 1);

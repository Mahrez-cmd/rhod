// Fixes that a person proposes: tried on copies of the last healthy save, and applied to the real machine
// only by apply(), after it has shown what will change and been told to go on.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { withCopy } from './probe.ts';
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';
import { findMachine, MISSING, vx, VxError } from './vx.ts';

export type Fix = { text: string } & (
  | { kind: 'block'; pattern: Record<string, unknown> } // requests whose body has all of these are not let in
  | { kind: 'file'; from: string; to: string }          // a file of this computer in place of one in the machine, and a restart
  | { kind: 'run'; command: string }
  | { kind: 'restart' });

export function parseFix(text: string): Fix {
  const [, kind, rest] = /^([a-z]+)(?:=(.+))?$/s.exec(text) ?? [];
  if (kind === 'restart' && !rest) return { text, kind };
  if (kind === 'run' && rest) return { text, kind, command: rest };
  if (kind === 'file' && rest) {
    const [, from, to] = /^(.+):(\/.+)$/.exec(rest) ?? [];
    if (!from) throw new Error(`a file fix is file=HERE:/PATH/IN/THE/MACHINE, not ${text}`);
    if (!fs.existsSync(from)) throw new Error(`there is no file ${from}`);
    return { text, kind, from, to };
  }
  if (kind === 'block' && rest) {
    let pattern;
    try { pattern = JSON.parse(rest); } catch { /* explained below */ }
    if (pattern && typeof pattern === 'object' && !Array.isArray(pattern) && Object.keys(pattern).length) return { text, kind, pattern };
    throw new Error(`a block fix is block={"field":value}, not ${text}`);
  }
  throw new Error(`a fix is block=JSON, file=HERE:THERE, run=COMMAND or restart, not ${text}`);
}

export const blocks = (fix: Fix, body: any): boolean =>
  fix.kind === 'block' && Object.entries(fix.pattern).every(([k, v]) => JSON.stringify(body?.[k]) === JSON.stringify(v));

async function restart(id: string) {
  await vx(['machine', 'stop', id, '--wait'], 60_000);
  await vx(['machine', 'start', id, '--wait'], 60_000);
}

async function put(fix: Fix, id: string) {
  if (fix.kind === 'run') await vx(['machine', 'exec', id, '--no-terminal', '--', 'sh', '-c', fix.command], 60_000);
  if (fix.kind === 'file') await vx(['machine', 'fs', 'write', id, fix.to, '--input', fix.from], 60_000);
  if (fix.kind === 'file' || fix.kind === 'restart') await restart(id);
}

/** What sets the request that triggers the failure apart from every other one in the log: the fewest of its fields that no other
 *  request has with the same values. Null when others were just like it. A guess from the log, for a person to try. */
export function suggest(culprit: LoggedRequest, all: LoggedRequest[]): Record<string, unknown> | null {
  const { body } = culprit;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const others = all.filter((r) => r.seq !== culprit.seq);
  // A field with another value in every request, such as an id, tells nothing about what was wrong with this one.
  const isName = (k: string) => {
    const values = all.flatMap((r) => (r.body as any)?.[k] === undefined ? [] : [JSON.stringify((r.body as any)[k])]);
    return k === 'seq' || (values.length >= 10 && new Set(values).size === values.length);
  };
  const fields = Object.entries(body).filter(([k]) => !isName(k)).slice(0, 10);
  const sets = Array.from({ length: 2 ** fields.length - 1 }, (_, i) => fields.filter((_, f) => (i + 1) & (1 << f))).sort((a, b) => a.length - b.length);
  for (const set of sets) {
    const pattern = Object.fromEntries(set);
    if (!others.some((r) => blocks({ kind: 'block', text: '', pattern }, r.body))) return pattern;
  }
  return null;
}

export type Tried = { fix: Fix | null; brokeAt: LoggedRequest | null; status: number; refused: number; blocked: number; sent: number };
export type TryOptions = { fixes: Fix[]; good: Save; requests: LoggedRequest[]; path: string; sendTo: string; port: number; stop: AbortSignal; onTried: (t: Tried) => void };

/** Each fix on a copy of its own, which then gets the same requests. First a copy without any, which has to break. */
export async function tryFixes({ fixes, good, requests, path, sendTo, port, stop, onTried }: TryOptions) {
  const run = (fix: Fix | null) => withCopy(good, port, stop, false, async (ask, ids, send) => {
    if (fix) await put(fix, ids[0]).catch((e) => { throw new Error(`could not put "${fix.text}" in place: ${e.message}`); });
    const t: Tried = { fix, brokeAt: null, status: (await ask(path)).status, refused: 0, blocked: 0, sent: 0 };
    for (const request of t.status === 200 ? requests : []) {
      if (fix && blocks(fix, request.body)) { t.blocked++; continue; }
      const { status } = await send(request, sendTo);
      t.sent++;
      if (status < 200 || status > 399) t.refused++;
      t.status = (await ask(path)).status;
      if (t.status !== 200) { t.brokeAt = request; break; }
    }
    onTried(t);
    return t.status;
  });
  if (await run(null) === 200) throw new Error('without a fix the replay does not break either, so it cannot tell which fix works');
  for (const fix of fixes) await run(fix);
}

/** Changes the real machine. Says exactly how, and goes on only when its name is typed in a terminal. */
export async function apply(fix: Fix, name: string) {
  if (fix.kind === 'block') throw new Error('a block is not a change to the machine: put it in whatever passes requests on to it');
  if (!process.stdin.isTTY) throw new Error('rhod apply changes the real machine, so it has to be confirmed in a terminal');
  const { id } = await findMachine(name);
  console.log(`This changes the real machine ${name} (${id}), not a copy:\n`);
  if (fix.kind === 'file') console.log(`Replace ${fix.to} with ${fix.from}:\n${await difference(id, fix.to, fix.from)}`);
  if (fix.kind === 'run') console.log(`Run in it: ${fix.command}\n`);
  if (fix.kind !== 'run') console.log(`Stop and start it. It does not answer meanwhile, and loses what it has only in memory.\n`);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await Promise.race([ask.question(`Type ${name} to go on, anything else to leave it as it is: `), new Promise<string>((ok) => ask.once('close', () => ok('')))]);
  ask.close();
  if (answer.trim() !== name) return console.log('\nNothing was changed.');
  await put(fix, id);
  console.log(`Applied to ${name}.`);
}

async function difference(id: string, there: string, here: string): Promise<string> {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'rhod-'));
  try {
    const old = join(dir, 'old');
    await vx(['machine', 'fs', 'read', id, there, '--output', old]).catch((e) => {
      if (!(e instanceof VxError && e.code === MISSING)) throw e;
      fs.writeFileSync(old, ''); // the fix adds it
    });
    const { stdout, error } = spawnSync('diff', ['-u', '--label', `now ${there}`, '--label', here, old, here], { encoding: 'utf8' });
    if (error) throw new Error(`could not compare the files: ${error.message}`);
    return stdout || 'They are the same.\n';
  } finally { fs.rmSync(dir, { recursive: true }); }
}

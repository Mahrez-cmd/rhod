// Starts a copy of a save, talks to the app in it, and always removes the copy again.
import { setTimeout as sleep } from 'node:timers/promises';
import { keeper, type Said } from './answers.ts';
import { close, open } from './copies.ts';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import type { LoggedRequest, Recorded } from './requests.ts';
import type { Save } from './timeline.ts';
import { MISSING, VxError } from './vx.ts';

const ANSWER_LIMIT = Number(process.env.RHOD_ANSWER_LIMIT_MS ?? 60_000);
const REPLAY_LIMIT = 10_000; // for the answer to a recorded request, which may be a stream without an end

/** said: of a recorded request, to compare with the recording. */
export type Answer = { status: number; text: string; said?: Said };
/** tryMs: ask again when there is no answer for so long. A machine that crashes leaves what was sent to it hanging. */
/** path: of the app, or "$ COMMAND", a check to run on this computer: 200 when it exits with 0, 500 when with 1. */
export type Ask = (path: string, init?: RequestInit, tryMs?: number) => Promise<Answer>;
/** A logged request: posted to `sendTo`, again when there is no answer, as the app ignores a number it had. A recorded one: once, as it was. */
export type Send = (request: LoggedRequest, sendTo: string, tryMs?: number) => Promise<Answer>;

/** A save can only go missing when the recorder removes it. */
export function explain(e: unknown): unknown {
  return e instanceof VxError && e.code === MISSING ? new Error('a save is gone; stop rhod record before searching') : e;
}

export async function withCopy<T>(save: Save, port: number, stop: AbortSignal, diskOnly: boolean, work: (ask: Ask, ids: string[], send: Send) => Promise<T>): Promise<T> {
  if (stop.aborted) throw new Error('stopped');
  let copy;
  try { copy = await open(save, false, stop, diskOnly); } catch (e) { throw explain(e); }
  try {
    if (!copy.address) throw new Error(`${copy.name} has no network address`);
    const host = copy.address, base = `http://${host}:${port}`;
    return await work((path, init, tryMs) => path.startsWith('$ ') ? check(path.slice(2), base, stop) : ask(base + path, init, stop, tryMs), copy.ids,
      ({ sent, body }, sendTo, tryMs) => sent ? sendAgain(sent, host, port, stop)
        : ask(base + sendTo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, stop, tryMs));
  } finally {
    // A copy that cannot be removed must not hide what it answered: say so, and go on.
    await close(copy.id).catch((e) => console.error(`could not remove ${copy.name}, run rhod close --all: ${(e as Error).message}`));
  }
}

/** The app had answered it when it was recorded, and the copy did not. So the copy may have gone another way, and what it shows afterwards counts
 *  neither for nor against a request. */
export const gotLost = (r: LoggedRequest, a: Answer): boolean => !!r.sent && r.status != null && a.status === 0;

/** Does the work for every item, `room` at a time. All that were begun have ended before a failure is passed on, so that no copy is left. */
export async function inTurns<T, R>(items: T[], room: () => Promise<number>, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  while (results.length < items.length) {
    const some = items.slice(results.length, results.length + await room());
    for (const d of await Promise.allSettled(some.map(work))) { if (d.status === 'rejected') throw d.reason; results.push(d.value); }
  }
  return results;
}

/** Repeats until there is an answer, whatever its status. No answer at all is an error
 *  and never counts as a bad answer. */
async function ask(url: string, init: RequestInit | undefined, stop: AbortSignal, tryMs = ANSWER_LIMIT): Promise<Answer> {
  const until = Date.now() + ANSWER_LIMIT;
  for (;;) {
    if (stop.aborted) throw new Error('stopped');
    try {
      // A redirect is an answer like any other: the page that it leads to, such as one to log in, says nothing about what was asked.
      const r = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.any([stop, AbortSignal.timeout(Math.max(1, Math.min(tryMs, until - Date.now())))]) });
      return { status: r.status, text: (await r.text()).trim() };
    } catch (e) {
      if (!stop.aborted && Date.now() >= until) throw new Error(`the copy did not answer ${url}: ${(e as Error).message}`);
    }
    await sleep(250);
  }
}

/** Once, since the app may not know that it had it. Again only when it cannot have arrived. Status 0: no answer. */
async function sendAgain(r: Recorded, host: string, port: number, stop: AbortSignal): Promise<Answer> {
  if (r.raw === null) throw new Error(`request ${r.seq}, ${r.method} ${r.url}, was too big to be recorded, so nothing from there on can be replayed`);
  const body = Buffer.from(r.raw, 'base64');
  const { connection, 'transfer-encoding': _, expect, ...headers } = r.headers;
  if (body.length) headers['content-length'] = String(body.length);
  const until = Date.now() + ANSWER_LIMIT;
  for (;;) {
    if (stop.aborted) throw new Error('stopped');
    const answer = await new Promise<Answer | NodeJS.ErrnoException>((ok) => {
      let begun: number | undefined; // the status, which the recorder too writes down before the rest has come
      const req = http.request({ host, port, method: r.method, path: r.url, headers: { ...headers, connection: 'close' }, agent: false, signal: AbortSignal.any([stop, AbortSignal.timeout(REPLAY_LIMIT)]) }, (res) => {
        const body = keeper(res.headers['content-encoding']), status = begun = res.statusCode!;
        res.on('data', body.add).on('end', () => { const kept = body.done(); ok({ status, text: 'text' in kept ? kept.text.trim() : '', said: { at: Date.now(), status, kept } }); }).on('error', () => ok({ status, text: '' }));
      });
      req.on('error', (e) => ok(begun ? { status: begun, text: '' } : e)).end(body);
    });
    if ('status' in answer) return answer;
    if (!['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(answer.code ?? '') || Date.now() >= until) return { status: 0, text: '' };
    await sleep(100);
  }
}

/** Runs a person's check of a copy. Any other exit code than 0 and 1 means that it could not tell, so it is tried again. */
async function check(command: string, base: string, stop: AbortSignal): Promise<Answer> {
  const until = Date.now() + ANSWER_LIMIT;
  let said = 'it said nothing';
  for (;;) {
    if (stop.aborted) throw new Error('stopped');
    const { code, text } = await new Promise<{ code: number | null; text: string }>((ok, no) => {
      const p = spawn('sh', ['-c', command], { env: { ...process.env, RHOD_URL: base }, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.any([stop, AbortSignal.timeout(Math.max(1, until - Date.now()))]) });
      let text = '';
      for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
      p.on('error', (e) => e.name === 'AbortError' ? ok({ code: null, text }) : no(e)).on('close', (code) => ok({ code, text: text.trim() }));
    });
    if (stop.aborted) throw new Error('stopped');
    if (code === 0 || code === 1) return { status: code ? 500 : 200, text };
    if (text) said = text;
    if (Date.now() >= until) throw new Error(`the check could not tell whether the copy is healthy; it has to exit with 0 or 1: ${said}`);
    await sleep(100);
  }
}

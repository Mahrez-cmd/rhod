// The requests to replay: those that `rhod record --proxy` wrote down, or a log of numbered ones, such as demo/load.ts writes.
import * as fs from 'node:fs';
import type { Kept } from './answers.ts';
import type { Save } from './timeline.ts';

/** body: what is shown, and what a block fix looks at. sent: there when the recorder wrote it down, and then sent again as it was. */
export type LoggedRequest = { seq: number; sentAt: number; body: unknown; sent?: Recorded; status?: number | null; said?: { at: number; kept: Kept } };
/** One line of run/recorded.jsonl. raw: the body in base64, or null when it was too big to keep. */
export type Recorded = { seq: number; sentAt: number; method: string; url: string; headers: Record<string, string | string[] | undefined>; raw: string | null };
/** Its answer, on a line of its own. null: there was none. No such line: the recorder ended before. */
export type Answered = { seq: number; status: number | null };

/** What it answered, once that has ended. */
export type Body = { seq: number; at: number; kept: Kept };

export const LOST = 'not recorded'; // in place of a method: requests from about here may be missing

const BLOCK = 1 << 20; // bytes read at a time: a recording too big for one string is still read, a block at a time
const NEWLINE = 0x0a;

/** Each line of a log, parsed, as it is read. Empty lines are skipped; damaged ones are counted and said once at the end. */
export function* eachLine<T>(log: string): Generator<T> {
  if (!fs.existsSync(log)) return;
  const fd = fs.openSync(log, 'r');
  try {
    const block = Buffer.allocUnsafe(BLOCK);
    let damaged = 0; // the end of the log can be, after a crash
    let rest: Buffer[] = []; // the start of a line that goes on in the next block: kept as bytes, so a letter cut in two is joined first
    const parse = (bytes: Buffer): { value: T } | null => {
      if (!bytes.length) return null;
      try { return { value: JSON.parse(bytes.toString('utf8')) }; } catch { damaged++; return null; }
    };
    for (let n: number; (n = fs.readSync(fd, block, 0, BLOCK, null)) > 0;) {
      const got = block.subarray(0, n);
      let start = 0;
      for (let end: number; (end = got.indexOf(NEWLINE, start)) !== -1; start = end + 1) {
        const piece = got.subarray(start, end);
        const line = parse(rest.length ? Buffer.concat([...rest, piece]) : piece);
        rest = [];
        if (line) yield line.value;
      }
      if (start < n) rest.push(Buffer.from(got.subarray(start))); // a copy: the block is read into again
    }
    const last = rest.length ? parse(Buffer.concat(rest)) : null; // a last line with no newline after it
    if (last) yield last.value;
    if (damaged) console.error(`skipped ${damaged} damaged ${damaged === 1 ? 'line' : 'lines'} of ${log}`);
  } finally {
    fs.closeSync(fd);
  }
}

export function readLines<T>(log: string): T[] {
  return [...eachLine<T>(log)];
}

/** A recorded request as fields: {"request":"POST /orders", ...those of its body}. */
function fields(r: Recorded): unknown {
  const request = `${r.method} ${r.url}`, text = Buffer.from(r.raw ?? '', 'base64').toString();
  if (r.raw === null) return { request, body: 'too big to keep' };
  if (!text) return { request };
  if (`${r.headers['content-type']}`.startsWith('application/x-www-form-urlencoded') && text.includes('=')) return { request, ...Object.fromEntries(new URLSearchParams(text)) };
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return { request, ...body };
    return { request, body };
  } catch { return { request, body: text }; }
}

/** All of a log, in the order in which the app got them. */
export function readRequests(log: string): LoggedRequest[] {
  const lines = readLines<LoggedRequest | Recorded | Answered | Body>(log), answers = new Map<number, number | null>(), bodies = new Map<number, Body>();
  for (const r of lines) if ('kept' in r) bodies.set(r.seq, r); else if (!('sentAt' in r)) answers.set(r.seq, r.status);
  return lines.filter((r) => 'sentAt' in r)
    .map((r) => 'method' in r ? { seq: r.seq, sentAt: r.sentAt, body: fields(r), sent: r, status: answers.get(r.seq), said: bodies.get(r.seq) } : r)
    .sort((a, b) => a.seq - b.seq);
}

/** Those that `good` does not hold and `bad` does. A recorded save knows the last one it holds, so there it is exact. Otherwise they
 *  are those that can have arrived in between, and those sent up to `marginMs` before `good`: a save happens
 *  somewhere between askedAt and readyAt, so this errs on the side of too many. */
export function requestsBetween(log: string, good: Save, bad: Save | null, marginMs = 0): LoggedRequest[] {
  const all = readRequests(log), until = !bad ? Infinity : bad.readyAt ?? bad.askedAt + 30_000;
  if (all.some((r) => r.sent)) {
    if (good.holds === undefined) return [];
    const some = all.filter((r) => r.seq > good.holds! && (bad?.holds !== undefined ? r.seq <= bad.holds : r.sentAt <= until));
    // Every request has the next number, also one that could not be written down.
    const there = new Set(some.map((r) => r.seq)), newest = bad?.holds ?? Math.max(good.holds, ...there);
    let missing = 0;
    for (let n = good.holds + 1; n <= newest; n++) if (!there.has(n)) missing++;
    if (some.some((r) => r.sent!.method === LOST)) console.error('warning: rhod record was not running all the time between these saves, so requests may be missing');
    if (missing) console.error(`warning: ${missing} of the ${newest - good.holds} requests between these saves ${missing === 1 ? 'is' : 'are'} missing in the recording: not written down, as when the disk is full, or cut off by the client. So this replay is not all that happened`);
    const name = (n: number) => { const r = all.find((x) => x.seq === n)?.sent; return `${n}${r ? ` (${r.method} ${r.url})` : ''}`; };
    if (good.open?.length) console.error(`warning: still being answered when this save was made, so it may hold only part of what they did, and they are not sent again: ${good.open.map(name).join(', ')}`);
    const unanswered = some.filter((r) => r.sent!.method !== LOST && r.status == null);
    if (unanswered.length) console.error(`warning: never answered in the recording, so nobody knows whether the app did them; they are sent all the same: ${unanswered.map((r) => name(r.seq)).join(', ')}`);
    return some.filter((r) => r.sent!.method !== LOST);
  }
  const first = all.findIndex((r) => r.sentAt >= good.askedAt - marginMs);
  if (first < 0) return [];
  // The one before may still have been on its way when the save was asked for.
  return all.slice(Math.max(0, first - 1)).filter((r) => r.sentAt <= until);
}

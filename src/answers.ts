// Did the replay get the answers that the real app gave? rhod record --proxy keeps those, and this compares them with what copies answered to the
// same requests. What is new each time, an id or a time, may differ, but only if it looks like one, and an id has to stand for the same id
// from then on. All else has to be the same: a counter that is one behind means that a request is missing.
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import type { LoggedRequest } from './requests.ts';

const TEXT_LIMIT = 8192;      // bytes; of a longer answer, or one that is no text, only a hash is kept, which can say "the same" but not where it differs
const RAW_LIMIT = 64 * 1024;  // before it is unpacked
const HOUR = 3600_000;

export type Kept = { text: string } | { hash: string };
/** An answer to a replayed request, and when it came. null: not there to compare. */
export type Said = { at: number; status: number; kept: Kept } | null;

/** Collects the body of an answer. */
export function keeper(encoding: string | undefined) {
  const hash = createHash('sha256');
  let parts: Buffer[] | null = [], size = 0;
  return {
    add(d: Buffer) { hash.update(d); if ((size += d.length) > RAW_LIMIT) parts = null; else parts?.push(d); },
    done(): Kept {
      const text = parts && unpack(Buffer.concat(parts), encoding);
      return text && text.length <= TEXT_LIMIT && isUtf8(text) ? { text: text.toString() } : { hash: hash.digest('hex') };
    },
  };
}

function unpack(body: Buffer, encoding = 'identity'): Buffer | null {
  if (!body.length) return body;
  const max = { maxOutputLength: TEXT_LIMIT };
  try {
    return encoding === 'identity' ? body : encoding === 'gzip' ? gunzipSync(body, max) : encoding === 'br' ? brotliDecompressSync(body, max) : encoding === 'deflate' ? inflateSync(body, max) : null;
  } catch { return null; } // too long, or not what it says
}

// A UUID, a date and time, the id that a Redis stream makes from the clock, a number with a point, a word or number, and any other character.
const PARTS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?|[a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT|\d{13}-\d+|\d+\.\d+|\w+|[^]/gi;

/** Whether this can be a time of about `at`, in seconds, or thousandths, millionths or billionths of one, or written out. */
function isTime(part: string, at: number): boolean {
  if (/^\d{10,19}(\.\d+)?$/.test(part)) return [1000, 1, 1e-3, 1e-6].some((unit) => { const ms = Number(part) * unit; return ms > at - HOUR && ms < at + HOUR / 60; });
  return /\d\d:\d\d:\d\d/.test(part) && Math.abs(Date.parse(part) - at) < 15 * HOUR; // it need not say which time zone
}
const isId = (part: string, at: number) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-/i.test(part) || (/^\d{13}-\d+$/.test(part) && isTime(part.split('-')[0], at))
  || (part.length >= 16 && /^\w+$/.test(part) && /\d/.test(part) && /[a-z]/i.test(part));

/** Which id of a replay stands for which of the recording. */
class Names {
  #to = new Map<string, string>();
  #from = new Map<string, string>();
  pair(real: string, copy: string): boolean {
    if ((this.#to.get(real) ?? copy) !== copy || (this.#from.get(copy) ?? real) !== real) return false;
    this.#to.set(real, copy);
    this.#from.set(copy, real);
    return true;
  }
}

type Likeness = 'same' | 'but for ids and times' | 'other' | 'unknown';

function like(real: NonNullable<Said>, copy: NonNullable<Said>, names: Names): Likeness {
  if (real.status !== copy.status) return 'other';
  const [a, b] = [real.kept, copy.kept];
  if ('hash' in a || 'hash' in b) return 'hash' in a && 'hash' in b && a.hash === b.hash ? 'same' : 'unknown';
  if (a.text === b.text) return 'same';
  const x = a.text.match(PARTS) ?? [], y = b.text.match(PARTS) ?? [];
  if (x.length !== y.length) return 'other';
  const ids: [string, string][] = [];
  for (let i = 0; i < x.length; i++) {
    if (x[i] === y[i] || (isTime(x[i], real.at) && isTime(y[i], copy.at))) continue;
    if (!isId(x[i], real.at) || !isId(y[i], copy.at)) return 'other';
    ids.push([x[i], y[i]]);
  }
  return ids.every(([p, q]) => names.pair(p, q)) ? 'but for ids and times' : 'other';
}

export type Otherwise = { request: LoggedRequest; real: string; copy: string };
/** same: of them, those that were the same, or but for ids and times. unsteady: other, but not the same on every copy either. */
export type Compared = { of: number; same: number; renamed: number; unsteady: number; other: Otherwise[] };

/** replays: what each copy answered, in the order of `requests`; it may end sooner. */
export function compare(requests: LoggedRequest[], replays: Said[][]): Compared {
  const result: Compared = { of: 0, same: 0, renamed: 0, unsteady: 0, other: [] };
  const real = requests.map((r): Said => r.said && r.status != null ? { at: r.said.at, status: r.status, kept: r.said.kept } : null);
  const names = replays.map(() => new Names());
  const request = ({ sent }: LoggedRequest) => `${sent?.method} ${sent?.url} ${sent?.raw}`;
  /** Two that were the same and in the app at the same time: nobody knows which was first, and it makes no difference. */
  const changedPlaces = (i: number, copy: Said[]) => {
    for (const step of [-1, 1]) for (let j = i + step; j >= 0 && j < requests.length && Math.abs(j - i) <= 50; j += step) {
      const [first, second] = [Math.min(i, j), Math.max(i, j)];
      if (request(requests[i]) === request(requests[j]) && real[j] && copy[j] && requests[second].sentAt <= real[first]!.at
        && ['same', 'but for ids and times'].includes(like(real[i]!, copy[j]!, new Names()))) return true;
    }
    return false;
  };
  requests.forEach((r, i) => {
    const mine = real[i];
    if (!mine) return;
    const each = replays.flatMap((copy, n) => {
      if (!copy[i]) return [];
      let how = like(mine, copy[i]!, names[n]);
      if (how === 'other' && changedPlaces(i, copy)) how = 'same';
      return [{ how, said: copy[i]! }];
    }).filter((e) => e.how !== 'unknown');
    if (!each.length) return;
    result.of++;
    const others = each.filter((e) => e.how === 'other');
    if (!others.length) { result.same++; if (each.some((e) => e.how !== 'same')) result.renamed++; return; }
    // Where copies do not agree with each other, the app says something new each time, such as how long it took.
    const steady = others.length === each.length && each.every((e) => like(each[0].said, e.said, new Names()) !== 'other');
    if (!steady) { result.unsteady++; return; }
    const text = (s: NonNullable<Said>) => `${s.status} ${'text' in s.kept ? s.kept.text.trim() : ''}`;
    result.other.push({ request: r, ...around(text(mine), text(others[0].said)) });
  });
  return result;
}

/** Of long answers only the part around the first difference. */
function around(real: string, copy: string, wide = 100) {
  let at = 0;
  while (at < Math.min(real.length, copy.length) && real[at] === copy[at]) at++;
  const from = Math.max(0, at - wide / 2), part = (s: string) => `${from ? '...' : ''}${s.slice(from, from + wide)}${s.length > from + wide ? '...' : ''}`;
  return { real: part(real), copy: part(copy) };
}

// Finds where a machine broke: narrows the list of saves round by round, checking copies of
// one or more saves at the same time.
import { copiesThatFit } from './copies.ts';
import { explain, withCopy } from './probe.ts';
import type { Save } from './timeline.ts';

export type Check = { save: Save; healthy: boolean; status: number };
export type BisectOptions = {
  saves: Save[]; // ready ones, oldest first
  ways: number;  // copies per round
  path: string;
  port: number;
  stop: AbortSignal;
  all?: boolean;      // check every save, and find every break
  diskOnly?: boolean; // copies without the memory of the saves
  onRound: (round: number, copies: number) => void;
  onCheck: (check: Check) => void;
};
/** A break: the last healthy save before it, the first broken one, and the first healthy one after that. Only among the saves that were checked. */
export type Break = { good: Save | null; bad: Save; healed: Save | null };
export type BisectResult = { good: Save; bad: Save; rounds: number; breaks: Break[] };

export class NothingBroken extends Error {}

/** The last healthy save and the first broken one, which are neighbours. Takes it that
 *  once broken the machine stays broken; with `all` it does not, and gives the last break. */
export async function bisect({ saves, ways, path, port, stop, all = false, diskOnly = false, onRound, onCheck }: BisectOptions): Promise<BisectResult> {
  if (saves.length < 2) throw new Error('bisect needs at least two ready saves; see rhod list');
  const known = new Map<number, boolean>(); // row in `saves`: healthy?
  let oldest = 0; // the oldest save's answer
  let rounds = 0;

  async function check(wanted: number[]) {
    const rows = wanted.slice(0, await copiesThatFit(saves[wanted[0]], wanted.length).catch((e) => { throw explain(e); }));
    onRound(++rounds, rows.length);
    // When one check fails, stop the others and wait until their copies are gone too.
    const failed = new AbortController();
    const either = AbortSignal.any([stop, failed.signal]);
    let reason: unknown;
    await Promise.all(rows.map(async (row) => {
      try {
        const { status } = await withCopy(saves[row], port, either, diskOnly, (ask) => ask(path));
        known.set(row, status === 200);
        if (row === 0) oldest = status;
        onCheck({ save: saves[row], healthy: status === 200, status });
      } catch (e) { reason ??= e; failed.abort(); }
    }));
    if (reason) throw reason;
  }

  const breaks = () => {
    const found: Break[] = [];
    let healthy: Save | null = null, broken = false;
    for (const row of [...known.keys()].sort((a, b) => a - b)) {
      if (!known.get(row)) { if (!broken) found.push({ good: healthy, bad: saves[row], healed: null }); broken = true; continue; }
      if (broken) found.at(-1)!.healed = saves[row];
      [healthy, broken] = [saves[row], false];
    }
    return found;
  };
  const oldestBroken = () => new Error(oldest === 404 ? `the app has no ${path}: it answered 404; give its health check to --path`
    : 'the oldest save is already broken: it broke before the recording, or before the saves that were kept');
  // Such as an app that says "ok": false with status 200.
  const only = path.startsWith('$ ') ? '' : ` Healthy means that ${path} answered 200; what else it said was not looked at.`;

  if (all) {
    while (known.size < saves.length) await check(saves.map((_, row) => row).filter((row) => !known.has(row)).slice(0, ways));
    const found = breaks(), last = found.at(-1);
    if (!last) throw new NothingBroken(`all ${saves.length} saves are healthy, so there is nothing to find.${only}`);
    if (!last.good) throw oldestBroken();
    return { good: last.good, bad: last.bad, rounds, breaks: found };
  }
  let good = 0, bad = saves.length - 1;
  // Both ends first: the search makes no sense without them. Spare copies start on the middle.
  const start = [bad, good, ...between(good, bad, ways - 2)];
  while (!known.has(good) || !known.has(bad)) {
    await check(start.filter((row) => !known.has(row)).slice(0, ways));
    if (known.get(bad)) throw new NothingBroken(`the newest save is healthy, so there is no failure that lasted until then.${only} Checked ${known.size} of ${saves.length} saves; rhod bisect --all checks every one, for a failure that went away again.`);
    if (known.get(good) === false) throw oldestBroken();
  }
  for (;;) {
    for (const row of [...known.keys()].sort((a, b) => a - b)) {
      if (row <= good || row >= bad) continue;
      if (known.get(row)) good = row; else { bad = row; break; }
    }
    if (bad - good === 1) return { good: saves[good], bad: saves[bad], rounds, breaks: breaks() };
    await check(between(good, bad, ways));
  }
}

/** Up to `count` rows strictly between two rows, spread evenly. */
export function between(low: number, high: number, count: number): number[] {
  const n = Math.max(0, Math.min(count, high - low - 1));
  return Array.from({ length: n }, (_, i) => low + Math.floor((high - low) * (i + 1) / (n + 1)));
}

// Finds where a machine broke: halves the list of saves, checking a copy of one save at a time.
import * as fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { close, open } from './copies.ts';
import type { Save } from './timeline.ts';
import { MISSING, VxError } from './vx.ts';

const ANSWER_LIMIT = Number(process.env.REWIND_ANSWER_LIMIT_MS ?? 60_000);

export type Check = { save: Save; healthy: boolean; status: number };
export type BisectOptions = {
  saves: Save[]; // ready ones, oldest first
  path: string;
  port: number;
  stop: AbortSignal;
  onCheck: (check: Check) => void;
};

/** The last healthy save and the first broken one, which are neighbours. Assumes that
 *  once broken the machine stays broken. */
export async function bisect({ saves, path, port, stop, onCheck }: BisectOptions): Promise<{ good: Save; bad: Save }> {
  if (saves.length < 2) throw new Error('bisect needs at least two ready saves; see rewind list');
  const healthy = async (save: Save) => {
    if (stop.aborted) throw new Error('stopped');
    const status = await statusOf(save, path, port, stop);
    onCheck({ save, healthy: status === 200, status });
    return status === 200;
  };
  let good = 0, bad = saves.length - 1;
  if (await healthy(saves[bad])) throw new Error('the newest save is healthy, so there is nothing to find');
  if (!await healthy(saves[good])) throw new Error('the oldest save is already broken: it broke before the recording, or before the saves that were kept');
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    if (await healthy(saves[middle])) good = middle; else bad = middle;
  }
  return { good: saves[good], bad: saves[bad] };
}

/** Starts a copy of the save, asks it once how it is, and removes it again. */
async function statusOf(save: Save, path: string, port: number, stop: AbortSignal): Promise<number> {
  let copy;
  try { copy = await open(save, false); } catch (e) {
    if (e instanceof VxError && e.code === MISSING) throw new Error(`the save ${save.name} is gone; stop rewind record before bisecting`);
    throw e;
  }
  try {
    if (!copy.address) throw new Error(`${copy.name} has no network address to check`);
    const url = `http://${copy.address}:${port}${path}`;
    const until = Date.now() + ANSWER_LIMIT;
    for (;;) {
      if (stop.aborted) throw new Error('stopped');
      try {
        const r = await fetch(url, { signal: AbortSignal.any([stop, AbortSignal.timeout(Math.max(1, until - Date.now()))]) });
        await r.arrayBuffer();
        return r.status;
      } catch (e) {
        // No answer is not the same as a bad answer: never guess from it.
        if (!stop.aborted && Date.now() >= until) throw new Error(`the copy of ${save.name} did not answer ${url}: ${(e as Error).message}`);
      }
      await sleep(250);
    }
  } finally { await close(copy.name); }
}

type Request = { seq: number; sentAt: number };

/** The logged requests that can have arrived after `good` was taken and before `bad` was.
 *  A save happens somewhere between askedAt and readyAt, so this errs on the side of too many. */
export function requestsBetween(log: string, good: Save, bad: Save): Request[] {
  if (!fs.existsSync(log)) return [];
  const all: Request[] = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const first = all.findIndex((r) => r.sentAt >= good.askedAt);
  if (first < 0) return [];
  // The one before may still have been on its way when the save was asked for.
  return all.slice(Math.max(0, first - 1)).filter((r) => r.sentAt <= (bad.readyAt ?? bad.askedAt + 30_000));
}

// Finds where a machine broke: halves the list of saves, checking a copy of one save at a time.
import { withCopy } from './probe.ts';
import type { Save } from './timeline.ts';

export type Check = { save: Save; healthy: boolean; status: number };
export type BisectOptions = {
  saves: Save[]; // ready ones, oldest first
  path: string;
  port: number;
  stop: AbortSignal;
  onCheck: (check: Check) => void;
};

export class NothingBroken extends Error {}

/** The last healthy save and the first broken one, which are neighbours. Assumes that
 *  once broken the machine stays broken. */
export async function bisect({ saves, path, port, stop, onCheck }: BisectOptions): Promise<{ good: Save; bad: Save }> {
  if (saves.length < 2) throw new Error('bisect needs at least two ready saves; see rewind list');
  const healthy = async (save: Save) => {
    const { status } = await withCopy(save, port, stop, (ask) => ask(path));
    onCheck({ save, healthy: status === 200, status });
    return status === 200;
  };
  let good = 0, bad = saves.length - 1;
  if (await healthy(saves[bad])) throw new NothingBroken('the newest save is healthy, so there is nothing to find');
  if (!await healthy(saves[good])) throw new Error('the oldest save is already broken: it broke before the recording, or before the saves that were kept');
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    if (await healthy(saves[middle])) good = middle; else bad = middle;
  }
  return { good: saves[good], bad: saves[bad] };
}

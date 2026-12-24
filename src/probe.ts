// Starts a copy of a save, talks to the app in it, and always removes the copy again.
import { setTimeout as sleep } from 'node:timers/promises';
import { close, open } from './copies.ts';
import type { Save } from './timeline.ts';
import { MISSING, VxError } from './vx.ts';

const ANSWER_LIMIT = Number(process.env.REWIND_ANSWER_LIMIT_MS ?? 60_000);

export type Answer = { status: number; text: string };
/** tryMs: ask again when there is no answer for so long. A machine that crashes leaves what was sent to it hanging. */
export type Ask = (path: string, init?: RequestInit, tryMs?: number) => Promise<Answer>;

/** A save can only go missing when the recorder removes it. */
export function explain(e: unknown): unknown {
  return e instanceof VxError && e.code === MISSING ? new Error('a save is gone; stop rewind record before searching') : e;
}

export async function withCopy<T>(save: Save, port: number, stop: AbortSignal, diskOnly: boolean, work: (ask: Ask, ids: string[]) => Promise<T>): Promise<T> {
  if (stop.aborted) throw new Error('stopped');
  let copy;
  try { copy = await open(save, false, stop, diskOnly); } catch (e) { throw explain(e); }
  try {
    if (!copy.address) throw new Error(`${copy.name} has no network address`);
    const base = `http://${copy.address}:${port}`;
    return await work((path, init, tryMs) => ask(base + path, init, stop, tryMs), copy.ids);
  } finally {
    // A copy that cannot be removed must not hide what it answered: say so, and go on.
    await close(copy.id).catch((e) => console.error(`could not remove ${copy.name}, run rewind close --all: ${(e as Error).message}`));
  }
}

/** Repeats until there is an answer, whatever its status. No answer at all is an error
 *  and never counts as a bad answer. */
async function ask(url: string, init: RequestInit | undefined, stop: AbortSignal, tryMs = ANSWER_LIMIT): Promise<Answer> {
  const until = Date.now() + ANSWER_LIMIT;
  for (;;) {
    if (stop.aborted) throw new Error('stopped');
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.any([stop, AbortSignal.timeout(Math.max(1, Math.min(tryMs, until - Date.now())))]) });
      return { status: r.status, text: (await r.text()).trim() };
    } catch (e) {
      if (!stop.aborted && Date.now() >= until) throw new Error(`the copy did not answer ${url}: ${(e as Error).message}`);
    }
    await sleep(250);
  }
}

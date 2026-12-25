// Names the request that broke the machine: sends the logged requests to a copy of the
// last healthy save, one at a time, and checks the copy after each.
import type { Said } from './answers.ts';
import type { Answer } from './probe.ts';
import { gotLost, inTurns, withCopy } from './probe.ts';
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';
import type { Count } from './verify.ts';

const COPIES = 3; // with the request that blame found, and as many without it
const ASKS = 5;   // on each: a check that comes and goes shows itself, and asking costs little beside starting a copy

export type BlameOptions = {
  good: Save;
  requests: LoggedRequest[]; // in the order they were sent
  path: string;              // the health check
  sendTo: string;            // where requests are posted
  port: number;
  stop: AbortSignal;
  diskOnly?: boolean; // a copy without the memory of the save
};
/** differed: requests that the copy answered with another status than the original did. said: all its answers. */
export type Blame = { culprit: LoggedRequest | null; answer: Answer; replayed: number; differed: LoggedRequest[]; said: Said[] };

/** In a log of numbered requests some may be from before the save: the app ignores a seq it already applied. */
export function blame({ good, requests, path, sendTo, port, stop, diskOnly = false }: BlameOptions): Promise<Blame> {
  return withCopy(good, port, stop, diskOnly, async (ask, _, send) => {
    let answer = await ask(path);
    if (answer.status !== 200) throw new Error('the save to start from is already broken; run rhod bisect again');
    let replayed = 0;
    const differed: LoggedRequest[] = [], said: Said[] = [];
    for (const request of requests) {
      const { status, said: mine } = await send(request, sendTo);
      said.push(mine ?? null);
      if (request.sent && request.status != null && status !== request.status) differed.push(request);
      replayed++;
      answer = await ask(path);
      if (answer.status !== 200) return { culprit: request, answer, replayed, differed, said };
    }
    return { culprit: null, answer, replayed, differed, said };
  });
}

/** Whether the check fails after these requests, on a copy of `save`. Null when one of them got no answer though the real app had answered it. */
export function replayFails(save: Save, requests: LoggedRequest[], { path, sendTo, port, stop }: Pick<BlameOptions, 'path' | 'sendTo' | 'port' | 'stop'>): Promise<boolean | null> {
  return withCopy(save, port, stop, false, async (ask, _, send) => {
    let lost = false;
    for (const r of requests) if (gotLost(r, await send(r, sendTo))) lost = true;
    const failed = (await ask(path)).status !== 200;
    return lost ? null : failed;
  });
}

export type Recheck = { verdict: 'confirmed' | 'NOT REPRODUCED' | 'NOT THIS REQUEST' | 'INCONCLUSIVE'; copies: number; with: Count; without: Count; // answers, not copies
  lost: number;     // copies that gave no answer to a request which the real app had answered
  said: Said[][] }; // to the requests, by each copy

/** Whether the check fails after these requests and not before the last of them, every time that it is asked, on new copies. A check that
 *  misses the failure now and then makes blame stop at a later request, and this is what tells. */
export async function recheck(upTo: LoggedRequest[], { good, path, sendTo, port, stop, diskOnly = false }: Omit<BlameOptions, 'requests'>, room: () => Promise<number>): Promise<Recheck> {
  const before = upTo.slice(0, -1);
  const broken = (requests: LoggedRequest[]) => withCopy(good, port, stop, diskOnly, async (ask, _, send) => {
    const said: Said[] = [];
    let n = 0, lost = false;
    for (const r of requests) { const a = await send(r, sendTo); if (gotLost(r, a)) lost = true; said.push(a.said ?? null); }
    for (let i = 0; i < ASKS; i++) if ((await ask(path)).status !== 200) n++;
    return { n, said, lost };
  });
  const each = await inTurns(Array.from({ length: 2 * COPIES }, (_, i) => i % 2 ? before : upTo), room, broken);
  const count = (which: number): Count => ({ failed: each.filter((_, i) => i % 2 === which).reduce((sum, e) => sum + e.n, 0), of: COPIES * ASKS });
  const [w, wo] = [count(0), count(1)], lost = each.filter((e) => e.lost).length;
  return { copies: each.length, said: each.map((e) => e.said), lost, with: w, without: wo, verdict: lost ? 'INCONCLUSIVE' : !w.failed ? 'NOT REPRODUCED' : w.failed < w.of || (wo.failed && wo.failed < wo.of) ? 'INCONCLUSIVE' : wo.failed ? 'NOT THIS REQUEST' : 'confirmed' };
}

// Names the request that broke the machine: sends the logged requests to a copy of the
// last healthy save, one at a time, and checks the copy after each.
import type { Answer } from './probe.ts';
import { withCopy } from './probe.ts';
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';

export type BlameOptions = {
  good: Save;
  requests: LoggedRequest[]; // in the order they were sent
  path: string;              // the health check
  sendTo: string;            // where requests are posted
  port: number;
  stop: AbortSignal;
  diskOnly?: boolean; // a copy without the memory of the save
};
/** differed: requests that the copy answered with another status than the original did. */
export type Blame = { culprit: LoggedRequest | null; answer: Answer; replayed: number; differed: LoggedRequest[] };

/** In a log of numbered requests some may be from before the save: the app ignores a seq it already applied. */
export function blame({ good, requests, path, sendTo, port, stop, diskOnly = false }: BlameOptions): Promise<Blame> {
  return withCopy(good, port, stop, diskOnly, async (ask, _, send) => {
    let answer = await ask(path);
    if (answer.status !== 200) throw new Error('the save to start from is already broken; run rhod bisect again');
    let replayed = 0;
    const differed: LoggedRequest[] = [];
    for (const request of requests) {
      const { status } = await send(request, sendTo);
      if (request.sent && request.status != null && status !== request.status) differed.push(request);
      replayed++;
      answer = await ask(path);
      if (answer.status !== 200) return { culprit: request, answer, replayed, differed };
    }
    return { culprit: null, answer, replayed, differed };
  });
}

/** Whether the check fails after these requests, on a copy of `save`. */
export function replayFails(save: Save, requests: LoggedRequest[], { path, sendTo, port, stop }: Pick<BlameOptions, 'path' | 'sendTo' | 'port' | 'stop'>): Promise<boolean> {
  return withCopy(save, port, stop, false, async (ask, _, send) => {
    for (const r of requests) await send(r, sendTo);
    return (await ask(path)).status !== 200;
  });
}

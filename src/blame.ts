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
export type Blame = { culprit: LoggedRequest | null; answer: Answer; replayed: number };

/** Requests from before the save may be among them: the app ignores a seq it already applied. */
export function blame({ good, requests, path, sendTo, port, stop, diskOnly = false }: BlameOptions): Promise<Blame> {
  return withCopy(good, port, stop, diskOnly, async (ask) => {
    let answer = await ask(path);
    if (answer.status !== 200) throw new Error('the save to start from is already broken; run rewind bisect again');
    let replayed = 0;
    for (const request of requests) {
      await ask(sendTo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.body) });
      replayed++;
      answer = await ask(path);
      if (answer.status !== 200) return { culprit: request, answer, replayed };
    }
    return { culprit: null, answer, replayed };
  });
}

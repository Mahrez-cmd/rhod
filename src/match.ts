// Does a replay lead to what really happened? Sends copies of the healthy save everything that was recorded until the broken one, and compares what
// they then hold with what that save, taken from the real machine, holds. Only of that state which a person's command or a path of the app shows.
import type { Send } from './probe.ts';
import { withCopy } from './probe.ts';
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';

const TIMES = 3; // replays, each on a copy of its own
const WIDE = 100; // characters shown of a line, around the first that differs

export type Difference = { line: number; real: string | null; copy: string | null };
export type Match = { same: number; of: number; lines: number; differ: Difference[]; lost: number };
export type MatchOptions = {
  good: Save; bad: Save;
  requests: LoggedRequest[]; // all that `bad` holds and `good` does not
  state: string;             // a path of the app, or "$ COMMAND"
  sendTo: string; port: number; stop: AbortSignal;
  room: (save: Save) => Promise<number>; // copies at once
};

export async function match({ good, bad, requests, state, sendTo, port, stop, room }: MatchOptions): Promise<Match> {
  const after = (save: Save, some: LoggedRequest[]) => withCopy(save, port, stop, false, async (ask, _, send: Send) => {
    for (const r of some) await send(r, sendTo);
    const { status, text } = await ask(state);
    if (status !== 200) throw new Error(`--state gave no state: ${text.slice(0, 200) || `status ${status}`}`);
    // Nothing is like nothing, so it would prove any replay.
    if (!text) throw new Error('--state said nothing about the copy; it has to print what the app holds');
    return text;
  });
  // The save twice: what differs between two copies of one save says nothing about a replay.
  const jobs = [[bad, []], [bad, []], ...Array(TIMES).fill([good, requests])] as [Save, LoggedRequest[]][], states: string[] = [];
  while (states.length < jobs.length) {
    const some = jobs.slice(states.length, states.length + await room(good));
    // All of them end before a failure is passed on, so that no copy is left.
    for (const d of await Promise.allSettled(some.map(([save, r]) => after(save, r)))) { if (d.status === 'rejected') throw d.reason; states.push(d.value); }
  }
  const [real, again, ...replays] = states;
  const unsteady = differences(real, again);
  if (unsteady.length) throw new Error(`--state says something else about two copies of the same save, so it cannot judge a replay. Leave out what comes from the clock:\n${show(unsteady, 'one', 'other')}`);
  const wrong = replays.filter((r) => r !== real), differ = wrong.length ? differences(real, wrong[0]) : [];
  return { same: TIMES - wrong.length, of: TIMES, lines: real.split('\n').length, differ: differ.slice(0, 5), lost: Math.max(0, differ.length - 5) };
}

/** Line by line; of a long line only the part around the first difference. */
export function differences(a: string, b: string): Difference[] {
  const x = a.split('\n'), y = b.split('\n'), found: Difference[] = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) {
    const [p, q] = [x[i] ?? '', y[i] ?? ''];
    let at = 0;
    while (at < Math.min(p.length, q.length) && p[at] === q[at]) at++;
    const from = Math.max(0, at - WIDE / 2);
    const part = (s: string | undefined) => s === undefined ? null : `${from ? '...' : ''}${s.slice(from, from + WIDE)}${s.length > from + WIDE ? '...' : ''}`;
    found.push({ line: i + 1, real: part(x[i]), copy: part(y[i]) });
  }
  return found;
}

export const show = (d: Difference[], one: string, other: string) =>
  d.map(({ line, real, copy }) => `  line ${line}\n    ${one}: ${real ?? '(no such line)'}\n    ${other}: ${copy ?? '(no such line)'}`).join('\n');

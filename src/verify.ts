// Puts the answer of blame to the test: replays with and without the request it named, each on a copy of its own, and then leaves out
// what came before it, to find the few requests that it needs. Everything it says is a count of copies. That shows what reproduces the
// failure; it does not show where in the code the fault is.
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';

const RUNS = 5;          // copies for each count that decides something
const RUNS_EACH = 3;     // and for leaving out one of the requests that are needed
const STEPS_BACK = 5;    // saves
const MOST_COPIES = 400; // for the search of the smallest set, which is then left as small as it got

export type Count = { failed: number; of: number };
export type Verified = {
  verdict: 'reproducible' | 'not reproduced' | 'fails without it' | 'inconclusive';
  why?: string;                 // for inconclusive
  with: Count; without: Count;  // all of the requests since the save, with the trigger and without
  from: Save;                   // the save that the rest is about
  before: number;               // requests between that save and the trigger
  alone?: Count;                // the trigger and nothing else
  needs: { request: LoggedRequest; without: Count }[]; // each left out in its turn
  smallest?: boolean;           // false: the search was cut short
  these?: Count; theseWithout?: Count; // only those, with the trigger and without
  copies: number;
};
export type VerifyOptions = {
  saves: Save[]; // ready ones up to the last healthy one, oldest first
  trigger: LoggedRequest;
  requestsFrom: (save: Save) => LoggedRequest[]; // up to the trigger and beyond, in order
  fails: (from: Save, requests: LoggedRequest[]) => Promise<boolean>; // on a copy of its own: does the check fail after them?
  room: (from: Save) => Promise<number>;                            // copies at once
  onStep: (text: string) => void;
};

const all = (c: Count) => c.failed === c.of, none = (c: Count) => c.failed === 0;
export const say = (c: Count) => `${c.failed} of ${c.of}`;

export async function verify({ saves, trigger, requestsFrom, fails, room, onStep }: VerifyOptions): Promise<Verified> {
  let copies = 0;
  /** Every set on a copy of its own, some at once. */
  const each = async (from: Save, sets: LoggedRequest[][]): Promise<boolean[]> => {
    const answers: boolean[] = [];
    while (answers.length < sets.length) {
      const some = sets.slice(answers.length, answers.length + await room(from));
      copies += some.length;
      // All of them end before a failure is passed on, so that no copy is left.
      const done = await Promise.allSettled(some.map((s) => fails(from, s)));
      for (const d of done) { if (d.status === 'rejected') throw d.reason; answers.push(d.value); }
    }
    return answers;
  };
  const count = async (from: Save, requests: LoggedRequest[], of = RUNS): Promise<Count> =>
    ({ failed: (await each(from, Array(of).fill(requests))).filter(Boolean).length, of });
  const since = (save: Save) => { const r = requestsFrom(save); return r.slice(0, r.findIndex((x) => x.seq === trigger.seq)); };

  let from = saves.at(-1)!, before = since(from);
  const result: Verified = { verdict: 'inconclusive', with: await count(from, [...before, trigger]), without: await count(from, before), from, before: before.length, needs: [], copies };
  const end = (verdict: Verified['verdict'], why?: string): Verified => Object.assign(result, { verdict, why, copies });
  onStep(`all since the save: fails ${say(result.with)} with it, ${say(result.without)} without`);
  if (none(result.with)) return end('not reproduced');
  if (all(result.with) && all(result.without)) return end('fails without it');
  if (!all(result.with) || !none(result.without)) return end('inconclusive', 'the same requests do not always lead to the same answer');

  // When the trigger is enough by itself, what it needs may be in the save already, so from an earlier one.
  let alone = await count(from, [trigger]);
  const last = { from, before, alone };
  for (let back = 2; all(alone) && back <= STEPS_BACK + 1 && back <= saves.length; back++) {
    from = saves.at(-back)!;
    before = since(from);
    alone = await count(from, [trigger], 1);
  }
  if (from !== last.from && none(alone)) alone = await count(from, [trigger]);
  if (all(alone)) { // from every one of them
    const more = await count(last.from, [trigger]);
    Object.assign(result, { from, before: before.length, alone: { failed: last.alone.failed + more.failed, of: last.alone.of + more.of } });
    return all(more) ? end('reproducible') : end('inconclusive', 'the trigger alone does not always lead to the same answer');
  }
  Object.assign(result, { from, before: before.length, alone });
  if (!none(alone)) return end('inconclusive', 'the trigger alone does not always lead to the same answer');
  onStep(`the trigger alone: fails ${say(alone)}, so it needs some of the ${before.length} requests before it`);

  // Delta debugging: leaves out ever smaller parts, for as long as the trigger still fails after the rest.
  let need = before;
  if (!(await each(from, [[...need, trigger]]))[0]) return end('inconclusive', 'from an earlier save the same requests do not fail');
  for (let parts = 2; need.length; ) {
    const size = Math.ceil(need.length / parts), rests: LoggedRequest[][] = [];
    for (let i = 0; i < need.length; i += size) rests.push([...need.slice(0, i), ...need.slice(i + size)]);
    let smaller: LoggedRequest[] | undefined;
    const atOnce = await room(from);
    for (let i = 0; i < rests.length && !smaller && copies < MOST_COPIES; i += atOnce) {
      const some = rests.slice(i, i + atOnce);
      smaller = some[(await each(from, some.map((r) => [...r, trigger]))).indexOf(true)];
    }
    if (smaller) { need = smaller; parts = Math.max(2, parts - 1); onStep(`${need.length} left`); }
    else if (copies >= MOST_COPIES) { result.smallest = false; break; }
    else if (size === 1) { result.smallest = true; break; }
    else parts = Math.min(need.length, parts * 2);
  }
  result.these = await count(from, [...need, trigger]);
  result.theseWithout = await count(from, need);
  if (result.smallest) for (const request of need) {
    result.needs.push({ request, without: await count(from, [...need.filter((r) => r !== request), trigger], RUNS_EACH) });
  } else result.needs = need.map((request) => ({ request, without: { failed: 0, of: 0 } }));
  if (!all(result.these) || !none(result.theseWithout) || result.needs.some((n) => !none(n.without))) return end('inconclusive', 'the smallest set does not always lead to the same answer');
  return end('reproducible');
}

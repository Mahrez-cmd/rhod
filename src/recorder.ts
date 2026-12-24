// The recorder: saves a machine on a timer, and when the app answers with an error or not at all, and removes
// the oldest saves.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hold } from './lock.ts';
import { startProxy } from './proxy.ts';
import { readTimeline, writeTimeline, type Save } from './timeline.ts';
import { findMachine, machineAddress, MISSING, NOT_NOW, poolRoom, vx, VxError } from './vx.ts';

const LABEL = 'rewind=record'; // marks the points that this recorder made
const ERRORS_KEPT = 3; // error saves that outlive --keep, each with the save before it
const READY_LIMIT = Number(process.env.REWIND_READY_LIMIT_MS ?? 30_000);

export type RecordOptions = { machine: string; everyMs: number; keep: number; file: string; stop: AbortSignal; proxy?: { listen: number; port: number } };

const say = (text: string) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${text}`);

export async function record({ machine, everyMs, keep, file, stop, proxy }: RecordOptions) {
  const { id, phase } = await findMachine(machine);
  if (phase === 'stopped' || phase === 'hibernated') throw new Error(`${machine} is ${phase}, so there is nothing to save; start it first`);
  const unlock = await lock(join(dirname(file), 'recorder.pid'));
  let stopProxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  try {
    const prefix = `rw-${machine}-`;
    let saves = await reconcile(readTimeline(file), id);
    const store = () => writeTimeline(file, saves);
    store();
    await warnIfTooBig(id, keep + (proxy ? 2 * ERRORS_KEPT : 0), saves.length);
    say(`saving ${machine} every ${everyMs / 1000} s, keeping ${keep}; Ctrl-C to stop`);

    const began = Date.now();
    let last: Promise<unknown> = Promise.resolve();
    const add = (error?: string): Promise<Save> => {
      const mine = last.then(async () => { // one at a time, so the timeline stays in order
        const save = await take(id, prefix);
        if (error) save.error = error;
        saves.push(save);
        store(); // before any removal: the file never misses a save that exists
        if (save.status === 'ready') {
          saves = await prune(saves, keep, began, store);
          say(`saved ${save.name}, ready in ${save.readyAt! - save.askedAt} ms; ${saves.filter((s) => s.status === 'ready').length} kept${error ? `; because of ${error}` : ''}`);
        }
        return save;
      });
      last = mine.catch(() => {}); // whoever asked for it hears of the failure
      return mine;
    };
    if (proxy) {
      const onAnswer = saveOnError(add, everyMs, stop);
      stopProxy = await startProxy({ listen: proxy.listen, host: await machineAddress(id), port: proxy.port, onAnswer });
      say(`send requests to http://127.0.0.1:${proxy.listen} to have errors saved too`);
    }

    let next = performance.now();
    while (!stop.aborted) {
      await add();
      if (await tooFull(id)) break;
      next += everyMs;
      // After a slow save, wait for the next regular moment; no burst to catch up.
      while (next < performance.now()) next += everyMs;
      await sleep(next - performance.now(), undefined, { signal: stop }).catch(() => {});
    }
    await stopProxy?.();
    await last;
    say(`stopped; ${saves.filter((s) => s.status === 'ready').length} saves in ${file}`);
  } finally { await stopProxy?.(0); unlock(); }
}

/** Decides which answers are worth a save: the first error of a request that was fine before,
 *  and no more than one per `gapMs`. A page that goes on failing is not saved again and again. */
function saveOnError(add: (error: string) => Promise<Save>, gapMs: number, stop: AbortSignal) {
  const failing = new Set<string>();
  let quietUntil = 0;
  return (request: string, status: number | null) => {
    if (status !== null && status < 500) { failing.delete(request); return; }
    if (failing.has(request) || performance.now() < quietUntil || stop.aborted) return;
    failing.add(request);
    quietUntil = performance.now() + gapMs;
    const error = `${status ?? 'no answer'} on ${request}`;
    add(error).then(
      (save) => { if (save.status === 'failed') failing.delete(request); }, // so the next error tries again
      (e) => { failing.delete(request); say(`could not save after ${error}: ${e.message}`); });
  };
}

async function take(id: string, prefix: string): Promise<Save> {
  const ask = async (): Promise<Save> => {
    const askedAt = Date.now();
    const save: Save = { point: null, name: prefix + askedAt, machine: id, askedAt, readyAt: null, status: 'failed' };
    try {
      save.point = (await vx(['machine', 'capture', id, '--name', save.name, '--label', LABEL])).id;
    } catch (e) {
      if (e instanceof VxError && e.code === NOT_NOW) throw e;
      say(`save failed: ${(e as Error).message}`);
      // No clear answer: the point may exist all the same.
      const made = await vx(['point', 'list', '--name', save.name, '--label', LABEL]).catch(() => null);
      save.point = made?.points[0]?.id ?? null;
      if (save.point) await removePoint(save.point);
      return save;
    }
    try {
      await vx(['point', 'wait', save.point!], READY_LIMIT);
      save.readyAt = Date.now();
      save.status = 'ready';
    } catch (e) {
      say(`save never became ready, removing it: ${(e as Error).message}`);
      await removePoint(save.point!);
    }
    return save;
  };
  try { return await ask(); } catch { /* not possible right now */ }
  say('virtax says "not possible right now"; trying once more in a second');
  await sleep(1000);
  const askedAt = Date.now();
  try { return await ask(); } catch (e) {
    say(`save failed: ${(e as Error).message}`);
    return { point: null, name: prefix + askedAt, machine: id, askedAt, readyAt: null, status: 'failed' };
  }
}

/** True once the point is gone. Only ever called with points from the timeline or with our label. */
async function removePoint(point: string): Promise<boolean> {
  try { await vx(['point', 'remove', point]); return true; } catch (e) {
    if (e instanceof VxError && e.code === MISSING) return true;
    say(`could not remove ${point}, will try again: ${(e as Error).message}`);
    return false;
  }
}

/** Remove the oldest ready saves beyond `keep`, except the last few error saves since `began` and
 *  the save before each. Older error saves are of another recording, and would confuse a search.
 *  Also forget failed saves from before the `keep` newest. */
async function prune(saves: Save[], keep: number, began: number, store: () => void): Promise<Save[]> {
  const ready = saves.filter((s) => s.status === 'ready');
  const spared = new Set(ready.filter((s) => s.error && s.askedAt >= began).slice(-ERRORS_KEPT).flatMap((s) => [s, ready[ready.indexOf(s) - 1]]));
  const extra = ready.slice(0, -keep).filter((s) => !spared.has(s));
  for (const s of extra) {
    if (!await removePoint(s.point!)) continue; // stays listed, so the next round tries again
    saves.splice(saves.indexOf(s), 1);
    store();
  }
  const oldest = saves.indexOf(ready.slice(-keep)[0]);
  const left = saves.filter((s, i) => s.status === 'ready' || i > oldest);
  if (left.length === saves.length) return saves;
  saves.splice(0, saves.length, ...left);
  store();
  return saves;
}

/** Make the timeline agree with virtax after a crash: drop saves whose point is
 *  gone, and take in points this recorder made but did not get to write down. The timeline
 *  is of one machine: saves of another are left out, and come back when that one is recorded. */
async function reconcile(saves: Save[], id: string): Promise<Save[]> {
  const askedAt = (p: any) => Number(/^rw-.+-(\d+)$/.exec(p.name)?.[1]);
  const all = (await vx(['point', 'list', '--label', LABEL])).points.filter(askedAt);
  const ours = all.filter((p: any) => p.of === id);
  if (all.length > ours.length) say(`saves of other machines left alone: ${all.length - ours.length}; to see them: vx point list --label ${LABEL}`);
  const alive = new Set(ours.map((p: any) => p.id));
  const kept = saves.filter((s) => s.machine === id && (s.status === 'failed' || alive.has(s.point)));
  for (const p of ours) {
    if (kept.some((s) => s.point === p.id)) continue;
    const ready = p.ready || await vx(['point', 'wait', p.id], READY_LIMIT).then(() => true, () => false);
    if (!ready) { await removePoint(p.id); continue; }
    kept.push({ point: p.id, name: p.name, machine: p.of, askedAt: askedAt(p), readyAt: null, status: 'ready' });
  }
  if (kept.length !== saves.length) say(`timeline corrected: it had ${saves.length} saves, now ${kept.length}`);
  return kept.sort((a, b) => a.askedAt - b.askedAt);
}

/** A save can take as much of the pool as the machine has memory. */
async function warnIfTooBig(id: string, keep: number, have: number) {
  try {
    const memory = (await vx(['machine', 'get', id])).shape.memory;
    const room = await poolRoom();
    const need = Math.max(0, keep + 1 - have) * memory;
    if (need > room * 0.9) {
      say(`warning: ${keep} saves can need up to ${(need / 1e9).toFixed(0)} GB of storage and ${(Math.max(0, room) / 1e9).toFixed(0)} GB is left for them; use a lower --keep`);
    }
  } catch (e) { say(`could not check the free storage: ${(e as Error).message}`); }
}

/** Whether to stop before the pool is so full that the recorded machine stands still. Says why.
 *  The layers of removed saves stay for as long as the machine exists, so a lower --keep alone does not help. */
async function tooFull(id: string): Promise<boolean> {
  try {
    const [room, { shape }] = await Promise.all([poolRoom(), vx(['machine', 'get', id])]);
    if (room > 2 * shape.memory) return false;
    say(`stopping: the storage is almost full (${(Math.max(0, room) / 1e9).toFixed(1)} GB left), and the machine would stand still without any`);
    return true;
  } catch (e) { say(`could not check the free storage: ${(e as Error).message}`); return false; }
}

/** One recorder for a timeline. The file is only for telling which process it is. */
async function lock(file: string): Promise<() => void> {
  fs.mkdirSync(dirname(file), { recursive: true });
  const letGo = await hold(join(fs.realpathSync(dirname(file)), 'recorder'));
  if (!letGo) {
    let pid = '';
    try { pid = ` (process ${fs.readFileSync(file, 'utf8')})`; } catch { /* it has only just started */ }
    throw new Error(`a recorder is already running${pid}`);
  }
  fs.writeFileSync(file, String(process.pid));
  return () => { fs.rmSync(file, { force: true }); letGo(); };
}

// The recorder: saves a machine on a timer, and when the app answers with an error or not at all, and removes
// the oldest saves.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startGuard, type Guard } from './guard.ts';
import { hold } from './lock.ts';
import { Journal, journalFile } from './journal.ts';
import { startProxy, type Proxy } from './proxy.ts';
import { pointsOf, readTimeline, writeTimeline, type Save } from './timeline.ts';
import { anyNumberOfPoints, findMachine, machineAddress, MISSING, NOT_NOW, poolRoom, vx, VxError } from './vx.ts';

const LABEL = 'rhod=record'; // marks the points that this recorder made
const ERRORS_KEPT = 3; // error saves that outlive --keep, each with the save before it
// Virtax 0.1.19 takes no more than 63 points of a running machine, until all of them are gone: each names the layers of
// memory below it, 64 at most, and layers with a name are not merged (github.com/boxd-sh/virtax/issues/1935).
// The last three are for saves on an error. From 0.1.20 on there is no such limit: see anyNumberOfPoints.
const MOST_SAVES = Number(process.env.RHOD_MOST_SAVES ?? 60);
const ROOM_FOR_COPIES = 2 * 1024 ** 3; // of storage, left when recording stops, so that what is recorded can still be searched
const READY_LIMIT = Number(process.env.RHOD_READY_LIMIT_MS ?? 30_000);
const HOLD_LIMIT = Math.min(5000, READY_LIMIT); // the same, while the proxy keeps requests waiting, or the machines stand still

export type RecordOptions = { machines: string[]; // the first is the one that is asked for its health
  everyMs: number; keep: number; file: string; stop: AbortSignal; proxy?: { listen: number; port: number } };

const say = (text: string) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${text}`);

export async function record({ machines, everyMs, keep, file, stop, proxy }: RecordOptions) {
  const machine = machines[0], ids: string[] = [];
  for (const name of machines) {
    const { id, phase } = await findMachine(name);
    if (phase === 'stopped' || phase === 'hibernated') throw new Error(`${name} is ${phase}, so there is nothing to save; start it first`);
    // Each save of several ends with resuming them. A recorder that was killed may have left one like this.
    if (phase === 'paused' && machines.length > 1) throw new Error(`${name} is paused; let it run first: vx machine resume ${id}`);
    if (ids.includes(id)) throw new Error(`${name} is given twice`);
    ids.push(id);
  }
  // The output may go to a file on a disk that is full. Nobody can be told then, but the app must go on.
  for (const out of [process.stdout, process.stderr]) out.on('error', () => {});
  const unlock = await lock(join(dirname(file), 'recorder.pid'));
  let front: Proxy | undefined, journal: Journal | undefined, guard: Guard | undefined;
  try {
    const prefix = `rhod-${machine}-`;
    let saves = await reconcile(readTimeline(file), ids);
    writeTimeline(file, saves);
    let unwritten = false;
    const store = () => {
      try { writeTimeline(file, saves); } catch (e) {
        if (!unwritten) say(`could not write ${file}, trying again at every save: ${(e as Error).message}`);
        unwritten = true;
        return;
      }
      if (unwritten) say(`${file} is written again`);
      unwritten = false;
    };
    await warnIfTooBig(ids, keep + (proxy ? 2 * ERRORS_KEPT : 0), saves.length);
    say(`saving ${machines.join(' and ')} every ${everyMs / 1000} s, keeping ${keep}; Ctrl-C to stop`);

    let unlimited = await hasNoLimit();
    if (ids.length > 1) guard = await startGuard();
    const began = Date.now();
    let last: Promise<unknown> = Promise.resolve();
    const add = (error?: string): Promise<Save> => {
      const mine = last.then(async () => { // one at a time, so the timeline stays in order
        const save = await take(ids, prefix, front, guard);
        if (error) save.error = error;
        save.layers = 1 + layersOf(saves);
        saves.push(save);
        store(); // before any removal: the file never misses a save that exists
        if (save.status === 'ready') {
          saves = await prune(saves, keep, began, store);
          journal?.trim(saves);
          say(`saved ${save.name}, ready in ${save.readyAt! - save.askedAt} ms; ${saves.filter((s) => s.status === 'ready').length} kept${save.others ? `; ${ids.length} machines captured within ${save.spreadMs} ms, held for ${save.heldMs} ms` : ''}${error ? `; because of ${error}` : ''}`);
        }
        return save;
      });
      last = mine.catch(() => {}); // whoever asked for it hears of the failure
      return mine;
    };
    const ended = new AbortController(); // no more saves, also not of an error
    if (proxy) {
      const onAnswer = saveOnError(add, everyMs, AbortSignal.any([stop, ended.signal]));
      const host = await machineAddress(ids[0]);
      journal = new Journal(journalFile(file), saves);
      front = await startProxy({ listen: proxy.listen, host, port: proxy.port, journal, onAnswer });
      say(`send all requests to http://127.0.0.1:${proxy.listen}, to have them written down for rhod blame, and errors saved`);
    }

    const tell = () => { const lost = journal?.trouble(); if (lost) say(`warning: ${lost}`); };
    let next = performance.now(), failure: unknown;
    try { while (!stop.aborted) {
      await last;
      if (layersOf(saves) >= MOST_SAVES && !(unlimited ||= await hasNoLimit())) {
        if (saves.some((s) => s.error && s.askedAt >= began)) {
          say('stopping: as far as Rhod can tell, this virtax takes no more saves of this machine until all are gone, and there are saves of an error among them');
          break;
        }
        await (last = startOver(saves, store));
        say(`starting over: as far as Rhod can tell, this virtax takes no more than 63 saves of a running machine, so the ${MOST_SAVES} before are gone`);
      }
      await add();
      tell();
      if (await tooFull(ids)) break;
      next += everyMs;
      // After a slow save, wait for the next regular moment; no burst to catch up.
      while (next < performance.now()) next += everyMs;
      await sleep(next - performance.now(), undefined, { signal: stop }).catch(() => {});
    } } catch (e) {
      if (!front) throw e;
      failure = e;
      say(`stopping: ${(e as Error).message}`);
    }
    if (front && !stop.aborted) { // the app's clients still come this way
      ended.abort();
      await last;
      journal!.close();
      say('no more saves, and nothing more is written down, but requests are still passed on to the app, until Ctrl-C');
      await new Promise((ok) => stop.addEventListener('abort', ok, { once: true }));
    }
    await front?.stop();
    await last;
    tell();
    if (unwritten) store();
    if (failure) throw failure;
    say(`stopped; ${saves.filter((s) => s.status === 'ready').length} saves in ${file}`);
  } finally { await front?.stop(0); journal?.close(); guard?.end(); unlock(); }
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

/** Asks for a point of each machine. Several are all paused first, and go on only when every point is ready: nothing
 *  that one sent after its own point can be in another's, so together the points are one moment. That a capture is answered does
 *  not do: virtax makes a machine run again before it takes a capture that is still waiting, when it finds both at once. */
export async function capture(ids: string[], name: string, guard?: Guard, limitMs?: number): Promise<Pick<Save, 'point' | 'others' | 'spreadMs' | 'heldMs'>> {
  const point = async (id: string): Promise<string> => (await vx(['machine', 'capture', id, '--name', name, '--label', LABEL], limitMs)).id;
  if (ids.length === 1) return { point: await point(ids[0]) };
  const began = performance.now();
  let points: string[], spreadMs: number;
  await guard?.hold(ids);
  try {
    await all(ids, (id) => vx(['machine', 'pause', id, '--wait']));
    const asked = performance.now();
    points = await all(ids, point);
    spreadMs = Math.round(performance.now() - asked);
    await all(points, (p) => vx(['point', 'wait', p], HOLD_LIMIT));
  } finally { await all(ids, goOn); guard?.done(); }
  return { point: points[0], others: ids.slice(1).map((machine, i) => ({ machine, point: points[i + 1] })), spreadMs, heldMs: Math.round(performance.now() - began) };
}

/** At once, and done with every one of them before it fails. */
export async function all<T>(ids: string[], work: (id: string) => Promise<T>): Promise<T[]> {
  const done = await Promise.allSettled(ids.map(work));
  const failed = done.find((d) => d.status === 'rejected');
  if (failed) throw failed.reason;
  return done.map((d) => (d as PromiseFulfilledResult<T>).value);
}

/** Resumes a machine that this recorder paused, or may have. */
async function goOn(id: string) {
  for (let tries = 1; ; tries++) {
    try { return await vx(['machine', 'resume', id, '--wait']); } catch (e) {
      const phase = await vx(['machine', 'get', id]).then((m) => m.phase, () => 'paused');
      if (phase !== 'paused') return;
      if (tries === 5) { say(`could not resume ${id}, so it stands still; try: vx machine resume ${id}`); throw e; }
    }
    await sleep(200);
  }
}

async function take(ids: string[], prefix: string, front?: Proxy, guard?: Guard): Promise<Save> {
  const id = ids[0];
  const ask = async (): Promise<Save> => {
    const askedAt = Date.now();
    const save: Save = { point: null, name: prefix + askedAt, machine: id, askedAt, readyAt: null, status: 'failed' };
    try {
      if (front) {
        const { holds, open } = await front.hold();
        Object.assign(save, { holds }, open.length && { open });
      }
      Object.assign(save, await capture(ids, save.name, guard, front && HOLD_LIMIT));
    } catch (e) {
      front?.release();
      const notNow = e instanceof VxError && e.code === NOT_NOW;
      if (notNow && ids.length === 1) throw e;
      if (!notNow) say(`save failed: ${(e as Error).message}`);
      // No clear answer, or not from all of them: a point may exist all the same.
      const made = await vx(['point', 'list', '--name', save.name, '--label', LABEL]).catch(() => null);
      save.point = made?.points[0]?.id ?? null;
      for (const p of made?.points ?? []) await removePoint(p.id);
      if (notNow) throw e;
      return save;
    }
    try {
      // The capture is answered before the machine is paused for it, so only a ready point says that the moment has passed.
      await Promise.all(pointsOf(save).map((p) => vx(['point', 'wait', p], front ? HOLD_LIMIT : READY_LIMIT)));
      front?.release();
      save.readyAt = Date.now();
      save.status = 'ready';
    } catch (e) {
      front?.release();
      say(`save never became ready, removing it: ${(e as Error).message}`);
      await removeAll(save);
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

async function removeAll(save: Save): Promise<boolean> {
  let gone = true;
  for (const p of pointsOf(save)) gone = await removePoint(p) && gone;
  return gone;
}

/** Remove the oldest ready saves beyond `keep`, except the last few error saves since `began` and
 *  the save before each. Older error saves are of another recording, and would confuse a search.
 *  Also forget failed saves from before the `keep` newest. */
async function prune(saves: Save[], keep: number, began: number, store: () => void): Promise<Save[]> {
  const ready = saves.filter((s) => s.status === 'ready');
  const spared = new Set(ready.filter((s) => s.error && s.askedAt >= began).slice(-ERRORS_KEPT).flatMap((s) => [s, ready[ready.indexOf(s) - 1]]));
  const extra = ready.slice(0, -keep).filter((s) => !spared.has(s));
  for (const s of extra) {
    if (!await removeAll(s)) continue; // stays listed, so the next round tries again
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

/** Asked a few times: a wrong no costs every save. When nobody can tell, it is a no, since a save too many waits forever. */
async function hasNoLimit(): Promise<boolean> {
  for (let tries = 1; ; tries++) {
    try { return await anyNumberOfPoints(); } catch (e) {
      if (tries === 3) { say(`could not ask which virtax this is, so taking it for one with a limit of 63 saves: ${(e as Error).message}`); return false; }
    }
    await sleep(500);
  }
}

const layersOf = (saves: Save[]) => saves.at(-1)?.layers ?? saves.length;

/** Removes every save. Virtax then merges the machine's memory into one layer, which took less than a second. */
async function startOver(saves: Save[], store: () => void) {
  for (const s of [...saves]) {
    if (s.status === 'ready' && !await removeAll(s)) throw new Error(`could not remove ${s.name}, and virtax takes no more saves until it is gone`);
    saves.splice(saves.indexOf(s), 1);
    store();
  }
}

/** Make the timeline agree with virtax after a crash: drop saves whose point is
 *  gone, and take in points this recorder made but did not get to write down. The timeline
 *  is of one machine, or of the same few: saves of others are left out, and come back when those are recorded. */
async function reconcile(saves: Save[], [id, ...others]: string[]): Promise<Save[]> {
  const askedAt = (p: any) => Number(/^rhod-.+-(\d+)$/.exec(p.name)?.[1]);
  const all = (await vx(['point', 'list', '--label', LABEL])).points.filter(askedAt);
  const together = (p: any) => all.filter((q: any) => q.name === p.name && q.of !== id);
  const same = (machines: string[]) => machines.length === others.length && others.every((o) => machines.includes(o));
  const ours = all.filter((p: any) => p.of === id && same(together(p).map((q: any) => q.of)));
  const alone = all.length - ours.length * (1 + others.length);
  if (alone) say(`saves of other machines left alone: ${alone}; to see them: vx point list --label ${LABEL}`);
  const alive = new Set(all.map((p: any) => p.id));
  const kept = saves.filter((s) => s.machine === id && (s.status === 'failed' || (same((s.others ?? []).map((o) => o.machine)) && pointsOf(s).every((p) => alive.has(p)))));
  for (const p of ours) {
    if (kept.some((s) => s.point === p.id)) continue;
    const save: Save = { point: p.id, name: p.name, machine: p.of, askedAt: askedAt(p), readyAt: null, status: 'ready' };
    if (others.length) save.others = together(p).map((q: any) => ({ machine: q.of, point: q.id }));
    const ready = await Promise.all(pointsOf(save).map((x) => vx(['point', 'wait', x], READY_LIMIT))).then(() => true, () => false);
    if (!ready) { await removeAll(save); continue; }
    kept.push(save);
  }
  if (kept.length !== saves.length) say(`timeline corrected: it had ${saves.length} saves, now ${kept.length}`);
  return kept.sort((a, b) => a.askedAt - b.askedAt);
}

async function memoryOf(ids: string[]): Promise<number> {
  const machines = await Promise.all(ids.map((id) => vx(['machine', 'get', id])));
  return machines.reduce((sum, m) => sum + m.shape.memory, 0);
}

/** A save can take as much of the pool as the machine has memory. */
async function warnIfTooBig(ids: string[], keep: number, have: number) {
  try {
    const memory = await memoryOf(ids);
    const room = await poolRoom();
    const need = Math.max(0, keep + 1 - have) * memory;
    if (need > room * 0.9) {
      say(`warning: ${keep} saves can need up to ${(need / 1e9).toFixed(0)} GB of storage and ${(Math.max(0, room) / 1e9).toFixed(0)} GB is left for them; use a lower --keep`);
    }
  } catch (e) { say(`could not check the free storage: ${(e as Error).message}`); }
}

let unknown = 0; // times in a row that the free storage could not be asked
/** Whether to stop before the pool is so full that the recorded machine stands still. Says why.
 *  The layers of removed saves stay for as long as the machine exists, so a lower --keep alone does not help. */
async function tooFull(ids: string[]): Promise<boolean> {
  try {
    const [room, memory] = await Promise.all([poolRoom(), memoryOf(ids)]);
    unknown = 0;
    if (room > Math.max(2 * memory, ROOM_FOR_COPIES)) return false;
    say(`stopping: the storage is almost full (${(Math.max(0, room) / 1e9).toFixed(1)} GB left), and the machine would stand still without any`);
    return true;
  } catch (e) {
    say(`could not check the free storage: ${(e as Error).message}`);
    if (++unknown < 3) return false;
    say('stopping: nobody knows how much storage is left, and the machine would stand still without any');
    return true;
  }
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

// The recorder: saves a machine on a timer and removes the oldest saves.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readTimeline, writeTimeline, type Save } from './timeline.ts';
import { machineId, MISSING, NOT_NOW, vx, VxError } from './vx.ts';

const LABEL = 'rewind=record'; // marks the points that this recorder made
const READY_LIMIT = Number(process.env.REWIND_READY_LIMIT_MS ?? 30_000);

export type RecordOptions = { machine: string; everyMs: number; keep: number; file: string; stop: AbortSignal };

const say = (text: string) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${text}`);

export async function record({ machine, everyMs, keep, file, stop }: RecordOptions) {
  const id = await machineId(machine);
  const unlock = lock(join(dirname(file), 'recorder.pid'));
  try {
    const prefix = `rw-${machine}-`;
    let saves = await reconcile(readTimeline(file), prefix);
    const store = () => writeTimeline(file, saves);
    store();
    await warnIfTooBig(id, keep, saves.length);
    say(`saving ${machine} every ${everyMs / 1000} s, keeping ${keep}; Ctrl-C to stop`);

    let next = performance.now();
    while (!stop.aborted) {
      const save = await take(id, prefix);
      saves.push(save);
      store(); // before any removal: the file never misses a save that exists
      if (save.status === 'ready') {
        saves = await prune(saves, keep, store);
        say(`saved ${save.name}, ready in ${save.readyAt! - save.askedAt} ms; ${saves.filter((s) => s.status === 'ready').length} kept`);
      }
      next += everyMs;
      // After a slow save, wait for the next regular moment; no burst to catch up.
      while (next < performance.now()) next += everyMs;
      await sleep(next - performance.now(), undefined, { signal: stop }).catch(() => {});
    }
    say(`stopped; ${saves.filter((s) => s.status === 'ready').length} saves in ${file}`);
  } finally { unlock(); }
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

/** Remove the oldest ready saves beyond `keep`, and forget failed ones older than what is left. */
async function prune(saves: Save[], keep: number, store: () => void): Promise<Save[]> {
  const extra = saves.filter((s) => s.status === 'ready').slice(0, -keep);
  for (const s of extra) {
    if (!await removePoint(s.point!)) continue; // stays listed, so the next round tries again
    saves.splice(saves.indexOf(s), 1);
    store();
  }
  const oldest = saves.findIndex((s) => s.status === 'ready');
  if (oldest > 0) { saves.splice(0, oldest); store(); }
  return saves;
}

/** Make the timeline agree with virtax after a crash: drop saves whose point is
 *  gone, and take in points this recorder made but did not get to write down. */
async function reconcile(saves: Save[], prefix: string): Promise<Save[]> {
  const ours = (await vx(['point', 'list', '--label', LABEL])).points
    .filter((p: any) => p.name.startsWith(prefix) && /^\d+$/.test(p.name.slice(prefix.length)));
  const alive = new Set(ours.map((p: any) => p.id));
  const kept = saves.filter((s) => s.status === 'failed' || !s.name.startsWith(prefix) || alive.has(s.point));
  for (const p of ours) {
    if (kept.some((s) => s.point === p.id)) continue;
    const ready = p.ready || await vx(['point', 'wait', p.id], READY_LIMIT).then(() => true, () => false);
    if (!ready) { await removePoint(p.id); continue; }
    kept.push({ point: p.id, name: p.name, machine: p.of, askedAt: Number(p.name.slice(prefix.length)), readyAt: null, status: 'ready' });
  }
  if (kept.length !== saves.length) say(`timeline corrected: it had ${saves.length} saves, now ${kept.length}`);
  return kept.sort((a, b) => a.askedAt - b.askedAt);
}

/** A save can take as much of the pool as the machine has memory. */
async function warnIfTooBig(id: string, keep: number, have: number) {
  try {
    const memory = (await vx(['machine', 'get', id])).shape.memory;
    const { nodes } = await vx(['node', 'list']);
    const worker = nodes.find((n: any) => n.kind === 'worker');
    const { poolFree } = await vx(['node', 'get', worker.name]);
    const need = Math.max(0, keep + 1 - have) * memory;
    if (need > poolFree * 0.9) {
      say(`warning: ${keep} saves can need up to ${(need / 1e9).toFixed(0)} GB of storage and ${(poolFree / 1e9).toFixed(0)} GB is free; use a lower --keep`);
    }
  } catch { /* only a warning: recording goes on without it */ }
}

function lock(file: string): () => void {
  fs.mkdirSync(dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    let running = false;
    // The name check: after a restart of the laptop, another program can have that pid.
    try { running = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('rewind'); } catch { /* not running */ }
    if (running) throw new Error(`a recorder is already running (process ${pid})`);
  }
  fs.writeFileSync(file, String(process.pid));
  return () => fs.rmSync(file, { force: true });
}

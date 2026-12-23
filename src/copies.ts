// Copies: live machines started from a save.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Save } from './timeline.ts';
import { callService, MISSING, NOT_NOW, vx, VxError, worker } from './vx.ts';

const LABEL = 'rewind=copy'; // marks the machines, disks and networks made here
const PREFIX = 'rw-copy-';
const HELPER = 'rewind-helper'; // the guest service in helper/
const SPARE = 512 * 1024 ** 2; // memory to leave free on the worker

export type Copy = { id: string; name: string; address: string | null; startedInMs: number };

/** The save at row `index` of `rewind list`. */
export function saveByIndex(saves: Save[], index: number): Save {
  const save = saves[index - 1];
  if (!save) throw new Error(`there is no save ${index}; see rewind list`);
  if (save.status !== 'ready') throw new Error(`save ${index} failed, so it cannot be opened`);
  return save;
}

/** The last ready save at or before `at`. */
export function saveAt(saves: Save[], at: number): Save {
  const save = saves.filter((s) => s.status === 'ready' && s.askedAt <= at).at(-1);
  if (!save) throw new Error('there is no save at or before that time; see rewind list');
  return save;
}

/** "14:02:06", "14:02:06.250" or "2026-12-22 14:02:06", local time. A time alone is its latest occurrence. */
export function parseTime(text: string, now = Date.now()): number {
  const m = /^(?:(\d{4})-(\d\d)-(\d\d)[ T])?(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?$/.exec(text);
  if (!m) throw new Error(`--at must be a time such as 14:02:06, not ${text}`);
  const d = new Date(now);
  if (m[1]) d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), Number((m[7] ?? '0').padEnd(3, '0')));
  if (!m[1] && d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

const taken = new Set<number>(); // numbers given out by this process, for copies opened side by side

function nextName(existing: any[]): string {
  let n = Math.max(0, ...existing.map((m) => Number(m.name.slice(PREFIX.length)) || 0)) + 1;
  while (taken.has(n)) n++;
  taken.add(n);
  return PREFIX + n;
}

async function copies(): Promise<any[]> {
  const { machines } = await vx(['machine', 'list', '--label', LABEL]);
  return machines.filter((m: any) => m.name.startsWith(PREFIX));
}

async function findCopy(nameOrId: string): Promise<any> {
  const found = (await copies()).find((m) => m.name === nameOrId || m.id === nameOrId);
  if (!found) throw new Error(`there is no copy called ${nameOrId}`);
  return found;
}

export async function open(save: Save, freeze: boolean): Promise<Copy> {
  const started = performance.now();
  const [point, existing] = await Promise.all([vx(['point', 'get', save.point!]), copies()]);
  await checkMemory(point.shape.memory);

  const name = nextName(existing);
  const disks: string[] = [], networks = new Map<string, string>(); // networks: the original's, and the copy's in its place
  try {
    const args = ['--point', save.point!, '--name', name, '--label', LABEL];
    let boot = '';
    for (const { name: device, disk } of point.disks) {
      const { id } = await vx(['disk', 'copy', disk, '--name', `${name}-${device}`, '--label', LABEL]);
      disks.push(id);
      await vx(['disk', 'wait', id]);
      if (device === 'boot') { boot = id; continue; }
      const mountAt = point.shape.devices.find((d: any) => d.name === device)?.mountAt;
      args.push('--block', `${device}=${id}${mountAt ? `:${mountAt}` : ''}`);
    }
    // A copy must not reach anything real: it gets networks of its own, with nothing let out.
    for (const d of point.shape.devices) {
      if (d.kind !== 'net') continue;
      if (!networks.has(d.network)) networks.set(d.network, (await vx(['network', 'create', '--name', name, '--label', LABEL])).id);
      args.push('--net', `${d.name}=${networks.get(d.network)}`, '--egress', `${d.name}=none`);
    }
    const { id } = await vx(['machine', 'create', boot, ...args, '--wait'], 60_000);

    const done = hasHelper(point) ? await claim(id, freeze) : { renamed: false, frozen: false };
    // A copy starts with the original's machine id.
    if (!done.renamed) await vx(['machine', 'exec', id, '--no-terminal', '--', 'sh', '-c',
      'cat /proc/sys/kernel/random/uuid | tr -d - > /etc/machine-id']);
    // Pauses the whole machine. SIGSTOP over exec would not do: Linux ignores it for
    // process 1, which is what the app is, when it comes from beside it.
    if (freeze && !done.frozen) await vx(['machine', 'pause', id, '--wait']);
    const startedInMs = Math.round(performance.now() - started);

    const { shape } = await vx(['machine', 'get', id]);
    return { id, name, address: shape.devices.find((d: any) => d.kind === 'net')?.address ?? null, startedInMs };
  } catch (e) {
    await discard(name, disks, [...networks.values()]);
    throw e;
  }
}

const hasHelper = (of: any): boolean => (of.inside?.services ?? []).some((s: any) => s.service === HELPER);

/** The helper in a copy has frozen the app and changed the machine id by itself. Tells it to stay
 *  frozen or to go on, and says what is still to be done from outside when it could not do it all. */
async function claim(id: string, freeze: boolean): Promise<{ renamed: boolean; frozen: boolean }> {
  try {
    for (let i = 0; i < 20; i++) {
      const s = JSON.parse(await callService(id, HELPER, `/rewind.Helper/${freeze ? 'Hold' : 'Resume'}`));
      if (s.copy) {
        if (s.problem) console.error(`the helper in the copy had a problem: ${s.problem}`);
        return { renamed: s.machineId !== '', frozen: s.frozen };
      }
      await sleep(100); // it has not been told yet that this is a copy
    }
    throw new Error('it was never told that this is a copy');
  } catch (e) {
    console.error(`going on without the helper in the copy: ${(e as Error).message}`);
    return { renamed: false, frozen: false };
  }
}

export async function resume(nameOrId: string): Promise<string> {
  const { id, name } = await findCopy(nameOrId);
  const machine = await vx(['machine', 'get', id]);
  if (machine.phase === 'paused' || !hasHelper(machine)) await vx(['machine', 'resume', id, '--wait']);
  if (hasHelper(machine)) await callService(id, HELPER, '/rewind.Helper/Resume');
  return name;
}

/** Stops and removes one copy, or all of them, with their disks and networks. Returns the names. */
export async function close(nameOrId: string | null): Promise<string[]> {
  const found = nameOrId === null ? await copies() : [await findCopy(nameOrId)];
  for (const m of found) await remove(m.id, m.name);
  if (nameOrId === null) await removeNetworks(() => true); // also those a crash left behind
  return found.map((m) => m.name);
}

async function remove(id: string, name: string) {
  // --force: a paused machine cannot shut down by itself, and nothing in a copy is kept.
  await vx(['machine', 'stop', id, '--force', '--wait'], 60_000);
  await vx(['machine', 'remove', id, '--disks', 'all']);
  await removeNetworks((n) => n.name === name);
}

async function removeNetworks(which: (network: any) => boolean) {
  const { networks } = await vx(['network', 'list', '--label', LABEL]);
  for (const n of networks.filter((n: any) => n.name.startsWith(PREFIX) && which(n))) await removeNetwork(n.id);
}

async function removeNetwork(id: string) {
  for (let tries = 1; ; tries++) {
    try { return await vx(['network', 'remove', id]); } catch (e) {
      if (e instanceof VxError && e.code === MISSING) return;
      // Its machine may not have let it go yet.
      if (!(e instanceof VxError && e.code === NOT_NOW) || tries === 20) throw e;
    }
    await sleep(100);
  }
}

/** Clean up after a failed open. */
async function discard(name: string, disks: string[], networks: string[]) {
  try {
    const half = (await copies()).find((m) => m.name === name);
    if (half) return await remove(half.id, name);
    for (const d of disks) await vx(['disk', 'remove', d]);
    for (const n of networks) await removeNetwork(n);
  } catch (e) { console.error(`could not clean up ${name}: ${(e as Error).message}`); }
}

async function freeMemory(): Promise<number> {
  const { memoryTotal, memoryInUse } = await worker();
  return memoryTotal - memoryInUse;
}

/** How many copies of this save, at most `wanted`, the worker has the memory for. Never less
 *  than one: opening that one explains what is wrong. */
export async function copiesThatFit(save: Save, wanted: number): Promise<number> {
  if (wanted === 1) return 1;
  const [{ shape }, free] = await Promise.all([vx(['point', 'get', save.point!]), freeMemory()]);
  return Math.max(1, Math.min(wanted, Math.floor((free - SPARE) / shape.memory)));
}

async function checkMemory(needed: number) {
  const free = await freeMemory();
  if (free < needed + SPARE) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    throw new Error(`not enough memory: a copy can use ${gb(needed)} GB and ${gb(free)} GB is free; close another copy first`);
  }
}

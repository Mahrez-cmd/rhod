// Copies: live machines started from a save.
import { setTimeout as sleep } from 'node:timers/promises';
import { hold } from './lock.ts';
import { pointsOf, type Save } from './timeline.ts';
import { callService, MISSING, NOT_NOW, poolRoom, vx, vxEnv, VxError, worker } from './vx.ts';

const LABEL = 'rhod=copy'; // marks the machines, disks and networks made here
const PREFIX = 'rhod-copy-';
// The guest service in helper/, and what its operations are called. The second is its name from before Rhod was called Rhod.
const HELPERS: Record<string, string> = { 'rhod-helper': 'rhod.Helper', 'rewind-helper': 'rewind.Helper' };
const SPARE = 512 * 1024 ** 2; // memory to leave free on the worker
const SPARE_STORAGE = 1024 ** 3; // to leave above virtax's reserve, for the machines that are no copies
const STORAGE_EACH = 256 * 1024 ** 2; // for a machine of a copy: 64 MB as it starts, and then what it writes

export type Copy = { id: string; ids: string[]; // ids: of every machine, in the order of the save
  name: string; address: string | null; startedInMs: number };

/** The save at row `index` of `rhod list`. */
export function saveByIndex(saves: Save[], index: number): Save {
  const save = saves[index - 1];
  if (!save) throw new Error(`there is no save ${index}; see rhod list`);
  if (save.status !== 'ready') throw new Error(`save ${index} failed, so it cannot be opened`);
  return save;
}

/** The last ready save at or before `at`. */
export function saveAt(saves: Save[], at: number): Save {
  const save = saves.filter((s) => s.status === 'ready' && s.askedAt <= at).at(-1);
  if (!save) throw new Error('there is no save at or before that time; see rhod list');
  return save;
}

/** "14:02:06", "14:02:06.250" or "2026-12-22 14:02:06", local time. A time alone is its latest occurrence. */
export function parseTime(text: string, now = Date.now()): number {
  const m = /^(?:(\d{4})-(\d\d)-(\d\d)[ T])?(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?$/.exec(text);
  const wrong = new Error(`--at must be a time such as 14:02:06, not ${text}`);
  if (!m || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) throw wrong;
  const d = new Date(now);
  if (m[1]) {
    d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) throw wrong; // such as 31 February
  }
  d.setHours(Number(m[4]), Number(m[5]), Number(m[6]), Number((m[7] ?? '0').padEnd(3, '0')));
  if (!m[1] && d.getTime() > now) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/** The next free name, and how to let go of it. Until then no other rhod of this user takes it, from
 *  whatever folder. Disks and networks count too: they may be left of a copy that crashed. */
async function nextName(): Promise<{ name: string; letGo: () => void }> {
  const lists = await Promise.all([copies(), labelled('disk'), labelled('network')]);
  for (let n = Math.max(0, ...lists.flat().map((x) => parseInt(x.name.slice(PREFIX.length), 10) || 0)) + 1; ; n++) {
    const name = PREFIX + n;
    const letGo = await hold(`${vxEnv().VIRTAX_API} ${name}`);
    if (!letGo) continue;
    // Another rhod may have opened this very copy and let go of the name since the lists were made.
    try { if (!(await copies()).some((m) => m.name === name)) return { name, letGo }; } catch (e) { letGo(); throw e; }
    letGo();
  }
}

async function copies(): Promise<any[]> {
  const { machines } = await vx(['machine', 'list', '--label', LABEL]);
  return machines.filter((m: any) => m.name.startsWith(PREFIX));
}

/** The disks or networks made here. */
async function labelled(kind: 'disk' | 'network'): Promise<any[]> {
  const all = (await vx([kind, 'list', '--label', LABEL]))[`${kind}s`];
  return all.filter((x: any) => x.name.startsWith(PREFIX));
}

async function findCopy(nameOrId: string): Promise<any> {
  const found = (await copies()).find((m) => m.name === nameOrId || m.id === nameOrId);
  if (!found) throw new Error(`there is no copy called ${nameOrId}`);
  return found;
}

/** Starts a copy: of every machine of the save, on networks of their own. When it fails, or `stop` aborts before it is ready, nothing of it is left.
 *  `diskOnly`: boots a new machine from the save's disks and leaves its memory out, to compare. */
export async function open(save: Save, freeze: boolean, stop?: AbortSignal, diskOnly = false): Promise<Copy> {
  const started = performance.now();
  const goOn = () => { if (stop?.aborted) throw new Error('stopped'); };
  const points = await getPoints(save);
  await Promise.all([checkMemory(memoryOf(points)), checkStorage(points.length)]);
  const { name, letGo } = await nextName();

  const disks: string[] = [], networks = new Map<string, string>(); // networks: the original's, and the copy's in its place
  const start = async (point: any, name: string): Promise<string> => {
    const args = [...(diskOnly ? sizeOf(point) : ['--point', point.id]), '--name', name, '--label', LABEL];
    let boot = '';
    for (const { name: device, disk } of point.disks) {
      goOn();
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
      if (!networks.has(d.network)) networks.set(d.network, (await vx(['network', 'create', '--name', firstOf(name), '--label', LABEL])).id);
      args.push('--net', `${d.name}=${networks.get(d.network)}`, '--egress', `${d.name}=none`);
      for (const known of d.names ?? []) args.push('--known-as', `${d.name}=${known}`);
    }
    goOn();
    const { id } = await vx(['machine', 'create', boot, ...args, '--wait', ...(diskOnly ? ['--', ...point.inside.args] : [])], 60_000);
    goOn();

    const helper = diskOnly ? undefined : helperOf(point);
    const done = helper ? await claim(id, helper, freeze) : { renamed: false, frozen: false };
    // A copy starts with the original's machine id.
    if (!done.renamed) await vx(['machine', 'exec', id, '--no-terminal', '--', 'sh', '-c',
      'cat /proc/sys/kernel/random/uuid | tr -d - > /etc/machine-id']);
    // Pauses the whole machine. SIGSTOP over exec would not do: Linux ignores it for
    // process 1, which is what the app is, when it comes from beside it.
    if (freeze && !done.frozen) await vx(['machine', 'pause', id, '--wait']);
    return id;
  };
  try {
    // The one that is asked comes last: what it needs is there by then.
    const ids: string[] = [];
    for (let i = points.length - 1; i >= 0; i--) ids.unshift(await start(points[i], i ? `${name}-${i + 1}` : name));
    const id = ids[0];
    const startedInMs = Math.round(performance.now() - started);

    const { shape } = await vx(['machine', 'get', id]);
    goOn();
    return { id, ids, name, address: shape.devices.find((d: any) => d.kind === 'net')?.address ?? null, startedInMs };
  } catch (e) {
    await discard(name, disks, [...networks.values()]);
    throw e;
  } finally { letGo(); }
}

/** What a machine started without the point has to be told: it takes the rest from its disks. */
function sizeOf({ inside, shape }: any): string[] {
  const secret = inside.envFrom.length || inside.files.length || Object.values(inside.env).some((v) => typeof v !== 'string');
  if (secret) throw new Error('a copy without memory cannot have the secrets of the original');
  return ['--cpus', String(shape.cpus), '--memory', String(shape.memory),
    ...inside.command.flatMap((word: string) => ['--command', word]),
    ...Object.entries(inside.env).flatMap(([k, v]) => ['--env', `${k}=${v}`])];
}

const helperOf = (of: any): string | undefined => (of.inside?.services ?? []).map((s: any) => s.service).find((s: string) => s in HELPERS);
const callHelper = (id: string, helper: string, what: string) => callService(id, helper, `/${HELPERS[helper]}/${what}`);

/** The helper in a copy has frozen the app and changed the machine id by itself. Tells it to stay
 *  frozen or to go on, and says what is still to be done from outside when it could not do it all. */
async function claim(id: string, helper: string, freeze: boolean): Promise<{ renamed: boolean; frozen: boolean }> {
  let why = 'it was never told that this is a copy';
  for (let i = 0; i < 20; i++) {
    try {
      const s = JSON.parse(await callHelper(id, helper, freeze ? 'Hold' : 'Resume'));
      if (s.copy) {
        if (s.problem) console.error(`the helper in the copy had a problem: ${s.problem}`);
        return { renamed: s.machineId !== '', frozen: s.frozen };
      }
    } catch (e) { why = (e as Error).message; } // it may not be listening yet, just after the start
    await sleep(100); // or it has not been told yet that this is a copy
  }
  console.error(`going on without the helper in the copy: ${why}`);
  return { renamed: false, frozen: false };
}

export async function resume(nameOrId: string): Promise<string> {
  const { name } = await findCopy(nameOrId);
  for (const m of (await copies()).filter((m) => partOf(m.name, firstOf(name)))) await resumeOne(m.id);
  return firstOf(name);
}

async function resumeOne(id: string) {
  const machine = await vx(['machine', 'get', id]);
  // Resuming a machine that runs already is refused; a copy without --freeze runs from the start.
  if (machine.phase === 'paused') await vx(['machine', 'resume', id, '--wait']);
  const helper = helperOf(machine);
  if (helper) await callHelper(id, helper, 'Resume');
}

/** Stops and removes one copy, or all of them, with their disks and networks. Returns the names. */
export async function close(nameOrId: string | null): Promise<string[]> {
  if (nameOrId !== null) {
    const name = firstOf((await findCopy(nameOrId)).name);
    await removeCopy(name);
    return [name];
  }
  const found = await copies();
  // One that cannot be removed must not keep the others.
  const names = [...new Set(found.map((m) => firstOf(m.name)))];
  await each(names, removeCopy);
  // And what a crash left behind.
  await each(await labelled('disk'), (d) => removeDisk(d.id));
  await each(await labelled('network'), (n) => removeNetwork(n.id));
  return names;
}

/** Does all of them, and only then fails if one did. */
async function each<T>(items: T[], work: (item: T) => Promise<unknown>) {
  const problems: string[] = [];
  for (const item of items) await work(item).catch((e) => { problems.push((e as Error).message); });
  if (problems.length) throw new Error([...new Set(problems)].join('; '));
}

const unlessMissing = (e: unknown) => { if (!(e instanceof VxError && e.code === MISSING)) throw e; };

// A copy of several machines is rhod-copy-1, rhod-copy-1-2 and so on.
const firstOf = (name: string) => name.split('-').slice(0, 3).join('-');
const partOf = (name: string, first: string) => name === first || name.startsWith(`${first}-`);

async function removeCopy(name: string) {
  await each((await copies()).filter((m) => partOf(m.name, name)), (m) => remove(m.id));
  await each((await labelled('network')).filter((n) => n.name === name), (n) => removeNetwork(n.id));
}

async function remove(id: string) {
  // --force: a paused machine cannot shut down by itself, and nothing in a copy is kept.
  // It may be gone already, when the page or another rhod closed it.
  await vx(['machine', 'stop', id, '--force', '--wait'], 60_000).catch(unlessMissing);
  await vx(['machine', 'remove', id, '--disks', 'all']).catch(unlessMissing);
}

const removeDisk = (id: string) => vx(['disk', 'remove', id]).catch(unlessMissing);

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
    await each([
      () => removeCopy(name),
      ...disks.map((d) => () => removeDisk(d)),
      ...networks.map((n) => () => removeNetwork(n)),
    ], (step) => step());
  } catch (e) { console.error(`could not clean up ${name}, try rhod close --all: ${(e as Error).message}`); }
}

const getPoints = (save: Save): Promise<any[]> => Promise.all(pointsOf(save).map((p) => vx(['point', 'get', p])));
const memoryOf = (points: any[]): number => points.reduce((sum, p) => sum + p.shape.memory, 0);

async function freeMemory(): Promise<number> {
  const { memoryTotal, memoryInUse } = await worker();
  return memoryTotal - memoryInUse;
}

/** How many copies of this save, at most `wanted`, the worker has the memory and storage for. Never less
 *  than one: opening that one explains what is wrong. */
export async function copiesThatFit(save: Save, wanted: number): Promise<number> {
  if (wanted === 1) return 1;
  const [points, free, storage] = await Promise.all([getPoints(save), freeMemory(), poolRoom()]);
  return Math.max(1, Math.min(wanted, Math.floor((free - SPARE) / memoryOf(points)), Math.floor((storage - SPARE_STORAGE) / STORAGE_EACH / points.length)));
}

async function checkMemory(needed: number) {
  const free = await freeMemory();
  if (free < needed + SPARE) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    throw new Error(`not enough memory: a copy can use ${gb(needed)} GB and ${gb(free)} GB is free; close another copy first`);
  }
}

/** Without storage the recorded machine stands still too, so a copy must not take the last of it. */
async function checkStorage(machines: number) {
  const room = await poolRoom();
  if (room >= SPARE_STORAGE + machines * STORAGE_EACH) return;
  throw new Error(`not enough storage: ${(Math.max(0, room) / 1024 ** 3).toFixed(1)} GB is left above what virtax keeps back, and a copy may only start with ${((SPARE_STORAGE + machines * STORAGE_EACH) / 1024 ** 3).toFixed(2)} GB, so that no other machine stands still`);
}

/** The copies that are there already: opened on purpose, by another search, or left by one that was killed. Also of a copy that only
 *  its disks or networks are left. */
export async function openNow(): Promise<string[]> {
  const lists = await Promise.all([copies(), labelled('disk'), labelled('network')]);
  return [...new Set(lists.flat().map((x) => firstOf(x.name)))].sort();
}

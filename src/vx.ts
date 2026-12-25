// Runs vx, the virtax command, and reads its JSON answers.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const NOT_NOW = 4; // vx's exit code for "not possible right now"
export const MISSING = 3; // and for "no such thing"

const USUAL = join(homedir(), '.local/bin/vx');
export const VX = process.env.RHOD_VX || (fs.existsSync(USUAL) ? USUAL : 'vx');
const KEY = join(homedir(), 'virtax-one/.virtax-state/api-key');

export function vxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (!env.RHOD_VX && !env.VIRTAX_API) throw new Error('Rhod does not know your cluster: export VIRTAX_API=ADDRESS, where its API answers');
  if (!env.RHOD_VX && !env.VIRTAX_API_KEY) {
    try { env.VIRTAX_API_KEY = fs.readFileSync(KEY, 'utf8').trim(); } catch {
      throw new Error(`there is no Virtax API key: set VIRTAX_API_KEY, or put the key in ${KEY}`);
    }
  }
  return env;
}

export class VxError extends Error {
  code: number | null; // null: killed because it took too long, or never started
  constructor(code: number | null, message: string) { super(message); this.code = code; }
}

/** A command's JSON answer. */
export async function vx(args: string[], timeoutMs = 20_000): Promise<any> {
  const out = await run(['--json', ...args], timeoutMs);
  try { return JSON.parse(out.toString()); } catch { return undefined; } // some commands answer nothing
}

/** Calls an operation of a guest service that takes nothing and answers with a text: a gRPC
 *  message whose field 1 is a string. vx passes the message on as bytes. It sends none at all when
 *  its input is empty, which is no valid call, so the request is an empty text. */
export async function callService(machine: string, service: string, method: string, timeoutMs = 10_000): Promise<string> {
  const out = await run(['machine', 'call', machine, service, method], timeoutMs, Buffer.from([0x0a, 0]));
  let at = 1, length = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = out[at++];
    if (out[0] !== 0x0a || byte === undefined) throw new Error(`${service} gave an answer that is not a text`);
    length |= (byte & 0x7f) << shift;
    if (byte < 0x80) break;
  }
  return out.subarray(at, at + length).toString();
}

function run(args: string[], timeoutMs: number, input?: Buffer): Promise<Buffer> {
  const name = args.filter((a) => a !== '--json').slice(0, 2).join(' ');
  return new Promise((ok, no) => {
    // detached: Ctrl-C in the terminal reaches rhod only, which lets vx finish.
    const p = spawn(VX, args, { env: vxEnv(), detached: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    p.stdin?.on('error', () => {}); // vx ended without reading it: its exit code says why
    p.stdin?.end(input);
    const parts: Buffer[] = [];
    let err = '', late = false;
    p.stdout!.on('data', (d) => { parts.push(d); });
    p.stderr!.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { late = true; p.kill('SIGKILL'); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); no(new VxError(null, (e as NodeJS.ErrnoException).code === 'ENOENT' ? `vx is not installed at ${USUAL} or on the PATH; run ./setup.sh` : `could not run vx: ${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (late) return no(new VxError(null, `vx ${name} took over ${timeoutMs / 1000} s`));
      const out = Buffer.concat(parts);
      if (code === 0) return ok(out);
      let answer: any;
      try { answer = JSON.parse(out.toString()); } catch { /* not JSON: a failure's text, handled below */ }
      no(new VxError(code, `vx ${name}: ${answer?.reason ?? answer?.why ?? (err.trim() || out.toString().trim() || `exit ${code}`)}`));
    });
  });
}

/** The id of the one machine with this name (vx itself takes only ids). */
export async function machineId(name: string): Promise<string> {
  return (await findMachine(name)).id;
}

export async function findMachine(name: string): Promise<{ id: string; phase: string }> {
  const { machines } = await vx(['machine', 'list']);
  const found = machines.filter((m: any) => m.name === name || m.id === name);
  if (found.length !== 1) throw new Error(found.length ? `${found.length} machines are called ${name}: give the id` : `no machine is called ${name}`);
  return found[0];
}

/** Where a machine answers on the cluster's network. */
export async function machineAddress(id: string): Promise<string> {
  const { shape } = await vx(['machine', 'get', id]);
  const address = shape.devices.find((d: any) => d.kind === 'net')?.address;
  if (!address) throw new Error('the machine has no network address');
  return address;
}

/** What the pool can still take, in bytes. Virtax keeps a reserve for new disks and points: when no more than
 *  that is free, the writes of every machine wait, and a machine that waits cannot even be stopped. */
export async function poolRoom(): Promise<number> {
  const [{ poolFree }, { reserve }] = await Promise.all([worker(), vx(['cluster', 'pool'])]);
  return poolFree - reserve;
}

/** Whether every worker runs a Virtax that takes any number of points of a running machine, as from 0.1.20 on. Virtax does not say
 *  its version, but each worker says which rules it can apply: up to 9 in 0.1.19 and 0.1.20, up to 10 in 0.1.21. 0.1.20 is known by
 *  the name of its build. Anything else is taken for an older one. */
export async function anyNumberOfPoints(): Promise<boolean> {
  const { members } = await vx(['node', 'list']);
  const workers = members.filter((m: any) => m.kind === 'worker');
  const all = await Promise.all(workers.map((m: any) => vx(['node', 'get', m.name])));
  return all.length > 0 && all.every((w) => w.applies?.to >= 10 || w.build === BUILD_0_1_20);
}
const BUILD_0_1_20 = 'd9ad17fef3331ffd'; // "cluster" in the manifest.json of that release

/** The cluster's worker, with its memory and pool sizes in bytes. */
export async function worker(): Promise<{ memoryTotal: number; memoryInUse: number; poolFree: number }> {
  const { members } = await vx(['node', 'list']);
  const found = members.find((m: any) => m.kind === 'worker');
  if (!found) throw new Error('the cluster has no worker; see vx node list');
  return vx(['node', 'get', found.name]);
}

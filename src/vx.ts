// Runs vx, the virtax command, and reads its JSON answers.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const NOT_NOW = 4; // vx's exit code for "not possible right now"
export const MISSING = 3; // and for "no such thing"

export const VX = process.env.REWIND_VX ?? join(homedir(), '.local/bin/vx');

export function vxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  env.VIRTAX_API ??= '10.0.2.15';
  if (!env.REWIND_VX) env.VIRTAX_API_KEY ??= fs.readFileSync(join(homedir(), 'virtax-one/.virtax-state/api-key'), 'utf8').trim();
  return env;
}

export class VxError extends Error {
  code: number | null; // null: killed because it took too long, or never started
  constructor(code: number | null, message: string) { super(message); this.code = code; }
}

export function vx(args: string[], timeoutMs = 20_000): Promise<any> {
  return new Promise((ok, no) => {
    // detached: Ctrl-C in the terminal reaches rewind only, which lets vx finish.
    const p = spawn(VX, ['--json', ...args], { env: vxEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', late = false;
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { late = true; p.kill('SIGKILL'); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); no(new VxError(null, `could not run vx: ${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (late) return no(new VxError(null, `vx ${args[0]} ${args[1]} took over ${timeoutMs / 1000} s`));
      let answer: any;
      try { answer = JSON.parse(out); } catch { /* not JSON: a failure's text, handled below */ }
      if (code === 0) return ok(answer);
      no(new VxError(code, `vx ${args[0]} ${args[1]}: ${answer?.reason ?? answer?.why ?? (err.trim() || out.trim() || `exit ${code}`)}`));
    });
  });
}

/** The id of the one machine with this name (vx itself takes only ids). */
export async function machineId(name: string): Promise<string> {
  const { machines } = await vx(['machine', 'list']);
  const found = machines.filter((m: any) => m.name === name || m.id === name);
  if (found.length !== 1) throw new Error(found.length ? `${found.length} machines are called ${name}: give the id` : `no machine is called ${name}`);
  return found[0].id;
}

/** Where a machine answers on the cluster's network. */
export async function machineAddress(id: string): Promise<string> {
  const { shape } = await vx(['machine', 'get', id]);
  const address = shape.devices.find((d: any) => d.kind === 'net')?.address;
  if (!address) throw new Error('the machine has no network address');
  return address;
}

/** The cluster's worker, with its memory and pool sizes in bytes. */
export async function worker(): Promise<{ memoryTotal: number; memoryInUse: number; poolFree: number }> {
  const { members } = await vx(['node', 'list']);
  const { name } = members.find((m: any) => m.kind === 'worker');
  return vx(['node', 'get', name]);
}

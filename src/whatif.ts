// Opens copies of one healthy save, gives each the same requests and a different ordinary fault, and
// checks afterwards which of them broke.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Answer } from './probe.ts';
import { withCopy } from './probe.ts';
import type { LoggedRequest } from './requests.ts';
import type { Save } from './timeline.ts';
import { vx } from './vx.ts';

const OUTAGE_MS = 3000; // how long a freeze and a lost network last
const TRY_MS = 10_000; // the app ignores a seq it has applied, so asking again does no harm

const inside = (id: string, script: string) => vx(['machine', 'exec', id, '--no-terminal', '--', 'sh', '-c', script]);

/** What can happen to a machine. Each is over when it returns, but for the full disk, which stays full. */
const FAULTS: Record<string, (id: string) => Promise<unknown>> = {
  'crash and restart': async (id) => {
    await vx(['machine', 'stop', id, '--force', '--wait'], 60_000);
    await vx(['machine', 'start', id, '--wait'], 60_000);
  },
  'freeze for 3 s': async (id) => {
    await vx(['machine', 'pause', id, '--wait']);
    await sleep(OUTAGE_MS);
    await vx(['machine', 'resume', id, '--wait']);
  },
  'no network for 3 s': async (id) => {
    // busybox shows every route whatever it is asked for, and prints "onlink" but does not take it back.
    await inside(id, 'ip route | grep "^default" | sed "s/ onlink//" > /tmp/route && [ -s /tmp/route ] && ip route del default');
    await sleep(OUTAGE_MS);
    await inside(id, 'ip route add $(cat /tmp/route)');
  },
  // fallocate takes what is free, dd the last blocks; then nothing more can be written.
  'full disk': (id) => inside(id, 'n=$(df -k / | tail -1 | awk \'{print $4}\'); fallocate -l ${n}k /full 2>/dev/null; dd if=/dev/zero of=/full2 bs=4k 2>/dev/null; ! echo x > /full3 2>/dev/null'),
};

export type Outcome = { fault: string; machine: number; answer: Answer; refused: number; sent: number }; // machine: which of the save's; -1 for no fault

export type WhatIfOptions = { save: Save; requests: LoggedRequest[]; path: string; sendTo: string; port: number; stop: AbortSignal; onOutcome: (o: Outcome) => void };

export async function whatIf({ save, requests, path, sendTo, port, stop, onOutcome }: WhatIfOptions) {
  const run = (fault: string, machine: number) => withCopy(save, port, stop, false, async (ask, ids) => {
    const before = await ask(path);
    if (before.status !== 200) throw new Error('this save is already broken; choose an earlier one');
    // Rejects when the fault could not be caused or undone: a copy left without its network would never answer.
    let fail: (e: Error) => void;
    const failed = new Promise<never>((_, no) => { fail = no; });
    failed.catch(() => {});
    let refused = 0, happening: Promise<unknown> = Promise.resolve();
    for (const [i, request] of requests.entries()) {
      // A third of the way in, while the rest go on arriving.
      if (i === Math.floor(requests.length / 3) && machine >= 0) {
        happening = FAULTS[fault](ids[machine]).catch((e) => fail(new Error(`could not cause "${fault}": ${e.message}`)));
        // Filling the disk can take longer than the rest of the requests, which would then all find room.
        if (fault === 'full disk') await Promise.race([failed, happening]);
      }
      const { status } = await Promise.race([failed, ask(sendTo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.body) }, TRY_MS)]);
      if (status !== 200) refused++;
    }
    await happening;
    const answer = await Promise.race([failed, ask(path, undefined, TRY_MS)]);
    onOutcome({ fault, machine, answer, refused, sent: requests.length });
    return answer.status;
  });
  if (await run('no fault', -1) !== 200) throw new Error('a copy breaks without any fault, so these say nothing; choose an earlier save or a lower --count');
  for (const fault of Object.keys(FAULTS)) {
    for (let machine = 0; machine <= (save.others ?? []).length; machine++) await run(fault, machine);
  }
}

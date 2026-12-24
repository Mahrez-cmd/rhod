// A process of its own that lets machines go on when the recorder that paused them cannot: because it was killed, or hangs.
// The recorder writes "hold ID ID" to it before it pauses machines, and "done" when they run again. The end of its input means that the
// recorder is gone, however it ended.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { MISSING, vx, VxError } from './vx.ts';

const TOO_LONG = Number(process.env.RHOD_HOLD_LIMIT_MS ?? 15_000);
const WATCH_MS = 5000; // the recorder's own pause can still be on its way when it dies

export type Guard = { hold: (ids: string[]) => Promise<void>; done: () => void; end: () => void };

export async function startGuard(): Promise<Guard> {
  // detached: a signal to the recorder's group, such as Ctrl-C, does not reach it.
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', import.meta.filename], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  let gone = false;
  p.on('exit', () => { gone = true; });
  p.stdin.on('error', () => { gone = true; });
  const answers = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  await answers.next(); // it is up
  return {
    hold: async (ids) => {
      if (!gone) p.stdin.write(`hold ${ids.join(' ')}\n`);
      // Nothing is paused before it knows.
      if (gone || (await answers.next()).done) throw new Error('the process that watches over paused machines is gone; start rhod record again');
    },
    done: () => { if (!gone) p.stdin.write('done\n'); },
    end: () => { p.stdin.end(); p.unref(); },
  };
}

async function letGo(ids: string[], why: string) {
  const until = Date.now() + WATCH_MS;
  await Promise.all(ids.map(async (id) => {
    for (let last = ''; Date.now() < until || last === 'paused'; await sleep(200)) {
      try {
        last = (await vx(['machine', 'get', id])).phase;
        if (last !== 'paused') continue;
        await vx(['machine', 'resume', id, '--wait']);
        last = 'running';
        console.error(`rhod: ${why}, so ${id} was let go on`);
      } catch (e) { if (e instanceof VxError && e.code === MISSING) return; } // otherwise again, for as long as it stands still
    }
  }));
}

if (process.argv[1] === import.meta.filename) {
  let held: string[] = [], timer: NodeJS.Timeout | undefined;
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => {}); // it ends with its input
  console.log('up');
  for await (const line of createInterface({ input: process.stdin })) {
    const [word, ...ids] = line.split(' ');
    clearTimeout(timer);
    held = word === 'hold' ? ids : [];
    if (word !== 'hold') continue;
    timer = setTimeout(() => letGo(ids, `they were held for over ${TOO_LONG / 1000} s`), TOO_LONG);
    process.stdout.write('ok\n');
  }
  clearTimeout(timer);
  process.stdout.on('error', () => {});
  if (held.length) await letGo(held, 'the recorder ended while it held them');
}

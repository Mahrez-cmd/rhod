#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { record } from '../src/recorder.ts';
import { readTimeline, type Save } from '../src/timeline.ts';

const FILE = process.env.REWIND_TIMELINE ?? join(import.meta.dirname, '../run/timeline.json');
const HELP = `Usage:
  rewind record --machine NAME [--every 5s] [--keep 60]   save the machine on a timer; Ctrl-C stops
  rewind list                                             show the saves, oldest first`;

function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text);
  const ms = m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[m[2] as 'ms' | 's' | 'm'] : NaN;
  if (!(ms >= 100)) throw new Error(`--every must be a time such as 5s or 1m, not ${text}`);
  return ms;
}

function time(ms: number): string {
  const d = new Date(ms), two = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)}`;
}

function list(saves: Save[]) {
  if (!saves.length) return console.log('No saves.');
  const w = String(saves.length).length < 3 ? 3 : String(saves.length).length;
  console.log(`${'#'.padStart(w)}  ${'TIME'.padEnd(23)}  STATUS`);
  saves.forEach((s, i) => console.log(`${String(i + 1).padStart(w)}  ${time(s.askedAt)}  ${s.status}`));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list') {
    parseArgs({ args, options: {} });
    return list(readTimeline(FILE));
  }
  if (command === 'record') {
    const { values: v } = parseArgs({ args, options: {
      machine: { type: 'string' }, every: { type: 'string', default: '5s' }, keep: { type: 'string', default: '60' },
    } });
    const keep = Number(v.keep);
    if (!v.machine) throw new Error('--machine is needed');
    if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a whole number from 1');
    const stop = new AbortController();
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.on(s, () => { if (!stop.signal.aborted) console.log('\nstopping, after the save in hand'); stop.abort(); });
    }
    return record({ machine: v.machine, everyMs: duration(v.every!), keep, file: FILE, stop: stop.signal });
  }
  console.log(HELP);
  if (command && command !== 'help' && command !== '--help') process.exitCode = 2;
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });

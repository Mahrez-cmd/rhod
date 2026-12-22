#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { bisect, requestsBetween } from '../src/bisect.ts';
import { close, open, parseTime, resume, saveAt, saveByIndex } from '../src/copies.ts';
import { record } from '../src/recorder.ts';
import { readTimeline, type Save } from '../src/timeline.ts';

const FILE = process.env.REWIND_TIMELINE ?? join(import.meta.dirname, '../run/timeline.json');
const LOG = join(import.meta.dirname, '../run/requests.jsonl');
const HELP = `Usage:
  rewind record --machine NAME [--every 5s] [--keep 60]   save the machine on a timer; Ctrl-C stops
  rewind list                                             show the saves, oldest first
  rewind open --at 14:02:06 | --index N [--freeze]        start a copy from the last save at or before a time, or save N
  rewind resume COPY                                      let a frozen copy run
  rewind close COPY | --all                               stop and remove a copy, or every copy
  rewind bisect [--from N] [--to N] [--path /verify]      find the two saves between which the machine broke
                [--port 8080] [--log FILE]`;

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

/** Aborts on Ctrl-C, so that work in hand can be finished or cleaned up. */
function onStop(message: string): AbortSignal {
  const stop = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(s, () => { if (!stop.signal.aborted) console.log(`\n${message}`); stop.abort(); });
  }
  return stop.signal;
}

async function runBisect(from: string, to: string | undefined, path: string, port: number, log: string) {
  const all = readTimeline(FILE);
  const a = Number(from), b = to === undefined ? all.length : Number(to);
  if (![a, b].every(Number.isInteger) || a < 1 || b > all.length || a > b) throw new Error('--from and --to must be rows of rewind list');
  const saves = all.slice(a - 1, b).filter((s) => s.status === 'ready');
  const row = (s: Save) => all.indexOf(s) + 1;
  const started = performance.now();
  let checks = 0;
  const { good, bad } = await bisect({ saves, path, port, stop: onStop('stopping, and removing the copy'), onCheck: ({ save, healthy, status }) => {
    checks++;
    console.log(`save ${String(row(save)).padStart(3)}  ${time(save.askedAt)}  ${healthy ? 'healthy' : 'broken '}  (${status})`);
  } });
  console.log(`\nIt broke between save ${row(good)} (${time(good.askedAt)}) and save ${row(bad)} (${time(bad.askedAt)}).`);
  console.log(`Checked ${checks} of ${saves.length} saves in ${((performance.now() - started) / 1000).toFixed(0)} s.`);
  const sent = requestsBetween(log, good, bad);
  console.log(sent.length
    ? `Requests sent in between: seq ${sent[0].seq} to ${sent.at(-1)!.seq} (${sent.length} of them).`
    : `No requests from that time in ${log}.`);
  console.log(`Last healthy moment: rewind open --index ${row(good)}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list') {
    parseArgs({ args, options: {} });
    return list(readTimeline(FILE));
  }
  if (command === 'open') {
    const { values: v } = parseArgs({ args, options: {
      at: { type: 'string' }, index: { type: 'string' }, freeze: { type: 'boolean', default: false },
    } });
    if ((v.at === undefined) === (v.index === undefined)) throw new Error('give either --at or --index');
    const saves = readTimeline(FILE);
    const save = v.at !== undefined ? saveAt(saves, parseTime(v.at)) : saveByIndex(saves, Number(v.index));
    const copy = await open(save, v.freeze!);
    console.log(`${copy.name}  ${copy.address ?? 'no address'}  started in ${(copy.startedInMs / 1000).toFixed(2)} s${v.freeze ? ', frozen' : ''}`);
    console.log(`from save ${saves.indexOf(save) + 1}, ${time(save.askedAt)}`);
    return;
  }
  if (command === 'resume') {
    const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
    if (positionals.length !== 1) throw new Error('give the name of one copy');
    return console.log(`${await resume(positionals[0])} is running`);
  }
  if (command === 'close') {
    const { values: v, positionals } = parseArgs({ args, options: { all: { type: 'boolean', default: false } }, allowPositionals: true });
    if (positionals.length !== (v.all ? 0 : 1)) throw new Error('give the name of one copy, or --all');
    const names = await close(v.all ? null : positionals[0]);
    return console.log(names.length ? `closed ${names.join(', ')}` : 'no copies are open');
  }
  if (command === 'bisect') {
    const { values: v } = parseArgs({ args, options: {
      from: { type: 'string', default: '1' }, to: { type: 'string' },
      path: { type: 'string', default: '/verify' }, port: { type: 'string', default: '8080' }, log: { type: 'string', default: LOG },
    } });
    return runBisect(v.from!, v.to, v.path!, Number(v.port), v.log!);
  }
  if (command === 'record') {
    const { values: v } = parseArgs({ args, options: {
      machine: { type: 'string' }, every: { type: 'string', default: '5s' }, keep: { type: 'string', default: '60' },
    } });
    const keep = Number(v.keep);
    if (!v.machine) throw new Error('--machine is needed');
    if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a whole number from 1');
    return record({ machine: v.machine, everyMs: duration(v.every!), keep, file: FILE, stop: onStop('stopping, after the save in hand') });
  }
  console.log(HELP);
  if (command && command !== 'help' && command !== '--help') process.exitCode = 2;
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });

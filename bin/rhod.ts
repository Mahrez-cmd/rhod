#!/usr/bin/env -S node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compare, type Said } from '../src/answers.ts';
import { bisect, NothingBroken } from '../src/bisect.ts';
import { blame, recheck, replayFails } from '../src/blame.ts';
import { close, copiesThatFit, open, openNow, parseTime, resume, saveAt, saveByIndex } from '../src/copies.ts';
import { journalFile } from '../src/journal.ts';
import { record } from '../src/recorder.ts';
import { match, show } from '../src/match.ts';
import { savePage, servePage } from '../src/page.ts';
import { inTurns, withCopy } from '../src/probe.ts';
import { readRequests, requestsBetween, type LoggedRequest } from '../src/requests.ts';
import { vx } from '../src/vx.ts';
import { apply, parseFix, suggest, tryFixes, type Fix } from '../src/fix.ts';
import { say, verify, type Verified } from '../src/verify.ts';
import { whatIf } from '../src/whatif.ts';
import { blameFile, foundFile, readJson, readTimeline, writeJson, type Blamed, type Found, type Save } from '../src/timeline.ts';

const FILE = process.env.RHOD_TIMELINE ?? join(import.meta.dirname, '../run/timeline.json');
const LOG = join(import.meta.dirname, '../run/requests.jsonl');
const HELP = `Usage:
  rhod record --machine NAME [--every 5s] [--keep 60]   save the machine on a timer; Ctrl-C stops
                [--proxy 8081] [--port 8080]            --proxy: write down every request sent there, for blame, and
                                                          also save when the app answers 500 or above, or not at all
                                                          --machine again: save several at one moment; the first is the one to ask
  rhod list                                             show the saves, oldest first
  rhod open --at 14:02:06 | --index N [--freeze]        start a copy from the last save at or before a time, or save N
  rhod resume COPY                                      let a frozen copy run
  rhod close COPY | --all                               stop and remove a copy, or every copy
  rhod bisect [--from N] [--to N] [--path /verify]      find the two saves between which the machine broke
                [--ways 4] [--port 8080] [--log FILE]           --ways: how many copies to check at once
                [--all]                                         check every save, and list every break: also one that went away
                [--check COMMAND]                               instead of --path: 0 is healthy, 1 broken; the copy is at $RHOD_URL
  rhod blame [--good N --bad N] [--send-to /transfer]   name the request that broke it, by replaying the log on a copy
                [--state COMMAND | /PATH]                       only if replays end in what the broken save holds: what this prints
                                                                  about a copy, at $RHOD_URL, has to be the same
                [--verify] [--ways 4]                           then test that: with and without it, and what it needs before it
  rhod whatif --index N [--count 40]                    cause ordinary faults in copies of save N, and see which break it
  rhod fix --try FIX [--try FIX ...] [--good N --bad N] try fixes of yours on copies, with the requests that broke it
                block='{"from":4}' | file=HERE:/THERE | run=COMMAND | restart
  rhod apply FIX --machine NAME                         make the change to the real machine, after asking
  open, bisect and blame take --disk-only: copies that boot from the disks of a save, without its memory
  rhod page [--port 8082] | --save FILE                 show the saves and the search in a browser, or save that as a file`;

function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(text);
  const ms = m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[m[2] as 'ms' | 's' | 'm'] : NaN;
  if (!(ms >= 100)) throw new Error(`--every must be a time such as 5s or 1m, not ${text}`);
  return ms;
}

function portNumber(option: string, text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`--${option} must be a port, from 1 to 65535`);
  return n;
}

function time(ms: number): string {
  const d = new Date(ms), two = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${two(d.getMilliseconds(), 3)}`;
}

function list(saves: Save[]) {
  if (!saves.length) return console.log('No saves.');
  const w = String(saves.length).length < 3 ? 3 : String(saves.length).length;
  console.log(`${'#'.padStart(w)}  ${'TIME'.padEnd(23)}  STATUS`);
  saves.forEach((s, i) => console.log(`${String(i + 1).padStart(w)}  ${time(s.askedAt)}  ${s.status}${s.error ? `  ${s.error}` : ''}`));
}

/** Aborts on Ctrl-C, so that work in hand can be finished or cleaned up. A second Ctrl-C quits at once. */
function onStop(message: string): AbortSignal {
  const stop = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(s, () => {
      if (stop.signal.aborted) {
        console.error('\nquitting now; rhod close --all removes any copy that is left');
        process.exit(130);
      }
      console.log(`\n${message} (Ctrl-C again to quit at once)`);
      stop.abort();
    });
  }
  return stop.signal;
}

const AT_ONCE = 4;  // copies that try blame's answer again, when there is room for them and no --ways
const REPLAYS = 3; // before blame gives up on a failure that does not come back
const SEARCH = {
  path: { type: 'string', default: '/verify' }, port: { type: 'string', default: '8080' }, log: { type: 'string' }, check: { type: 'string' },
  ways: { type: 'string' }, 'disk-only': { type: 'boolean', default: false },
} as const;

type Where = { path: string; port: number; log?: string; ways: number; again: number; diskOnly: boolean; stop: AbortSignal };

/** What the recorder wrote down, if this save was made with --proxy; else the log of numbered requests. */
const logFor = (where: { log?: string }, good: Save) => where.log ?? (good.holds !== undefined ? journalFile(FILE) : LOG);

const row = (all: Save[], s: Save) => all.indexOf(s) + 1;
const secondsSince = (start: number) => `${((performance.now() - start) / 1000).toFixed(0)} s`;

async function runBisect(all: Save[], from: number, to: number, { path, port, ways, again: atOnce, diskOnly, stop }: Where, every = false) {
  if (!Number.isInteger(ways) || ways < 1 || ways > 16) throw new Error('--ways must be from 1 to 16');
  if (!all.length) throw new Error('there are no saves yet; make some with rhod record');
  if (![from, to].every(Number.isInteger) || from < 1 || to > all.length || from > to) throw new Error('--from and --to must be rows of rhod list');
  const saves = all.slice(from - 1, to).filter((s) => s.status === 'ready');
  const started = performance.now();
  const checks: NonNullable<Found['checks']> = [];
  const store = (found: Found) => writeJson(foundFile(FILE), { path, port, diskOnly, all: every, ...found, checks });
  store({});
  const found = await bisect({ saves, ways, path, port, stop, diskOnly, all: every, onRound: (round, copies) => {
    if (ways > 1) console.log(`round ${round}: ${copies} ${copies === 1 ? 'copy' : 'copies at once'}`);
  }, onCheck: ({ save, healthy, status }) => {
    checks.push({ point: save.point!, healthy });
    store({}); // the page shows the search as it goes
    console.log(`save ${String(row(all, save)).padStart(3)}  ${time(save.askedAt)}  ${healthy ? 'healthy' : 'broken '}  (${status})`);
  } });
  const { good, bad, breaks } = found;
  // Once more, each on a new copy: a check that comes and goes would lead the search astray.
  const again = await inTurns([good, bad], () => copiesThatFit(good, Math.min(2, atOnce)), askAgain);
  store({ good: good.point!, bad: bad.point! });
  console.log(`\nIt broke between save ${row(all, good)} (${time(good.askedAt)}) and save ${row(all, bad)} (${time(bad.askedAt)}).`);
  console.log(`Checked ${checks.length} of ${saves.length} saves in ${ways > 1 ? `${found.rounds} rounds, ` : ''}${secondsSince(started)}.`);
  if (breaks.length > 1 || breaks[0].healed) {
    console.log(`It was ${breaks.length === 1 ? 'broken only for a while' : `broken ${breaks.length} times`}${every ? '' : ', as far as these saves show; --all checks every one'}:`);
    for (const b of breaks) console.log(`  ${b.good ? `healthy at save ${row(all, b.good)}, ` : ''}broken at save ${row(all, b.bad)}, ${b.healed ? `healthy again at save ${row(all, b.healed)}` : 'and from then on'}${every && b.good && b.bad !== bad ? `: rhod blame --good ${row(all, b.good)} --bad ${row(all, b.bad)}` : ''}`);
  }
  if (again[0] !== 200 || again[1] === 200) console.log(`warning: asked again, save ${again[0] !== 200 ? `${row(all, good)} is broken` : `${row(all, bad)} is healthy`}. So this failure comes and goes, and it may have begun somewhere else.`);
  return found;

  async function askAgain(save: Save) { return (await withCopy(save, port, stop, diskOnly, (ask) => ask(path))).status; }
}

/** The pair of saves to look between: the ones given, what the last bisect found, or a new bisect. */
async function pairForBlame(all: Save[], good: string | undefined, bad: string | undefined, where: Where) {
  if ((good === undefined) !== (bad === undefined)) throw new Error('give both --good and --bad, or neither');
  if (good !== undefined && bad !== undefined) {
    const pair = { good: saveByIndex(all, rowNumber('good', good)), bad: saveByIndex(all, rowNumber('bad', bad)) };
    if (pair.good.askedAt >= pair.bad.askedAt) throw new Error('--good must be an earlier save than --bad');
    return pair;
  }
  const found = readJson<Found>(foundFile(FILE));
  const [g, b] = [found?.good, found?.bad].map((p) => all.find((s) => p && s.point === p));
  // Another health check may have broken at another moment.
  if (g && b && found!.path === where.path && found!.port === where.port && !found!.diskOnly === !where.diskOnly) {
    console.log(`Using the last bisect: it broke between save ${row(all, g)} and save ${row(all, b)}.`);
    return { good: g, bad: b };
  }
  const pair = await runBisect(all, 1, all.length, where);
  console.log();
  return pair;
}

async function runBlame(good: string | undefined, bad: string | undefined, sendTo: string, where: Where, test = false, state?: string) {
  const all = readTimeline(FILE);
  let pair;
  try { pair = await pairForBlame(all, good, bad, where); } catch (e) {
    if (!(e instanceof NothingBroken)) throw e;
    return console.log(`Nothing to look for: ${e.message}`);
  }
  // 2 s earlier than the save, for requests that were on their way when it was taken.
  const log = logFor(where, pair.good), requests = requestsBetween(log, pair.good, pair.bad, 2000);
  if (!requests.length) throw new Error(`there are no requests from that time in ${log}`);
  const word = requests[0].sent ? 'Request' : 'Seq';
  console.log(`Replaying ${word.toLowerCase()} ${requests[0].seq} to ${requests.at(-1)!.seq} on a copy of save ${row(all, pair.good)} (${time(pair.good.askedAt)}).`);
  let matched: Blamed['matched'];
  if (state) {
    if (!requests[0].sent || pair.bad.holds === undefined) throw new Error('--state needs saves made with rhod record --proxy, which know the last request that they hold');
    const from = performance.now(), m = await match({ ...pair, requests, state, sendTo, ...where, room: (save) => copiesThatFit(save, where.ways) });
    matched = { same: m.same, of: m.of, lines: m.lines, ...(m.differ.length && { differ: m.differ.slice(0, 3) }) };
    const real = `save ${row(all, pair.bad)}`;
    if (m.same < m.of) {
      writeJson(blameFile(FILE), { good: pair.good.point, bad: pair.bad.point, request: null, matched } as Blamed);
      console.log(`\nNOT PROVEN: ${m.of - m.same} of ${m.of} replays of all ${requests.length} did not end in what ${real} of the real machine holds, so no request is named.`);
      return console.log(`${show(m.differ, 'real', 'copy')}${m.lost ? `\n  and ${m.lost} more lines` : ''}\nSomething played a part that is not in the recording, or not in this order.`);
    }
    console.log(`The replay is true to what happened: ${m.same} of ${m.of} replays of all ${requests.length} ended in just what ${real} of the real machine holds, by --state (${m.lines} ${m.lines === 1 ? 'line' : 'lines'}, ${secondsSince(from)}).`);
  }
  const started = performance.now();
  let after = '';
  let result = await blame({ good: pair.good, requests, sendTo, ...where }), tries = 1;
  // The save after them is broken, so when a replay is not, that is worth another look.
  const said: Said[][] = [result.said];
  while (!result.culprit && tries < REPLAYS) { result = await blame({ good: pair.good, requests, sendTo, ...where }); said.push(result.said); tries++; }
  const { culprit, answer, replayed, differed } = result;
  const summary = `Replayed ${replayed} of ${requests.length} requests in ${secondsSince(started)}.`;
  // Named only when it holds on new copies too.
  const again = culprit && await recheck(requests.slice(0, replayed), { good: pair.good, sendTo, ...where }, () => copiesThatFit(pair.good, where.again));
  // The copies that had no health checks in between, as the real machine had none, if there are such.
  const { text: compared, answers } = answersSaid(requests.slice(0, replayed), again ? again.said : said);
  const tested = again ? { copies: again.copies, lost: again.lost, with: again.with, without: again.without } : undefined;
  if (again && again.verdict !== 'confirmed') {
    const counts = `on ${again.copies} new copies the check said broken ${say(again.with)} times with it and ${say(again.without)} without`;
    const unsure = `${again.verdict}: it failed after ${word.toLowerCase()} ${culprit.seq}, but ${counts}. So no request is named.`;
    writeJson(blameFile(FILE), { good: pair.good.point, bad: pair.bad.point, request: null, suspect: { seq: culprit.seq, body: culprit.body }, span: { of: requests.length, at: replayed - 1, needs: [] }, again: tested, matched, answers, unsure } as Blamed);
    return console.log(`\n${unsure}\n${again.lost ? `On ${again.lost} of ${again.copies} copies a request got no answer, though the real app had answered it, so they did not do what it did.` : {
      'NOT REPRODUCED': 'It failed once and not again.',
      'NOT THIS REQUEST': 'It fails without that request too, so something else leads to it, such as time that passes.',
      INCONCLUSIVE: 'The check or the failure comes and goes. A check that sees the failure every time would help.',
    }[again.verdict]}\n${compared}${summary}`);
  }
  const blamed = { good: pair.good.point, bad: pair.bad.point, matched, answers, again: tested, ...(culprit && { span: { of: requests.length, at: replayed - 1, needs: [] } }), request: culprit && { seq: culprit.seq, sentAt: culprit.sentAt, body: culprit.body } } as Blamed;
  writeJson(blameFile(FILE), blamed);
  if (culprit) {
    console.log(`\n${word} ${culprit.seq} triggers the failure, sent at ${time(culprit.sentAt)}:`);
    console.log(`  ${JSON.stringify(culprit.body)}`);
    console.log(where.path.startsWith('$ ') ? `After it, the check said: ${answer.text}` : `After it, ${where.path} answered ${answer.status} ${answer.text}`);
    console.log(`Checked again on ${again!.copies} new copies: broken ${say(again!.with)} times with it, ${say(again!.without)} without.`);
    after = suggestion(culprit, log, [
      ...(good !== undefined ? ['--good', good, '--bad', bad!] : []), ...(sendTo !== '/transfer' ? ['--send-to', sendTo] : []),
      ...(where.path.startsWith('$ ') ? ['--check', where.path.slice(2)] : where.path !== SEARCH.path.default ? ['--path', where.path] : []), ...(String(where.port) !== SEARCH.port.default ? ['--port', String(where.port)] : []),
      ...(where.log ? ['--log', where.log] : [])]);
    if (tries > 1) console.log(`Only the ${tries === 2 ? 'second' : 'third'} replay failed, so it does not always.`);
  } else console.log(`\nNot reproduced: the copy was healthy after every request, in ${tries} of ${tries} replays. Timing, chance or something that is not in the log may play a part.`);
  if (differed.length && !answers) console.log(`The copy answered ${differed.length} of them with another status than the original did, so the replay went another way: ${differed.slice(0, 5).map((r) => r.seq).join(', ')}${differed.length > 5 ? '...' : ''}`);
  console.log(`${compared}${summary}${after}`);
  if (!culprit || !test) return;
  const saves = all.filter((s) => s.status === 'ready' && s.askedAt <= pair.good.askedAt), from = performance.now();
  console.log(`\nTesting ${word.toLowerCase()} ${culprit.seq}, every replay on a copy of its own:`);
  const v = await verify({ saves, trigger: culprit, room: (save) => copiesThatFit(save, where.ways), fails: (save, requests) => replayFails(save, requests, { ...where, sendTo }), requestsFrom: (save) => requestsBetween(log, save, pair.bad, 2000), onStep: (text) => console.log(`  ${text}`) });
  // Those that it needs may be from before the last healthy save.
  const seqs = (v.from === pair.good ? requests : requestsBetween(log, v.from, pair.bad, 2000)).map((r) => r.seq);
  writeJson(blameFile(FILE), { ...blamed, span: { of: seqs.length, at: seqs.indexOf(culprit.seq), needs: v.needs.map((n) => seqs.indexOf(n.request.seq)) },
    verified: { verdict: v.verdict, why: v.why, from: v.from.point, before: v.before, copies: v.copies, with: v.with, without: v.without, rest: v.rest, alone: v.alone, these: v.these, theseWithout: v.theseWithout, smallest: v.smallest,
      needs: v.needs.map(({ request: r, without }) => ({ seq: r.seq, body: r.body, without })) } } as Blamed);
  console.log(`\n${verdict(v, all, `${word} ${culprit.seq}`)}\n${v.copies} copies in ${secondsSince(from)}.`);
}

/** A search that was killed cannot remove its copies, and they take memory and storage from this one. */
async function noteOpen() {
  const names = await openNow();
  if (names.length) console.error(`note: ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} there already: opened by you, in use by another search, or left by one that was killed. rhod close --all removes all of them`);
}

/** Whether the copies answered as the real app did, as far as its answers were recorded. */
function answersSaid(requests: LoggedRequest[], replays: Said[][]): { text: string; answers?: Blamed['answers'] } {
  const { of, same, renamed, unsteady, other } = compare(requests, replays);
  if (!of) return { text: '' };
  const lines = [`Compared with the recording, on ${replays.length} copies: ${same} of ${of} requests got the answer that the real app gave${renamed ? `, ${renamed} of them but for ids and times` : ''}.`];
  if (unsteady) lines.push(`To ${unsteady} the copies did not all answer the same, so ${unsteady === 1 ? 'that one says' : 'those say'} nothing.`);
  if (other.length) lines.push(`warning: so this replay is not quite what happened. ${other.length} got another answer than in the recording, on every copy. Something is missing in it, or two requests raced. The first:`,
    ...other.slice(0, 3).map((o) => `  request ${o.request.seq} ${JSON.stringify(o.request.body).slice(0, 200)}\n    real: ${o.real}\n    copy: ${o.copy}`));
  return { text: `${lines.join('\n')}\n`, answers: { of, same, renamed, unsteady, other: other.length, ...(other.length && { first: { seq: other[0].request.seq, body: other[0].request.body, real: other[0].real, copy: other[0].copy } }) } };
}

/** What the replays show, and no more than that. */
function verdict(v: Verified, all: Save[], name: string): string {
  const counts = `fails ${say(v.with)} with it, ${say(v.without)} without`;
  if (v.verdict === 'not reproduced') return `NOT REPRODUCED: ${counts}. It failed once and not again, so nothing is shown about ${name.toLowerCase()}.`;
  if (v.verdict === 'fails without it') return `NOT THIS REQUEST: ${counts}. Something else since save ${row(all, v.from)} leads to it, such as time that passes.`;
  if (v.verdict === 'inconclusive') return `INCONCLUSIVE: ${counts}${v.alone ? `, ${say(v.alone)} alone` : ''}${v.these ? `, ${say(v.these)} with only the ${v.needs.length} below` : ''}; ${v.why}.${needs(v)}`;
  const { rest } = v, later = !rest ? '' : `\nThe whole recording without it, with all that came later, fails ${say(rest)}${rest.failed ? ': something later leads to the failure too, so without this request it would still have come' : ''}.`;
  const first = `REPRODUCIBLE: ${counts}.${later}`, last = '\nThis is what reproduces the failure on copies. Where the fault is in the code, it does not show.';
  if (!v.needs.length) return `${first}\nIt needs no request before it that we know of: alone it fails ${say(v.alone!)}, on copies of save ${row(all, v.from)} and later ones.${last}`;
  return `${first}\nAlone it fails ${say(v.alone!)}, from save ${row(all, v.from)}. It also needs ${v.smallest ? '' : 'some of '}these ${v.needs.length} of the ${v.before} requests before it: with only them it fails ${say(v.these!)}, and ${say(v.theseWithout!)} without ${name.toLowerCase()}. Others in their place may do as well.${needs(v)}${last}`;
}
const needs = (v: Verified) => v.needs.map(({ request: r, without }) => `\n  ${r.seq} ${JSON.stringify(r.body)}${without.of ? `   without it: ${say(without)}` : ''}`).join('');

/** A fix to try next. Nothing is tried or changed here. */
function suggestion(culprit: LoggedRequest, log: string, options: string[]): string {
  const pattern = suggest(culprit, readRequests(log));
  const quote = (word: string) => /^[\w./:=-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
  const command = (fix: string) => `  rhod fix --try ${quote(fix)}${options.map((o) => ` ${quote(o)}`).join('')}`;
  return pattern
    ? `\n\nSuggested fix, to try on a copy: keep requests like it out until the code is right. No other in the log is.\n${command(`block=${JSON.stringify(pattern)}`)}`
    : `\n\nOther requests just like it did no harm, so keeping it out is no fix. Suggested instead, on a copy: a corrected program.\n${command('file=HERE:/PATH/IN/THE/MACHINE')}`;
}

async function runFix(fixes: Fix[], good: string | undefined, bad: string | undefined, sendTo: string, where: Where) {
  const all = readTimeline(FILE), pair = await pairForBlame(all, good, bad, where);
  const log = logFor(where, pair.good), requests = requestsBetween(log, pair.good, pair.bad, 2000);
  if (!requests.length) throw new Error(`there are no requests from that time in ${log}`);
  console.log(`Copies of save ${row(all, pair.good)} (${time(pair.good.askedAt)}), each sent ${requests[0].sent ? 'request' : 'seq'} ${requests[0].seq} to ${requests.at(-1)!.seq}.`);
  const held: string[] = [];
  await tryFixes({ ...where, fixes, good: pair.good, requests, sendTo, onTried: (t) => {
    const name = t.fix?.text ?? 'no fix';
    if (!t.brokeAt && t.status === 200) held.push(name);
    const notes = [t.brokeAt ? `after ${t.brokeAt.sent ? 'request' : 'seq'} ${t.brokeAt.seq}` : t.status === 200 ? '' : 'as soon as it was in place', t.blocked && `${t.blocked} blocked`, t.refused && `${t.refused} of ${t.sent} refused`];
    console.log(`${t.status === 200 ? 'holds ' : 'BROKEN'}  (${t.status})  ${name}${notes.filter(Boolean).map((n) => `; ${n}`).join('')}`);
  } });
  console.log(held.length ? `\n${where.path} holds with: ${held.join('; ')}\nThe real machine was not changed.` : '\nNone of these fixes it. The real machine was not changed.');
}

async function runWhatIf(index: number, count: number, sendTo: string, where: Where) {
  const all = readTimeline(FILE), save = saveByIndex(all, index);
  // None from well before the save, as blame does: the copy ignores what the save holds, and the fault would meet no work.
  const log = logFor(where, save), requests = requestsBetween(log, save, null).slice(0, count);
  if (requests.length < 3) throw new Error(`there are too few requests from after save ${index} in ${log}`);
  const names = await Promise.all([save.machine, ...(save.others ?? []).map((o) => o.machine)].map((id) => vx(['machine', 'get', id]).then((m) => m.name, () => id)));
  console.log(`Copies of save ${index} (${time(save.askedAt)}), each sent ${requests[0].sent ? 'request' : 'seq'} ${requests[0].seq} to ${requests.at(-1)!.seq}, with a fault a third of the way in.`);
  const broke: string[] = [];
  await whatIf({ ...where, save, requests, sendTo, onOutcome: ({ fault, machine, answer, refused, sent }) => {
    const what = machine < 0 ? fault : `${fault}, ${names[machine]}`;
    if (answer.status !== 200) broke.push(what);
    console.log(`${what.padEnd(36)}  ${answer.status === 200 ? 'healthy' : 'BROKEN '}  (${answer.status})${refused ? `  ${refused} of ${sent} requests refused` : ''}`);
  } });
  console.log(broke.length ? `\n${where.path} fails after: ${broke.join('; ')}` : `\n${where.path} held through every fault.`);
}

function urlPath(option: string, text: string): string {
  if (!text.startsWith('/')) throw new Error(`--${option} must start with a /, such as /verify`);
  return text;
}

function rowNumber(option: string, text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${option} must be a row of rhod list, not ${text}`);
  return n;
}

const where = (v: { path?: string; check?: string; port?: string; log?: string; ways?: string; 'disk-only'?: boolean }): Where =>
  ({ path: v.check ? `$ ${v.check}` : urlPath('path', v.path!), port: portNumber('port', v.port!), log: v.log, ways: Number(v.ways ?? 1), again: Number(v.ways ?? AT_ONCE), diskOnly: v['disk-only']!, stop: onStop('stopping, and removing what is open') });

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list') {
    parseArgs({ args, options: {} });
    return list(readTimeline(FILE));
  }
  if (command === 'open') {
    const { values: v } = parseArgs({ args, options: {
      at: { type: 'string' }, index: { type: 'string' }, freeze: { type: 'boolean', default: false }, 'disk-only': { type: 'boolean', default: false },
    } });
    if ((v.at === undefined) === (v.index === undefined)) throw new Error('give either --at or --index');
    const saves = readTimeline(FILE);
    const save = v.at !== undefined ? saveAt(saves, parseTime(v.at)) : saveByIndex(saves, rowNumber('index', v.index!));
    const copy = await open(save, v.freeze!, onStop('stopping, and removing the copy'), v['disk-only']);
    console.log(`${copy.name}  ${copy.address ?? 'no address'}  started in ${(copy.startedInMs / 1000).toFixed(2)} s${v.freeze ? ', frozen' : ''}`);
    console.log(`from save ${saves.indexOf(save) + 1}, ${time(save.askedAt)}`);
    return;
  }
  if (command === 'resume') {
    const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
    if (positionals.length !== 1) throw new Error('give the name of one copy');
    onStop('one moment');
    return console.log(`${await resume(positionals[0])} is running`);
  }
  if (command === 'close') {
    const { values: v, positionals } = parseArgs({ args, options: { all: { type: 'boolean', default: false } }, allowPositionals: true });
    if (positionals.length !== (v.all ? 0 : 1)) throw new Error('give the name of one copy, or --all');
    onStop('stopping, once this is closed');
    const names = await close(v.all ? null : positionals[0]);
    return console.log(names.length ? `closed ${names.join(', ')}` : 'no copies are open');
  }
  if (command === 'bisect') {
    const { values: v } = parseArgs({ args, options: { from: { type: 'string', default: '1' }, to: { type: 'string' }, all: { type: 'boolean', default: false }, ...SEARCH } });
    const all = readTimeline(FILE);
    await noteOpen();
    const { good, bad } = await runBisect(all, Number(v.from), v.to === undefined ? all.length : Number(v.to), where(v), v.all);
    const log = logFor(v, good), sent = requestsBetween(log, good, bad);
    console.log(sent.length
      ? `Requests sent in between: ${sent[0].sent ? 'number' : 'seq'} ${sent[0].seq} to ${sent.at(-1)!.seq} (${sent.length} of them). To find the one: rhod blame`
      : `No requests from that time in ${log}.`);
    console.log(`Last healthy moment: rhod open --index ${row(all, good)}`);
    return;
  }
  if (command === 'blame') {
    const { values: v } = parseArgs({ args, options: {
      good: { type: 'string' }, bad: { type: 'string' }, 'send-to': { type: 'string', default: '/transfer' }, verify: { type: 'boolean', default: false }, state: { type: 'string' }, ...SEARCH,
    } });
    if (v.verify && v['disk-only']) throw new Error('--verify needs the memory of the saves');
    if (v.state && v['disk-only']) throw new Error('--state needs the memory of the saves');
    await noteOpen();
    return runBlame(v.good, v.bad, urlPath('send-to', v['send-to']!), where(v), v.verify, v.state && (v.state.startsWith('/') && !/\s/.test(v.state) && !existsSync(v.state) ? v.state : `$ ${v.state}`));
  }
  if (command === 'fix') {
    const { values: v } = parseArgs({ args, options: {
      try: { type: 'string', multiple: true }, good: { type: 'string' }, bad: { type: 'string' }, 'send-to': { type: 'string', default: '/transfer' }, ...SEARCH,
    } });
    if (!v.try) throw new Error('--try is needed: a fix to try, such as --try restart');
    if (v['disk-only']) throw new Error('fix needs the memory of the saves');
    await noteOpen();
    return runFix(v.try.map(parseFix), v.good, v.bad, urlPath('send-to', v['send-to']!), where(v));
  }
  if (command === 'apply') {
    const { values: v, positionals } = parseArgs({ args, options: { machine: { type: 'string' } }, allowPositionals: true });
    if (positionals.length !== 1 || !v.machine) throw new Error('give one fix, and --machine');
    return apply(parseFix(positionals[0]), v.machine);
  }
  if (command === 'whatif') {
    const { values: v } = parseArgs({ args, options: {
      index: { type: 'string' }, count: { type: 'string', default: '40' }, 'send-to': { type: 'string', default: '/transfer' },
      path: SEARCH.path, check: SEARCH.check, port: SEARCH.port, log: SEARCH.log,
    } });
    if (v.index === undefined) throw new Error('--index is needed: a healthy save of rhod list');
    await noteOpen();
    return runWhatIf(rowNumber('index', v.index), rowNumber('count', v.count!), urlPath('send-to', v['send-to']!), where({ ...v, ways: '1', 'disk-only': false }));
  }
  if (command === 'page') {
    const { values: v } = parseArgs({ args, options: { port: { type: 'string', default: '8082' }, save: { type: 'string' } } });
    if (v.save !== undefined) { savePage(FILE, v.save); return console.log(`wrote ${v.save}`); }
    return servePage(FILE, portNumber('port', v.port!), onStop('stopping'));
  }
  if (command === 'record') {
    const { values: v } = parseArgs({ args, options: {
      machine: { type: 'string', multiple: true }, every: { type: 'string', default: '5s' }, keep: { type: 'string', default: '60' },
      proxy: { type: 'string' }, port: { type: 'string', default: '8080' },
    } });
    const keep = Number(v.keep);
    if (!v.machine?.[0]) throw new Error('--machine is needed');
    if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep must be a whole number from 1');
    const proxy = v.proxy === undefined ? undefined : { listen: portNumber('proxy', v.proxy), port: portNumber('port', v.port!) };
    return record({ proxy, machines: v.machine, everyMs: duration(v.every!), keep, file: FILE, stop: onStop('stopping, after the save in hand') });
  }
  console.log(HELP);
  if (command && command !== 'help' && command !== '--help') process.exitCode = 2;
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });

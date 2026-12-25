// run/timeline.json: the list of saves, oldest first.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';

export type Save = {
  point: string | null;   // virtax's id; null when the save was refused and no point exists
  name: string;           // rhod-<machine>-<askedAt>
  machine: string;        // id of the machine it was taken of
  others?: { machine: string; point: string }[]; // the machines saved at the same moment, when it records several
  spreadMs?: number;      // and then: from asking for the first capture until the last was made
  heldMs?: number;        // and from asking for the first pause until the last ran again
  askedAt: number;        // ms, laptop clock, just before asking for the save
  readyAt: number | null; // ms, laptop clock; null when it failed, or was ready while rhod was not running
  status: 'ready' | 'failed';
  holds?: number;         // with --proxy: the number of the last recorded request that the machine had got
  open?: number[];        // and of those before it that were still being answered
  layers?: number;        // how many saves the machine has had since it last had none; virtax 0.1.19 has a limit
  error?: string;         // "500 on GET /verify" or "no answer on GET /verify", when it was taken because of that
};

/** The last bisect, kept beside the timeline for rhod blame and the page. Points by id; good
 *  and bad are missing until it is done. `all`: every save was checked. `path` and `port`: the health check that was asked. */
export type Found = { path?: string; port?: number; diskOnly?: boolean; all?: boolean; good?: string; bad?: string; checks?: { point: string; healthy: boolean }[] };
type Counted = { failed: number; of: number; unanswered?: number };
/** What the last blame found, the two saves it looked between, and what it has to show for it. */
export type Blamed = { good: string; bad: string; request: { seq: number; sentAt: number; body: unknown } | null;
  suspect?: { seq: number; body: unknown }; unsure?: string; // the check failed after it, but this is why it is not named
  span?: { of: number; at: number; needs: number[] };        // how many requests lie between the saves, and which are the one named and those it needs
  again?: { copies: number; lost: number; with: Counted; without: Counted }; // the first test, on new copies: checks that failed
  verified?: { verdict: string; why?: string; from: string; before: number; copies: number; with: Counted; without: Counted; rest?: Counted; alone?: Counted; these?: Counted; theseWithout?: Counted;
    smallest?: boolean; needs: { seq: number; body: unknown; without: Counted }[] };
  answers?: { of: number; same: number; renamed: number; unsteady: number; other: number; first?: { seq: number; body: unknown; real: string; copy: string } }; // of the replays, compared with the recording
  matched?: { same: number; of: number; lines: number; differ?: { line: number; real: string | null; copy: string | null }[] } }; // replays that ended in what the broken save holds, when that was compared

/** Every point of a save. */
export const pointsOf = (s: Save): string[] => [s.point!, ...(s.others ?? []).map((o) => o.point)];

export const foundFile = (timeline: string) => join(dirname(timeline), 'bisect.json');
export const blameFile = (timeline: string) => join(dirname(timeline), 'blame.json');

export function readTimeline(file: string): Save[] {
  if (!fs.existsSync(file)) return [];
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    throw new Error(`${file} is damaged; delete it, and the next rhod record lists the saves that are still there`);
  }
}

export function writeTimeline(file: string, saves: Save[]) { writeJson(file, saves); }

/** Null when there is none, or a damaged one: what these files hold can be found again. */
export function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Written whole and then moved into place, so a crash never leaves half a file. */
export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(dirname(file), { recursive: true });
  try {
    const fd = fs.openSync(file + '.tmp', 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 1) + '\n'); // all of it, or an error: writeSync may stop halfway when the disk is full
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(file + '.tmp', file);
  } catch (e) { fs.rmSync(file + '.tmp', { force: true }); throw e; }
}

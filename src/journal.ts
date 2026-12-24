// What `rhod record --proxy` writes down: every request, whole and numbered, so that the app does not have to number any.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { LOST, readLines, type Answered, type Recorded } from './requests.ts';
import type { Save } from './timeline.ts';

const TRIM_FROM = 16e6; // bytes; below this, what no save needs any more just stays

export const journalFile = (timeline: string) => join(dirname(timeline), 'recorded.jsonl');

export class Journal {
  last: number; // the number of the newest request
  #file: string;
  #fd: number;
  #trimAt = TRIM_FROM;

  constructor(file: string, saves: Save[]) {
    fs.mkdirSync(dirname(file), { recursive: true });
    this.#file = file;
    this.last = Math.max(0, ...saves.map((s) => s.holds ?? 0), ...readLines<Recorded>(file).map((r) => r.seq));
    this.#fd = this.#keep(oldest(saves));
    // Nobody wrote down what was sent while this was not running. No replay may go across that without saying so.
    if (this.last) this.write({ seq: ++this.last, sentAt: Date.now(), method: LOST, url: '', headers: {}, raw: '' });
  }

  write(r: Recorded | Answered) { if (this.#fd >= 0) fs.writeSync(this.#fd, JSON.stringify(r) + '\n'); }

  /** Forgets what came before the oldest save, now and then. */
  trim(saves: Save[]) {
    if (fs.fstatSync(this.#fd).size < this.#trimAt) return;
    fs.closeSync(this.#fd);
    this.#fd = this.#keep(oldest(saves));
    this.#trimAt = Math.max(TRIM_FROM, 2 * fs.fstatSync(this.#fd).size);
  }

  /** A request that is cut off at the very end can still be reported after this. */
  close() { fs.closeSync(this.#fd); this.#fd = -1; }

  #keep(after: number): number {
    const lines = readLines<Recorded | Answered>(this.#file).filter((r) => r.seq > after);
    // For the owner's eyes only: requests carry passwords and cookies.
    fs.writeFileSync(this.#file + '.new', lines.map((r) => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
    fs.renameSync(this.#file + '.new', this.#file);
    return fs.openSync(this.#file, 'a');
  }
}

const oldest = (saves: Save[]) => Math.min(...saves.flatMap((s) => s.status === 'ready' && s.holds !== undefined ? [s.holds] : []));

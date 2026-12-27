// What `rhod record --proxy` writes down: every request, whole and numbered, so that the app does not have to number any.
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { LOST, eachLine, type Answered, type Body, type Recorded } from './requests.ts';
import type { Save } from './timeline.ts';

const TRIM_FROM = 16e6; // bytes; below this, what no save needs any more just stays
const PIECE = 1 << 20; // bytes written at a time when the file is written again

export const journalFile = (timeline: string) => join(dirname(timeline), 'recorded.jsonl');

export class Journal {
  last: number; // the number of the newest request
  #file: string;
  #fd: number;
  #trimAt = TRIM_FROM;
  #torn = false; // the last line may be cut off
  #lost = 0;     // requests that could not be written since that was last asked
  #why = '';

  constructor(file: string, saves: Save[]) {
    fs.mkdirSync(dirname(file), { recursive: true });
    this.#file = file;
    // A loop, not a spread: a recording of hundreds of thousands of requests is too many arguments for Math.max.
    this.last = Math.max(0, ...saves.map((s) => s.holds ?? 0));
    for (const r of eachLine<Recorded>(file)) if (r.seq > this.last) this.last = r.seq;
    this.#fd = this.#keep(oldest(saves));
    // Nobody wrote down what was sent while this was not running. No replay may go across that without saying so.
    if (this.last) this.write({ seq: ++this.last, sentAt: Date.now(), method: LOST, url: '', headers: {}, raw: '' });
  }

  /** Never fails: a full disk must not keep a request from the app. Its number is then missing in the file, and whoever reads that sees it. */
  write(r: Recorded | Answered | Body) {
    if (this.#fd < 0) return;
    try {
      fs.writeFileSync(this.#fd, `${this.#torn ? '\n' : ''}${JSON.stringify(r)}\n`);
      this.#torn = false;
    } catch (e) {
      this.#torn = true;
      this.#why = (e as Error).message;
      if ('sentAt' in r) this.#lost++;
    }
  }

  /** What could not be written since the last time, or null. */
  trouble(): string | null {
    const lost = this.#lost;
    this.#lost = 0;
    return lost ? `${lost} ${lost === 1 ? 'request' : 'requests'} passed on but not written down, so no replay can have them: ${this.#why}` : null;
  }

  /** Forgets what came before the oldest save, now and then. */
  trim(saves: Save[]) {
    if (this.#fd < 0) return;
    const { size } = fs.fstatSync(this.#fd);
    if (size < this.#trimAt) return;
    try {
      const fd = this.#keep(oldest(saves));
      fs.closeSync(this.#fd);
      [this.#fd, this.#torn] = [fd, false];
      this.#trimAt = Math.max(TRIM_FROM, 2 * fs.fstatSync(fd).size);
    } catch { this.#trimAt = size + TRIM_FROM; } // no room for the shorter one: the old one goes on
  }

  /** A request that is cut off at the very end can still be reported after this. */
  close() { if (this.#fd >= 0) fs.closeSync(this.#fd); this.#fd = -1; }

  #keep(after: number): number {
    // For the owner's eyes only: requests carry passwords and cookies.
    const next = this.#file + '.new';
    let fd = -1;
    try {
      // Written as it is read, about a megabyte at a time: the whole of a big recording is never one string.
      fd = fs.openSync(next, 'w', 0o600);
      let piece = '';
      for (const r of eachLine<Recorded | Answered | Body>(this.#file)) {
        if (r.seq <= after) continue;
        piece += JSON.stringify(r) + '\n';
        if (piece.length >= PIECE) { fs.writeSync(fd, piece); piece = ''; }
      }
      if (piece) fs.writeSync(fd, piece);
      fs.renameSync(next, this.#file);
      return fd; // still open, now on the renamed file, to append to
    } catch (e) {
      if (fd >= 0) fs.closeSync(fd);
      fs.rmSync(next, { force: true });
      throw e;
    }
  }
}

const oldest = (saves: Save[]) => Math.min(...saves.flatMap((s) => s.status === 'ready' && s.holds !== undefined ? [s.holds] : []));

// run/timeline.json: the list of saves, oldest first.
import * as fs from 'node:fs';
import { dirname } from 'node:path';

export type Save = {
  point: string | null;   // virtax's id; null when the save was refused and no point exists
  name: string;           // rw-<machine>-<askedAt>
  machine: string;        // id of the machine it was taken of
  askedAt: number;        // ms, laptop clock, just before asking for the save
  readyAt: number | null; // ms, laptop clock; null when it failed, or was ready while rewind was not running
  status: 'ready' | 'failed';
};

export function readTimeline(file: string): Save[] {
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Written whole and then moved into place, so a crash never leaves half a file. */
export function writeTimeline(file: string, saves: Save[]) {
  fs.mkdirSync(dirname(file), { recursive: true });
  const fd = fs.openSync(file + '.tmp', 'w');
  fs.writeSync(fd, JSON.stringify(saves, null, 1) + '\n');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fs.renameSync(file + '.tmp', file);
}

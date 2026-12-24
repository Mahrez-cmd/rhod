// The request log, run/requests.jsonl, written by demo/load.ts.
import * as fs from 'node:fs';
import type { Save } from './timeline.ts';

export type LoggedRequest = { seq: number; sentAt: number; body: unknown };

export function readRequests(log: string): LoggedRequest[] {
  if (!fs.existsSync(log)) return [];
  const all: LoggedRequest[] = [];
  let damaged = 0; // the end of the log can be, after a crash
  for (const line of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
    try { all.push(JSON.parse(line)); } catch { damaged++; }
  }
  if (damaged) console.error(`skipped ${damaged} damaged ${damaged === 1 ? 'line' : 'lines'} of ${log}`);
  return all;
}

/** The logged requests that can have arrived after `good` was taken and before `bad` was,
 *  and those sent up to `marginMs` before `good`. A save happens somewhere between askedAt
 *  and readyAt, so this errs on the side of too many. */
export function requestsBetween(log: string, good: Save, bad: Save, marginMs = 0): LoggedRequest[] {
  const all = readRequests(log);
  const first = all.findIndex((r) => r.sentAt >= good.askedAt - marginMs);
  if (first < 0) return [];
  // The one before may still have been on its way when the save was asked for.
  return all.slice(Math.max(0, first - 1)).filter((r) => r.sentAt <= (bad.readyAt ?? bad.askedAt + 30_000));
}

#!/usr/bin/env node
// A pretend vx for the recorder's tests. Its points live in $FAKE_DIR/points.json;
// each line of $FAKE_DIR/plan is what one capture does: ok, not-now, never-ready.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_DIR;
const file = path.join(dir, 'points.json');
const points = JSON.parse(fs.readFileSync(file, 'utf8'));
const flag = (n) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
const say = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const write = () => fs.writeFileSync(file, JSON.stringify(points));
fs.appendFileSync(path.join(dir, 'calls'), process.argv.slice(3).join(' ') + '\n');

const args = process.argv.slice(3); // without --json
const cmd = args.slice(0, 2).join(' ');
const what = args[2];
if (cmd === 'machine list') say({ machines: [{ id: 'mch_1', name: 'bank' }, { id: 'mch_2', name: 'web-1' }] });
if (cmd === 'machine get') say({ shape: { memory: 1e9 } });
if (cmd === 'node list') say({ nodes: [{ kind: 'worker', name: 'w' }] });
if (cmd === 'node get') say({ poolFree: 20e9 });
if (cmd === 'machine capture') {
  const planFile = path.join(dir, 'plan');
  const plan = fs.existsSync(planFile) ? fs.readFileSync(planFile, 'utf8').split('\n').filter(Boolean) : [];
  const now = plan.shift() ?? 'ok';
  fs.writeFileSync(planFile, plan.join('\n'));
  if (now === 'not-now') say({ failure: 'conflict', reason: 'not now' }, 4);
  const p = { id: 'pnt_' + Math.random().toString(16).slice(2), name: flag('--name'), of: what, labels: { rewind: 'record' }, ready: now === 'ok' };
  points.push(p); write(); say(p);
}
if (cmd === 'point list') {
  const [k, v] = (flag('--label') ?? '').split('=');
  say({ points: points.filter((p) => (!k || p.labels[k] === v) && (!flag('--name') || p.name === flag('--name'))) });
}
if (cmd === 'point wait') {
  const p = points.find((x) => x.id === what);
  if (p.ready) say(p);
  setTimeout(() => {}, 60_000);
} else if (cmd === 'point remove') {
  const i = points.findIndex((x) => x.id === what);
  if (i < 0) say({ failure: 'missing' }, 3);
  points.splice(i, 1); write(); say({ removed: what });
} else if (cmd !== 'point wait') { console.error('fake vx: ' + cmd); process.exit(2); }

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** setup.sh for somebody whose cluster has one worker, at this address. */
function setup(t, at) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/bin/vx'), `#!/bin/sh
case "$*" in
  version) echo vx 0.0.0 ;;
  *"node list") echo '{"members":[{"name":"ctl-0","kind":"control"},{"name":"worker-0","kind":"worker","health":"alive","at":"${at}"}]}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const r = spawnSync(path.join(__dirname, '../setup.sh'), { env: { ...process.env, HOME: home, VIRTAX_API: '192.0.2.1', VIRTAX_API_KEY: 'x' }, encoding: 'utf8' });
  return { code: r.status, text: r.stdout + r.stderr };
}

test('setup.sh is ready on the server that runs the machines, and not on another computer', (t) => {
  const here = setup(t, '127.0.0.1');
  assert.equal(here.code, 0, here.text);
  assert.match(here.text, /^Ready\./m);
  const elsewhere = setup(t, '192.0.2.7');
  assert.equal(elsewhere.code, 1, elsewhere.text);
  assert.doesNotMatch(elsewhere.text, /^Ready\./m);
  assert.match(elsewhere.text, /missing .*worker-0.*\n.*run Rhod on that server/);
});

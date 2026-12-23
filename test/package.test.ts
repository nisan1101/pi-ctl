import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
it('compiled CLI exposes help', () => {
  const r = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Manage detached Pi coding jobs/);
});
it('bundled skill and help need no valid configuration or writable storage', () => {
  const env = { ...process.env, PI_CTL_DIR: '/proc/pi-ctl-no-write', PI_CTL_RUNTIME_DIR: '', PI_CTL_PI_CLI: '/missing/pi', PI_CTL_MAX_EVENT_LOG_BYTES: 'bogus' };
  const r = spawnSync(process.execPath, [cli, '--skill'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /# Delegating with pi-ctl/);
  assert.match(r.stdout, /completion notifications/);
  assert.match(r.stdout, /pi-ctl send/);
  assert.equal(spawnSync(process.execPath, [cli, '--help'], { env }).status, 0);
});

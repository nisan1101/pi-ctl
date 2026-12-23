import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-pi-rpc.ts', import.meta.url));
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env, HOME: home };
  for (const k of Object.keys(env)) if (k.startsWith('PI_CTL_') || k.startsWith('XDG_') || k === 'HERMES_HOME') delete env[k];
  return env;
}
function run(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 12000 });
}
it('rejects explicit blank or malformed overrides instead of silently using defaults', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-invalid-'));
  try {
    for (const [key, values] of Object.entries({
      PI_CTL_DIR: ['', '   '], PI_CTL_RUNTIME_DIR: ['', '  '], PI_CTL_PI_CLI: ['', '  '],
      PI_CTL_MAX_EVENT_LOG_BYTES: ['', ' ', '-1', 'NaN', '1.5', '1e3', '9007199254740992'],
      XDG_CACHE_HOME: ['', 'relative'], XDG_RUNTIME_DIR: ['', 'relative'],
    })) for (const value of values) {
      const result = run(['list', '--json'], { ...cleanEnv(tmp), [key]: value });
      assert.equal(result.status, 1, `${key}=${JSON.stringify(value)}: ${result.stdout} ${result.stderr}`);
      assert.match(result.stderr, new RegExp(key));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
it('rejects blank explicit CLI overrides rather than silently using cwd/model/input defaults', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-flags-'));
  try {
    for (const flag of ['--cwd', '--model', '--prompt-file']) {
      const r = run(['start', flag, '', 'task'], { ...cleanEnv(tmp), PI_CTL_PI_CLI: fake });
      assert.equal(r.status, 1, `${flag}: ${r.stdout} ${r.stderr}`);
      assert.ok(r.stderr.includes(flag), r.stderr);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
it('generic default job paths ignore application-specific homes and respect XDG then HOME', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-default-'));
  try {
    for (const xdg of [true, false]) {
      const env = { ...cleanEnv(tmp), HERMES_HOME: path.join(tmp, 'application'), PI_CTL_PI_CLI: fake, ...(xdg ? { XDG_CACHE_HOME: path.join(tmp, 'cache') } : {}) };
      const started = run(['start', '--cwd', tmp, 'default path'], env);
      assert.equal(started.status, 0, started.stderr);
      const id = started.stdout.trim();
      const waited = run(['wait', id, '--json'], env);
      assert.equal(waited.status, 0, waited.stderr);
      const expected = path.join(tmp, xdg ? 'cache' : '.cache', 'pi-ctl', id, 'session.jsonl');
      assert.equal(JSON.parse(waited.stdout).sessionFile, expected);
      assert.equal(fs.existsSync(path.join(tmp, 'application')), false);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

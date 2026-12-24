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
  const env = { ...process.env, HOME: home, PATH: `${path.resolve('node_modules/.bin')}:${path.dirname(process.execPath)}` };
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
it('requires a host SDK even with a worker override, but not for inspection', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-host-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.symlinkSync(process.execPath, path.join(home, 'node'));
  const env = { HOME: home, PATH: home, PI_CTL_PI_CLI: fake };
  assert.equal(run(['list', '--json'], env).status, 0);
  const missing = run(['start', '--cwd', home, '/offline'], env);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /host Pi.*PATH/i);
  fs.writeFileSync(path.join(home, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const bad = run(['start', '--cwd', home, '/offline'], { HOME: home, PATH: home });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /host Pi.*PATH/i);
});

it('rejects an incompatible first SDK before launching a worker instead of falling back', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-sdk-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pkg = path.join(home, 'node_modules/@earendil-works/pi-coding-agent');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', bin: { pi: 'cli.js' }, exports: { '.': { import: './sdk.mjs' } },
  }));
  fs.writeFileSync(path.join(pkg, 'cli.js'), '', { mode: 0o755 });
  fs.symlinkSync(path.join(pkg, 'cli.js'), path.join(home, 'pi'));
  fs.writeFileSync(path.join(pkg, 'sdk.mjs'), 'export class RpcClient { start() {} stop() {} }');
  const env = { HOME: home, PATH: `${home}:${path.resolve('node_modules/.bin')}`, PI_CTL_PI_CLI: fake };
  const r = run(['start', '--cwd', home, 'probe'], env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /incompatible host Pi.*RpcClient\.send/i);
});

it('host Pi discovers extensions by default and restricts them on both start and send', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-filter-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.pi/agent/extensions');
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, 'show commands.ts');
  fs.writeFileSync(probe, `export default pi => pi.registerCommand('show', {
    handler: async (args, ctx) => ctx.ui.notify('commands:' + pi.getCommands().map(c => c.name).sort().join(','), 'info')
  })`);
  fs.writeFileSync(path.join(dir, 'other.ts'), `export default pi => pi.registerCommand('other', {handler: async () => {}})`);
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${path.resolve('node_modules/.bin')}:${path.dirname(process.execPath)}`, PI_SKIP_VERSION_CHECK: '1' };
  const call = (...args: string[]) => {
    const r = run(args, env);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout.trim();
  };
  const commands = (id: string) => {
    call('wait', id);
    const events = call('logs', id, '--raw').split('\n').map(line => JSON.parse(line));
    return events.filter(e => e.message?.startsWith?.('commands:')).map(e => e.message);
  };
  assert.match(commands(call('start', '--cwd', home, '/show'))[0], /other/);
  env.PI_CTL_EXTENSIONS = JSON.stringify([probe, 'builtin:mcp']);
  const id = call('start', '--cwd', home, '/show');
  assert.deepEqual(commands(id), ['commands:mcp,show']);
  call('send', id, '/show');
  assert.deepEqual(commands(id), ['commands:mcp,show', 'commands:mcp,show']);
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

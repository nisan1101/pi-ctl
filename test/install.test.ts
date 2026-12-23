import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
function command(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const r = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(r.status, 0, `${bin} ${args.join(' ')}\n${r.stdout}\n${r.stderr}\n${r.error ?? ''}`);
  return r.stdout;
}

it('packed and exact-Git installs expose npm bins, offline skill and default RPC discovery after production ci', { timeout: 360000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-install-'));
  const env = { ...process.env, npm_config_cache: path.join(tmp, 'npm-cache'), npm_config_audit: 'false', npm_config_fund: 'false' };
  try {
    const pack = JSON.parse(command('npm', ['pack', '--json', '--pack-destination', tmp], root, env));
    const sha = command('git', ['rev-parse', 'HEAD'], root, env).trim();
    const sources = [path.join(tmp, pack[0].filename), `git+file://${root}#${sha}`];
    for (const [index, source] of sources.entries()) {
      const consumer = path.join(tmp, `consumer-${index}`); fs.mkdirSync(consumer);
      fs.writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'pi-ctl-consumer', private: true, version: '1.0.0' }));
      command('npm', ['install', '--save-exact', '--omit=dev', source], consumer, env);
      if (index === 1) {
        const lock = fs.readFileSync(path.join(consumer, 'package-lock.json'), 'utf8');
        assert.ok(lock.includes(sha), 'consumer lock pins the actual Git commit');
        fs.rmSync(path.join(consumer, 'node_modules'), { recursive: true });
        command('npm', ['ci', '--omit=dev'], consumer, env);
        assert.equal(fs.existsSync(path.join(consumer, 'node_modules', 'typescript')), false, 'compiler is not a production dependency');
      }
      const bin = path.join(consumer, 'node_modules', '.bin', 'pi-ctl');
      assert.ok(fs.lstatSync(bin).isSymbolicLink());
      const offline = { ...env, HOME: '/proc/unwritable', PI_CTL_DIR: '', PI_CTL_RUNTIME_DIR: '', PI_CTL_PI_CLI: '', PI_CTL_MAX_EVENT_LOG_BYTES: 'bad' };
      assert.match(command(bin, ['--skill'], consumer, offline), /# Delegating with pi-ctl/);
      assert.match(command(bin, ['--help'], consumer, offline), /--skill/);
      // Standalone host installation: never replace the consumer's client dependency.
      const host = path.join(tmp, `host-${index}`, 'node_modules');
      const pkg = path.join(host, '@earendil-works/pi-coding-agent');
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(path.join(host, '.bin'));
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
        name: '@earendil-works/pi-coding-agent', type: 'module', bin: { pi: 'cli.js' },
        exports: { '.': { import: './cli.js' }, './rpc-entry': { import: './worker.js' } },
      }));
      fs.writeFileSync(path.join(pkg, 'cli.js'), '', { mode: 0o755 });
      fs.symlinkSync(path.join(pkg, 'cli.js'), path.join(host, '.bin/pi'));
      const fake = fs.readFileSync(new URL('./fixtures/fake-pi-rpc.ts', import.meta.url), 'utf8');
      fs.writeFileSync(path.join(pkg, 'worker.js'), ts.transpileModule(fake, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText);
      const operational: NodeJS.ProcessEnv = { ...env, PATH: `${host}/.bin:${env.PATH}`, HOME: path.join(consumer, 'home'), XDG_CACHE_HOME: path.join(consumer, 'cache'), XDG_RUNTIME_DIR: path.join(tmp, `rt-${index}`) };
      for (const key of Object.keys(operational)) if (key.startsWith('PI_CTL_')) delete operational[key];
      const id = command(bin, ['start', '--cwd', consumer, 'installed workflow'], consumer, operational).trim();
      const job = JSON.parse(command(bin, ['wait', id, '--json'], consumer, operational));
      assert.equal(job.state, 'idle');
      assert.match(job.lastAssistantText, /installed workflow/);
      assert.equal(job.sessionFile, path.join(consumer, 'cache', 'pi-ctl', id, 'session.jsonl'));
      command(bin, ['send', id, '[recall] installed resume'], consumer, operational);
      assert.match(command(bin, ['wait', id], consumer, operational), /installed workflow.*installed resume/);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

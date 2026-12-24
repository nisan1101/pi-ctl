import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
      const installed = JSON.parse(fs.readFileSync(path.join(consumer, 'node_modules/.package-lock.json'), 'utf8'));
      assert.ok(!Object.keys(installed.packages).some(p => p.endsWith('/@earendil-works/pi-coding-agent')), 'no private Pi SDK');
      const bin = path.join(consumer, 'node_modules', '.bin', 'pi-ctl');
      assert.ok(fs.lstatSync(bin).isSymbolicLink());
      const nodeBin = path.join(consumer, 'node-only');
      fs.mkdirSync(nodeBin);
      fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
      const offline = { PATH: nodeBin, HOME: '/proc/unwritable', PI_CTL_DIR: '', PI_CTL_RUNTIME_DIR: '', PI_CTL_PI_CLI: '', PI_CTL_MAX_EVENT_LOG_BYTES: 'bad' };
      assert.match(command(bin, ['--skill'], consumer, offline), /# Delegating with pi-ctl/);
      assert.match(command(bin, ['--help'], consumer, offline), /--skill/);
      // npm's linked Pi 1.10 dev installation, then a separate 1.11 package
      // with a mise-style shell launcher next to it instead of a bin symlink.
      const host = index === 0 ? root : path.join(tmp, 'host');
      const hostBin = path.join(host, 'node_modules/.bin');
      if (index === 1) {
        command('npm', ['install', '--prefix', host, '@earendil-works/pi-coding-agent@1.11.0'], tmp, env);
        const launcher = path.join(hostBin, 'pi');
        const target = fs.realpathSync(launcher);
        fs.unlinkSync(launcher);
        fs.writeFileSync(launcher, `#!/bin/sh\nexec node "${target}" "$@"\n`, { mode: 0o755 });
      }
      const operational = { PATH: `${hostBin}:${nodeBin}`, HOME: path.join(consumer, 'home'), XDG_CACHE_HOME: path.join(consumer, 'cache'), XDG_RUNTIME_DIR: path.join(tmp, `rt-${index}`), PI_SKIP_VERSION_CHECK: '1' };
      const extension = path.join(consumer, 'probe.ts');
      fs.writeFileSync(extension, `export default pi => pi.registerCommand('probe', {handler: async (_, ctx) => ctx.ui.notify('host probe', 'info')})`);
      const real = { ...operational, PI_CTL_EXTENSIONS: JSON.stringify([extension]) };
      const probe = command(bin, ['start', '--cwd', consumer, '/probe'], consumer, real).trim();
      command(bin, ['wait', probe], consumer, real);
      command(bin, ['send', probe, '/probe'], consumer, real);
      command(bin, ['wait', probe], consumer, real);
      assert.equal(command(bin, ['logs', probe, '--raw'], consumer, real).match(/host probe/g)?.length, 2);
      const overridden = { ...operational, PI_CTL_PI_CLI: path.join(root, 'test/fixtures/fake-pi-rpc.ts') };
      const id = command(bin, ['start', '--cwd', consumer, 'installed workflow'], consumer, overridden).trim();
      const job = JSON.parse(command(bin, ['wait', id, '--json'], consumer, overridden));
      assert.equal(job.state, 'idle');
      assert.match(job.lastAssistantText, /installed workflow/);
      assert.equal(job.sessionFile, path.join(consumer, 'cache', 'pi-ctl', id, 'session.jsonl'));
      command(bin, ['send', id, '[recall] installed resume'], consumer, overridden);
      assert.match(command(bin, ['wait', id], consumer, { ...operational, PATH: nodeBin }), /installed workflow.*installed resume/);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

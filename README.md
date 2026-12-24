# pi-ctl

Standalone detached job orchestration CLI and bundled delegation skill for [Pi](https://github.com/earendil-works/pi). Linux only, Node **>=22.19.0**, with a separately installed Pi on `PATH`. `start` and `send` load the RPC client and launch the worker from the first `pi` on `PATH` (npm link or mise/pnpm `.bin` launcher). Use a trusted Pi installation that exports both `RpcClient` and `./rpc-entry`. There is no private SDK or fallback. Inspection, help and the bundled skill do not require Pi. No daemon remains resident after a turn settles.

## Install from Git

No npm registry release is required. Pin a full reviewed commit and keep your lockfile:

```sh
npm install --save-exact 'git+https://github.com/nisan1101/pi-ctl.git#<FULL_COMMIT_SHA>'
./node_modules/.bin/pi-ctl --help
./node_modules/.bin/pi-ctl --skill
# Reproducible production installation (including Git dependency build):
npm ci --omit=dev
```

Or install the same Git reference globally with `npm install -g`. npm creates the executable symlink; no source-file symlinks or TypeScript execution flags are needed. The Git prepare lifecycle installs build dependencies and compiles JavaScript into `dist/`; generated output is included in packed installs, not committed. Installation requires npm lifecycle scripts enabled and network access for dependencies. Do not use `--ignore-scripts` for Git installs.

## Use

**Run `pi-ctl --skill` for the authoritative delegation workflow and all optional configuration.** It and `--help` work offline without credentials, writable storage, job records, or valid operational settings. Consumer-specific skills should wrap that command rather than copy these generic instructions.

```sh
id=$(pi-ctl start --cwd /absolute/worktree --name build --prompt-file /tmp/task.md)
pi-ctl wait "$id" --json
pi-ctl logs "$id" --tail 30
pi-ctl send "$id" 'Address the review feedback'
pi-ctl wait "$id"
```

Commands: `start`, `send`, `status`, `list`, `wait`, `steer`, `follow-up`, `abort`, `logs`. Each supports `--help`. `start`/`send` support native Pi `--model` and `--thinking`; otherwise Pi's own settings apply. pi-ctl does not configure a provider or supply credentials. Actual work uses Pi's normal resources and permissions in the requested cwd; it is not sandboxed.

Jobs persist the existing `state.json`, `session.jsonl`, `progress.log`, and `events.jsonl` formats. Each active [turn](GLOSSARY.md) has one detached orchestrator and one Pi worker. Both exit on full settlement. A successful `start` reports prompt acceptance, not completed work. `send` resumes settled sessions; `steer`/`follow-up` control active ones. Waiters are disposable and cannot kill the job. Inspection marks jobs with dead orchestrators interrupted. If Pi disappears before acknowledging a prompt, inspect the session before retrying: the work may already have started. There is no storage migration or automatic deletion.

## Defaults and failure behavior

| Setting | Default |
| --- | --- |
| `PI_CTL_DIR` | `$XDG_CACHE_HOME/pi-ctl`, otherwise `~/.cache/pi-ctl` |
| `PI_CTL_RUNTIME_DIR` | `$XDG_RUNTIME_DIR`, otherwise OS temp; a per-store hashed subdirectory is appended |
| `PI_CTL_MAX_EVENT_LOG_BYTES` | `10485760` (10 MiB) per job; `0` explicitly unlimited |
| `PI_CTL_PI_CLI` | Optional JavaScript worker entry file, not a shell shim. **Worker only:** unlike earlier releases, this override still requires a compatible Pi SDK on `PATH`. |
| `PI_CTL_EXTENSIONS` | Unset: native Pi discovery. JSON array: disable discovery and load only those Pi extension sources, e.g. `["/absolute/tool.ts","builtin:mcp"]`. `[]` disables all extensions. Set consistently for `start` and `send`; project trust, instructions, skills and prompts still apply. |

No application-specific home variable is consulted. Explicit blank/malformed overrides fail instead of falling back. Runtime directories are 0700 and sockets 0600; keep Unix socket paths short. Only raw event logs are capped, not progress/session/state files. Use identical store/runtime configuration when operating on the same jobs.

`wait` returns 0 for idle/success, 1 for failure/interruption, 2 for abort, 124 for timeout; timeout leaves the job running. Other operational commands return 1 on errors. `status` and `list` return records (0 when inspection succeeds), so inspect `state`/`error`. Startup errors include the job ID if allocated. Detached storage/log failures stop the affected turn and report failure via socket/disk where possible. An unwritable disk cannot guarantee durable status: consult the private runtime `JOB_ID.error.log` diagnostic fallback. Correct the named resource before retrying, and account for any already-performed side effects.

## Develop and verify

```sh
npm ci
npm test
npm run test:install
```

The development SDK is pinned to `@earendil-works/pi-coding-agent` 1.10.0 for types and tests. Commander is the only production dependency. Installation tests use npm-linked Pi 1.10.0 and a separate Pi 1.11.0 with a mise-style shell launcher.

`npm test` builds/typechecks our files (skipping dependency declaration internals) and exercises compiled CLI subprocesses with the **real RpcClient**, a disposable real Pi extension fixture and an external fake Pi process. It includes inherited settlement, abort, recovery, and concurrent-send races plus focused failure cases. `test:install` packs the package, installs it in a disposable consumer, and verifies an actual commit-pinned local Git dependency and clean production-only `npm ci`; commit current changes first for the Git snapshot. No provider credentials or paid inference are used. No registry publishing/release workflows are provided.

MIT licensed; see [source attribution](NOTICE.md).

---
name: pi-ctl
description: Delegate coding work to detached Pi jobs; monitor, steer, and resume them.
---

# Delegating with pi-ctl

Use `pi-ctl --skill` for these authoritative generic instructions, and `pi-ctl --help` or `pi-ctl <command> --help` for syntax. Both are offline, read-only, and require no credentials, jobs, valid operational configuration, or writable storage. Actual jobs run Pi with the caller's environment, credentials, resources, tools, and permissions. They are not a sandbox. Do not put secrets in prompts or logs.

## Parent orchestration duty

You remain responsible for scope, isolation, monitoring, review, and reporting. Give each fresh job a focused task, explicit working directory (prefer an assigned Git worktree), constraints, acceptance tests, and requested result format. Separate new jobs have fresh sessions; `send` deliberately resumes the same session. Do not have multiple jobs mutate the same worktree or live resources concurrently. Follow the caller's model and approval policies; no provider, model, gateway, or network access is implicitly selected by pi-ctl. Pi itself can access its configured providers and tools when a job is launched.

## Start, wait, inspect, resume

```sh
pi-ctl start --cwd /absolute/worktree --name fix-widget --prompt-file /tmp/task.md
# Save the printed job ID, not a shell PID.
pi-ctl wait JOB_ID --json
pi-ctl status JOB_ID --json
pi-ctl logs JOB_ID --tail 30
pi-ctl send JOB_ID 'Review the test failure and fix it'
pi-ctl wait JOB_ID --json
```

`start` accepts prompt words, `--prompt-file PATH`, or stdin (`-` explicitly). `--cwd` defaults to the caller's cwd; `--name` labels the ID. `start` and `send` accept `--model PATTERN` and `--thinking LEVEL` and support `--json`. Without overrides, Pi selects its normal model/settings. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; model support varies. A model pattern can include Pi's native `:thinking` suffix. `send` only accepts settled jobs, reuses cwd/session, and preserves prior settings unless overridden. A failed `send` restores the previous job record if submission never started or Pi explicitly rejected it. If prompt acceptance is uncertain, inspect the session before retrying: work may already have started.

Starting successfully means the prompt was accepted, not that the work succeeded. Save the job ID immediately. Startup failures include the allocated job ID where allocation has occurred: inspect its status/logs if available. Failed validation before allocation has no job ID.

`wait` waits for the full turn (including retries and queued follow-ups) to settle, and returns the summary or job JSON. `--timeout SECONDS` is a positive deadline; timeout does not stop the job. Exit codes: **0** idle/success, **1** failure/interruption/invalid invocation, **2** aborted (from wait), **124** wait timeout. `status`/`list` are inspection commands and return 0 even when a record says failed; read `state` and `error`. `list --json` lists job records. Other operational commands use 0 for accepted operations and 1 for errors.

Waiters are disposable: stopping a `pi-ctl wait` process never stops its detached job. If the caller supports background processes and completion notifications, run the waiter in that facility and arrange a completion notification using the caller's documented mechanism. Keep the ID and check the wait exit code/output when notified; do not invent a notification flag or assume pi-ctl sends notifications itself. Otherwise run a blocking waiter or inspect status/logs at reasonable intervals. Do not abandon monitoring or declare completion merely because start returned.

## Live controls and logs

```sh
pi-ctl steer JOB_ID 'Keep the change focused'
pi-ctl follow-up JOB_ID 'After this, run the full tests'
pi-ctl abort JOB_ID
pi-ctl logs JOB_ID --raw --tail 10
```

`steer` queues a message for the next model step; `follow-up` queues work after the active work. Both accept prompt words, stdin, `--prompt-file`, and `--json`; use `send` after settlement instead. `abort --json` clears queued messages and aborts the active turn. `logs` shows readable progress, `--raw` JSONL events, `--tail N` the last N lines. Blocking extension dialogs are automatically canceled; notifications are logged. Review actual files/diffs/tests before accepting the child's report.

## Storage, defaults, and failures

Linux only; Node >=22.19; `start` and `send` load the RPC client and worker from the first `pi` on `PATH`. Use a trusted installation with a compatible SDK. No private fallback. Inspection does not require Pi. One detached orchestrator and one Pi worker exist per active turn; no resident idle daemon. Job state, `session.jsonl`, `progress.log`, and `events.jsonl` persist under the job store. Use the same store/runtime configuration for all commands on a job. Existing formats are preserved; no automatic migration or cleanup.

No `PI_CTL_*` configuration is required. Optional settings:

- `PI_CTL_DIR`: job store; otherwise `$XDG_CACHE_HOME/pi-ctl`, then `~/.cache/pi-ctl`. No application-specific home detection.
- `PI_CTL_RUNTIME_DIR`: runtime root; otherwise `$XDG_RUNTIME_DIR`, then OS temporary directory. A per-store hashed subdirectory is appended; directories are private (0700), sockets 0600. Keep socket paths short enough for Linux Unix sockets.
- `PI_CTL_MAX_EVENT_LOG_BYTES`: non-negative integer bytes, default **10485760** (10 MiB); **0** explicitly unlimited. Only raw event logs are capped, not progress/session/state files. A truncation marker replaces older events when capped; if the cap is too small for a JSONL marker, raw records are discarded.
- `PI_CTL_PI_CLI`: override only the worker with a JavaScript RPC entry file, not a shell shim. This no longer bypasses SDK discovery: Pi must still be on `PATH`.
- `PI_CTL_EXTENSIONS`: unset preserves normal discovery. A JSON array like `["/absolute/tool.ts","builtin:mcp"]` selects only those extension sources; `[]` disables all extensions. Keep the same setting on start and send.

Explicit empty/malformed overrides are errors, not requests for defaults. Unusable storage, runtime sockets, or Pi startup fail nonzero with diagnostics; correct the named setting/path and retry. Detached persistence or logging failure terminates the run rather than reporting success. `wait` and `status` expose failure where durable storage permits. If the jobs disk is unusable, durable status cannot be promised: check stderr and the runtime directory's `JOB_ID.error.log` fallback. A job with a dead orchestrator is reconciled as interrupted on later inspection. Investigate before resuming; do not silently retry work that may already have side effects.

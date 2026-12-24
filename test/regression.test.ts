import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getJobSocketPath, reconcileJobById, resolveRuntimeDir, writeJobStateAtomic, type JobRecord } from "../dist/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(HERE, "..", "dist", "cli.js");
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi-rpc.ts");

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: Record<string, string>, stdinText?: string, binPath = CLI_PATH): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    if (stdinText !== undefined) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as { code?: string }).code === "EPERM"; }
}

async function waitUntil(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("Condition not met before timeout");
}

describe("pi-ctl per-job detached orchestrator", () => {
  let tmpDir: string;
  let jobsDir: string;
  let runtimeDir: string;
  let workDir: string;
  let env: Record<string, string>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ctl-test-"));
    jobsDir = path.join(tmpDir, "jobs");
    runtimeDir = path.join(tmpDir, "run");
    workDir = path.join(tmpDir, "work");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    env = {
      ...(process.env as Record<string, string>),
      PATH: `${path.join(HERE, '../node_modules/.bin')}:${path.dirname(process.execPath)}`,
      PI_CTL_DIR: jobsDir,
      PI_CTL_RUNTIME_DIR: runtimeDir,
      PI_CTL_PI_CLI: FAKE_PI,
    };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("terminates detached runs on raw-log failure and reports failure to wait/status with runtime diagnostics", async () => {
    const start = await runCli(["start", "--cwd", workDir, "[slow:800] log failure"], env);
    assert.equal(start.code, 0, start.stderr);
    const id = start.stdout.trim();
    const events = path.join(jobsDir, id, "events.jsonl");
    fs.rmSync(events, { force: true });
    fs.mkdirSync(events);
    const waited = await runCli(["wait", id, "--json"], env);
    assert.equal(waited.code, 1, waited.stdout + waited.stderr);
    const job = JSON.parse(waited.stdout);
    assert.equal(job.state, "failed");
    assert.match(job.error, /events.jsonl/);
    const status = await runCli(["status", id, "--json"], env);
    assert.equal(JSON.parse(status.stdout).state, "failed");
    const diag = path.join(resolveRuntimeDir(env, jobsDir), `${id}.error.log`);
    assert.match(fs.readFileSync(diag, "utf8"), /events.jsonl/);
  });

  it("a steering progress-write failure terminates the run rather than merely rejecting the command", async () => {
    const start = await runCli(["start", "--cwd", workDir, "[slow:1500] progress failure"], env);
    assert.equal(start.code, 0, start.stderr);
    const id = start.stdout.trim();
    const progress = path.join(jobsDir, id, "progress.log");
    fs.rmSync(progress, { force: true }); fs.mkdirSync(progress);
    const steered = await runCli(["steer", id, "test progress"], env);
    assert.equal(steered.code, 1);
    const status = JSON.parse((await runCli(["status", id, "--json"], env)).stdout);
    assert.equal(status.state, "failed");
    assert.match(status.error, /progress.log/);
  });

  it("reports an actionable allocated job ID when a runtime socket path is too long", async () => {
    const result = await runCli(["start", "--cwd", workDir, "--name", "longpath", "task"], { ...env, PI_CTL_RUNTIME_DIR: path.join(tmpDir, "r".repeat(100)) });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /Job longpath-[a-f0-9]+ failed to start:/);
    assert.match(result.stderr, /PI_CTL_RUNTIME_DIR.*shorter|shorter.*PI_CTL_RUNTIME_DIR/);
  });

  it("delivers in-memory failure to an attached waiter and runtime diagnostics when durable state cannot be written", async () => {
    const start = await runCli(["start", "--cwd", workDir, "[slow:900] state failure"], env);
    assert.equal(start.code, 0, start.stderr);
    const id = start.stdout.trim();
    const running = JSON.parse((await runCli(["status", id, "--json"], env)).stdout);
    const waiting = runCli(["wait", id, "--json"], env);
    await new Promise((r) => setTimeout(r, 150));
    const state = path.join(jobsDir, id, "state.json");
    fs.rmSync(state); fs.mkdirSync(state);
    const waited = await waiting;
    assert.equal(waited.code, 1, waited.stdout + waited.stderr);
    assert.equal(JSON.parse(waited.stdout).state, "failed");
    assert.match(JSON.parse(waited.stdout).error, /state.json/);
    await waitUntil(() => !isPidAlive(running.runnerPid) && !isPidAlive(running.workerPid));
    const diag = path.join(resolveRuntimeDir(env, jobsDir), `${id}.error.log`);
    assert.match(fs.readFileSync(diag, "utf8"), /Cannot persist failure/);
    assert.equal((await runCli(["status", id], env)).code, 1);
  });

  it("fails visibly on unusable jobs/runtime paths or missing RPC entry with allocated IDs", async () => {
    const blocked = path.join(tmpDir, "not-a-directory"); fs.writeFileSync(blocked, "blocked");
    for (const override of [{ PI_CTL_DIR: blocked }, { PI_CTL_RUNTIME_DIR: blocked }, { PI_CTL_PI_CLI: path.join(tmpDir, "missing-rpc.js") }]) {
      const result = await runCli(["start", "--cwd", workDir, "--name", "badresource", "task"], { ...env, ...override });
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, /Job badresource-[a-f0-9]+ failed to start:/);
      assert.match(result.stderr, /not-a-directory|missing-rpc/);
    }
  });

  it("honors even tiny explicit raw-event caps without capping progress logs", async () => {
    const capped = { ...env, PI_CTL_MAX_EVENT_LOG_BYTES: "1" };
    const start = await runCli(["start", "--cwd", workDir, "tiny cap"], capped);
    assert.equal(start.code, 0, start.stderr);
    const id = start.stdout.trim();
    assert.equal((await runCli(["wait", id], capped)).code, 0);
    assert.ok(fs.statSync(path.join(jobsDir, id, "events.jsonl")).size <= 1);
    assert.match((await runCli(["logs", id], capped)).stdout, /tiny cap/);
  });

  it("caps raw logs at the default 10 MiB while zero explicitly preserves oversized events", async () => {
    for (const unlimited of [false, true]) {
      const config = { ...env };
      delete config.PI_CTL_MAX_EVENT_LOG_BYTES;
      if (unlimited) config.PI_CTL_MAX_EVENT_LOG_BYTES = "0";
      const start = await runCli(["start", "--cwd", workDir, "[raw-bytes:11534336] large event"], config);
      assert.equal(start.code, 0, start.stderr);
      const id = start.stdout.trim();
      assert.equal((await runCli(["wait", id], config)).code, 0);
      const raw = await runCli(["logs", id, "--raw"], config);
      assert.equal(raw.code, 0, raw.stderr);
      if (unlimited) {
        assert.ok(Buffer.byteLength(raw.stdout) > 11534336);
        assert.doesNotMatch(raw.stdout, /pi_ctl_event_log_truncated/);
      } else {
        assert.ok(Buffer.byteLength(raw.stdout) <= 10485760);
        assert.match(raw.stdout, /pi_ctl_event_log_truncated/);
      }
    }
  });

  it("starts a job, enforces 0600 socket perms while active, settles via wait, and exits runner+Pi immediately", async () => {
    const startRes = await runCli(
      ["start", "--cwd", workDir, "--name", "smoke", "--model", "bifrost/test-model", "--thinking", "low",
        "[slow:250] [echo-env:BIFROST_URL,PB_URL] build widget"],
      { ...env, BIFROST_URL: "http://bifrost:8080", PB_URL: "http://pb:8090" },
    );
    assert.equal(startRes.code, 0, startRes.stderr);
    const jobId = startRes.stdout.trim();
    assert.match(jobId, /^smoke-[0-9a-f]{6}$/);

    const subdirs = fs.readdirSync(runtimeDir);
    assert.equal(subdirs.length, 1);
    const sockDir = path.join(runtimeDir, subdirs[0]!);
    assert.equal(fs.statSync(sockDir).mode & 0o777, 0o700);
    const sockPath = path.join(sockDir, `${jobId}.sock`);
    assert.equal(fs.statSync(sockPath).mode & 0o777, 0o600);

    const running = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(running.state, "running");
    const workerPid = running.workerPid as number;
    const runnerPid = running.runnerPid as number;
    assert.ok(workerPid > 0 && runnerPid > 0);

    const waitRes = await runCli(["wait", jobId], env);
    assert.equal(waitRes.code, 0, waitRes.stderr);
    assert.match(waitRes.stdout, /state=idle/);
    assert.match(waitRes.stdout, /build widget/);
    assert.match(waitRes.stdout, /BIFROST_URL=http:\/\/bifrost:8080 PB_URL=http:\/\/pb:8090/);

    await waitUntil(() => !isPidAlive(runnerPid) && !isPidAlive(workerPid) && !fs.existsSync(sockPath));

    const settled = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(settled.state, "idle");
    assert.equal(settled.workerPid, null);
    assert.equal(settled.runnerPid, null);
    assert.equal(settled.model, "bifrost/test-model");
    assert.equal(settled.thinking, "low");

    const listRes = await runCli(["list"], env);
    assert.equal(listRes.code, 0);
    assert.match(listRes.stdout, /ID\s+STATE\s+MODEL\s+THINKING\s+TOKENS\s+COST\s+UPDATED\s+LAST ACTIVITY\s+CWD/);
    assert.match(listRes.stdout, new RegExp(`${jobId}\\s+idle\\s+bifrost/test-model\\s+low`));
  });

  it("supports stdin (-), --prompt-file, input validation, and rejects path-traversal job IDs", async () => {
    const stdinStart = await runCli(["start", "--cwd", workDir, "-"], env, "from stdin prompt");
    assert.equal(stdinStart.code, 0, stdinStart.stderr);
    const wait1 = await runCli(["wait", stdinStart.stdout.trim()], env);
    assert.equal(wait1.code, 0);
    assert.match(wait1.stdout, /from stdin prompt/);

    const promptFile = path.join(tmpDir, "prompt.txt");
    fs.writeFileSync(promptFile, "from file prompt", "utf8");
    const fileStart = await runCli(["start", "--cwd", workDir, "--prompt-file", promptFile], env);
    assert.equal(fileStart.code, 0, fileStart.stderr);
    assert.match((await runCli(["wait", fileStart.stdout.trim()], env)).stdout, /from file prompt/);

    assert.equal((await runCli(["start", "--cwd", workDir, "--thinking", "bogus", "hi"], env)).code, 1);
    assert.equal((await runCli(["start", "--cwd", path.join(tmpDir, "nope"), "hi"], env)).code, 1);
    assert.equal((await runCli(["status", "../escape"], env)).code, 1);
  });

  it("wait --timeout exits 124 and SIGKILLing a waiter never kills the running job", async () => {
    const jobId = (await runCli(["start", "--cwd", workDir, "[slow:600] resilient job"], env)).stdout.trim();

    const timedOut = await runCli(["wait", jobId, "--timeout", "0.1", "--json"], env);
    assert.equal(timedOut.code, 124);
    assert.equal((JSON.parse(timedOut.stdout) as { timedOut: boolean }).timedOut, true);

    const waiter = spawn(CLI_PATH, ["wait", jobId], { env, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 80));
    waiter.kill("SIGKILL");
    await new Promise<void>((r) => waiter.once("close", () => r()));

    const finalWait = await runCli(["wait", jobId], env);
    assert.equal(finalWait.code, 0, finalWait.stderr);
    assert.match(finalWait.stdout, /resilient job/);
  });

  it("handles steer, follow-up, and rejects them when idle", async () => {
    const jobId = (await runCli(["start", "--cwd", workDir, "[slow:300] initial task"], env)).stdout.trim();

    const steerRes = await runCli(["steer", jobId, "keep it tiny"], env);
    assert.equal(steerRes.code, 0, steerRes.stderr);
    const fuRes = await runCli(["follow-up", jobId, "add tests"], env);
    assert.equal(fuRes.code, 0, fuRes.stderr);

    const waitRes = await runCli(["wait", jobId], env);
    assert.equal(waitRes.code, 0);
    assert.match(waitRes.stdout, /add tests/);

    const logs = (await runCli(["logs", jobId], env)).stdout;
    assert.match(logs, /\[steer\] keep it tiny/);
    assert.match(logs, /\[follow-up\] add tests/);
    assert.match(logs, /\[steered: keep it tiny\]/);

    const idleSteer = await runCli(["steer", jobId, "too late"], env);
    assert.equal(idleSteer.code, 1);
    assert.match(idleSteer.stderr, /pi-ctl send/);
  });

  it("abort clears queued follow-ups before aborting and wait exits 2", async () => {
    const jobId = (await runCli(["start", "--cwd", workDir, "[slow:1500] long run"], env)).stdout.trim();
    assert.equal((await runCli(["follow-up", jobId, "should never run"], env)).code, 0);

    const abortRes = await runCli(["abort", jobId], env);
    assert.equal(abortRes.code, 0, abortRes.stderr);
    assert.match(abortRes.stdout, /state=aborted/);

    const waitRes = await runCli(["wait", jobId], env);
    assert.equal(waitRes.code, 2);
    assert.doesNotMatch(waitRes.stdout, /should never run/);

    assert.equal((await runCli(["abort", jobId], env)).code, 1);
  });

  it("resumes session via send with native --model/--thinking, rejects while running, and rolls back pre-prompt errors", async () => {
    const jobId = (await runCli(["start", "--cwd", workDir, "[slow:250] turn one"], env)).stdout.trim();

    const busySend = await runCli(["send", jobId, "too early"], env);
    assert.equal(busySend.code, 1);
    assert.match(busySend.stderr, /steer|follow-up/);

    assert.equal((await runCli(["wait", jobId], env)).code, 0);

    const badSend = await runCli(["send", jobId, "[reject-prompt] nope"], env);
    assert.equal(badSend.code, 1);
    const afterBad = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(afterBad.state, "idle");
    assert.equal(afterBad.workerPid, null);

    const sendRes = await runCli(
      ["send", jobId, "--model", "openai/gpt-5:medium", "[recall] turn two"],
      env,
    );
    assert.equal(sendRes.code, 0, sendRes.stderr);
    const wait2 = await runCli(["wait", jobId, "--json"], env);
    assert.equal(wait2.code, 0);
    const job2 = JSON.parse(wait2.stdout) as Record<string, unknown>;
    assert.equal(job2.model, "openai/gpt-5");
    assert.equal(job2.thinking, "medium");
    assert.match(String(job2.lastAssistantText), /turn one/);
    assert.match(String(job2.lastAssistantText), /turn two/);
  });

  it("auto-cancels blocking extension_ui_request dialogs and isolates multi-turn failure/abort summaries", async () => {
    const uiJob = (await runCli(["start", "--cwd", workDir, "[ui-dialog] confirm task"], env)).stdout.trim();
    const uiWait = await runCli(["wait", uiJob], env);
    assert.equal(uiWait.code, 0, uiWait.stderr);
    assert.match((await runCli(["logs", uiJob], env)).stdout, /\[ui:auto-cancel\] method=confirm/);

    // Turn 1 succeeds with secret text; turn 2 fails -> must NOT leak turn 1 text
    const jobId = (await runCli(["start", "--cwd", workDir, "secret-turn-1-text"], env)).stdout.trim();
    assert.equal((await runCli(["wait", jobId], env)).code, 0);

    assert.equal((await runCli(["send", jobId, "[error:rate limit] fail turn"], env)).code, 0);
    const failWait = await runCli(["wait", jobId, "--json"], env);
    assert.equal(failWait.code, 1);
    const failedJob = JSON.parse(failWait.stdout) as Record<string, unknown>;
    assert.equal(failedJob.state, "failed");
    assert.equal(failedJob.lastAssistantText, null);
    assert.match(String(failedJob.error), /rate limit/);

    // Turn 3 aborts with empty text -> must still NOT leak turn 1 text
    assert.equal((await runCli(["send", jobId, "[aborted-empty] cancel turn"], env)).code, 0);
    const abortWait = await runCli(["wait", jobId, "--json"], env);
    assert.equal(abortWait.code, 2);
    assert.equal((JSON.parse(abortWait.stdout) as Record<string, unknown>).lastAssistantText, null);
  });

  it("handles prompt 'handled' disposition, Pi crash, bounded events.jsonl + logs --tail/--raw, and SIGKILL/restart reconciliation", async () => {
    // Immediate handled disposition
    const handledId = (await runCli(["start", "--cwd", workDir, "[handled] /slash"], env)).stdout.trim();
    const handledWait = await runCli(["wait", handledId], env);
    assert.equal(handledWait.code, 0);

    // Bounded events.jsonl + logs --tail/--raw
    const boundedEnv = { ...env, PI_CTL_MAX_EVENT_LOG_BYTES: "600" };
    const logId = (await runCli(["start", "--cwd", workDir, "[two-step:40] log test"], boundedEnv)).stdout.trim();
    assert.equal((await runCli(["wait", logId], boundedEnv)).code, 0);
    const eventsPath = path.join(jobsDir, logId, "events.jsonl");
    assert.ok(fs.statSync(eventsPath).size <= 600);
    const rawLogs = (await runCli(["logs", logId, "--raw"], boundedEnv)).stdout;
    assert.match(rawLogs, /pi_ctl_event_log_truncated/);
    const tail2 = (await runCli(["logs", logId, "--tail", "2"], boundedEnv)).stdout.trim().split("\n");
    assert.equal(tail2.length, 2);

    // Pi crash marks failed and unblocks waiter
    const crashId = (await runCli(["start", "--cwd", workDir, "[crash:80] boom"], env)).stdout.trim();
    const crashWait = await runCli(["wait", crashId, "--json"], env);
    assert.equal(crashWait.code, 1);
    assert.equal((JSON.parse(crashWait.stdout) as Record<string, unknown>).state, "failed");

    // SIGKILL on runner while waiter is attached -> waiter unblocks with exit 1 & interrupted
    const killId = (await runCli(["start", "--cwd", workDir, "[slow:3000] kill runner"], env)).stdout.trim();
    const killJob = JSON.parse((await runCli(["status", killId, "--json"], env)).stdout) as Record<string, unknown>;
    const waitPromise = runCli(["wait", killId, "--json"], env);
    await new Promise((r) => setTimeout(r, 80));
    process.kill(killJob.runnerPid as number, "SIGKILL");
    const killedWait = await waitPromise;
    assert.equal(killedWait.code, 1);
    assert.equal((JSON.parse(killedWait.stdout) as Record<string, unknown>).state, "interrupted");
    await waitUntil(() => !isPidAlive(killJob.workerPid as number));

    // Container restart simulation: running state on disk, runtime dir wiped -> reconciled to interrupted
    const fakeId = "restarted-abc123";
    const fakeDir = path.join(jobsDir, fakeId);
    fs.mkdirSync(fakeDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeDir, "state.json"),
      JSON.stringify({
        id: fakeId, name: null, state: "running", cwd: workDir, sessionFile: path.join(fakeDir, "session.jsonl"),
        model: null, requestedModel: null, thinking: null, workerPid: 999999, runnerPid: 999998,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startedAt: new Date().toISOString(),
        settledAt: null, lastActivityAt: new Date().toISOString(), lastActivity: "[agent] started",
        lastAssistantText: null, error: null, stats: null, runCount: 1,
      }),
    );
    const rec = JSON.parse((await runCli(["status", fakeId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(rec.state, "interrupted");
    assert.equal(rec.workerPid, null);
    assert.equal(rec.runnerPid, null);
  });

  it("reconcileJobById avoids TOCTOU clobber on settlement and preserves running jobs when probe is inconclusive but runnerPid is alive", async () => {
    const rtDir = resolveRuntimeDir(env, jobsDir);
    fs.mkdirSync(rtDir, { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const makeJob = (id: string, runnerPid: number): JobRecord => ({
      id, name: null, state: "running", cwd: workDir, sessionFile: path.join(jobsDir, id, "session.jsonl"),
      model: null, requestedModel: null, thinking: null, workerPid: null, runnerPid,
      createdAt: now, updatedAt: now, startedAt: now, settledAt: null,
      lastActivityAt: now, lastActivity: "[agent] started", lastAssistantText: null, error: null, stats: null, runCount: 1,
    });

    // TOCTOU: state.json transitions to idle while reconcileJobById is awaiting socket probe
    const toctouJob = makeJob("toctou-race", 999999);
    writeJobStateAtomic(jobsDir, toctouJob);
    const toctouSock = getJobSocketPath(rtDir, toctouJob.id);
    const srv1 = net.createServer();
    await new Promise<void>((r) => srv1.listen(toctouSock, () => r()));
    fs.chmodSync(toctouSock, 0o000);
    const reconcilePromise = reconcileJobById(jobsDir, rtDir, toctouJob.id);
    writeJobStateAtomic(jobsDir, { ...toctouJob, state: "idle", runnerPid: null, settledAt: now, lastAssistantText: "finished cleanly" });
    const afterToctou = await reconcilePromise;
    await new Promise<void>((r) => srv1.close(() => r()));
    assert.equal(afterToctou?.state, "idle");
    assert.equal(afterToctou?.lastAssistantText, "finished cleanly");

    // Inconclusive probe (EACCES -> timeout) with live runnerPid must NOT unlink socket or mark interrupted
    const liveJob = makeJob("live-pid-job", process.pid);
    writeJobStateAtomic(jobsDir, liveJob);
    const liveSock = getJobSocketPath(rtDir, liveJob.id);
    const srv2 = net.createServer();
    await new Promise<void>((r) => srv2.listen(liveSock, () => r()));
    fs.chmodSync(liveSock, 0o000);
    const liveRec = await reconcileJobById(jobsDir, rtDir, liveJob.id);
    assert.equal(liveRec?.state, "running");
    assert.ok(fs.existsSync(liveSock), "live runner socket must not be unlinked");
    await new Promise<void>((r) => srv2.close(() => r()));

    // Same inconclusive probe with dead runnerPid MUST mark interrupted and unlink socket
    const deadJob = makeJob("dead-pid-job", 999999);
    writeJobStateAtomic(jobsDir, deadJob);
    const deadSock = getJobSocketPath(rtDir, deadJob.id);
    const srv3 = net.createServer();
    await new Promise<void>((r) => srv3.listen(deadSock, () => r()));
    fs.chmodSync(deadSock, 0o000);
    const deadRec = await reconcileJobById(jobsDir, rtDir, deadJob.id);
    assert.equal(deadRec?.state, "interrupted");
    assert.ok(!fs.existsSync(deadSock), "dead runner socket must be unlinked");
    await new Promise<void>((r) => srv3.close(() => r()));
  });

  it("handles late wait during shutdown without deadlocking, closes idle sockets, rejects steer during teardown, aborts wedged Pi fast, and resets lastErr", async () => {
    const rtDir = resolveRuntimeDir(env, jobsDir);

    // Late wait + idle half-open socket + steer during shutdown
    const jobId = (await runCli(["start", "--cwd", workDir, "[slow:60] [slow-meta:450] teardown test"], env)).stdout.trim();
    const sockPath = getJobSocketPath(rtDir, jobId);
    const status0 = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    const runnerPid = status0.runnerPid as number;
    const idleSock = net.createConnection(sockPath);
    idleSock.on("error", () => {});
    await new Promise<void>((r) => idleSock.once("connect", () => r()));

    // Wait until agent_settled starts shutdown (refreshMeta delayed 450ms)
    await new Promise((r) => setTimeout(r, 150));
    const [lateWait, lateSteer] = await Promise.all([
      runCli(["wait", jobId, "--timeout", "4"], env),
      runCli(["steer", jobId, "too late during teardown"], env),
    ]);
    assert.equal(lateWait.code, 0, lateWait.stderr);
    assert.match(lateWait.stdout, /state=idle/);
    assert.equal(lateSteer.code, 1, "steer during shutdown must be rejected");
    await waitUntil(() => !isPidAlive(runnerPid) && !fs.existsSync(sockPath));
    idleSock.destroy();

    // Abort on wedged Pi must settle via 1500ms fallback without hanging 60s on refreshMeta
    const wedgeId = (await runCli(["start", "--cwd", workDir, "[slow:5000] [wedge-abort] wedged task"], env)).stdout.trim();
    const t0 = Date.now();
    const abortRes = await runCli(["abort", wedgeId], env);
    const elapsed = Date.now() - t0;
    assert.equal(abortRes.code, 0, abortRes.stderr);
    assert.match(abortRes.stdout, /state=aborted/);
    assert.ok(elapsed < 4000, `wedged abort should finish via 1500ms fallback, took ${elapsed}ms`);
    assert.equal((await runCli(["wait", wedgeId], env)).code, 2);

    // Stale errorMessage on earlier assistant message must not leak into later error without errorMessage
    const errId = (await runCli(["start", "--cwd", workDir, "[stale-err-then-err] retry"], env)).stdout.trim();
    const errWait = await runCli(["wait", errId, "--json"], env);
    assert.equal(errWait.code, 1);
    const errJob = JSON.parse(errWait.stdout) as Record<string, unknown>;
    assert.equal(errJob.error, "Pi run ended with an error");

    // Transient client.abort() error must reset abortRequested so subsequent normal settlement stays idle (exit 0)
    const failAbortId = (await runCli(["start", "--cwd", workDir, "[slow:1200] [fail-abort] keep running"], env)).stdout.trim();
    const failAbortRes = await runCli(["abort", failAbortId], env);
    assert.equal(failAbortRes.code, 1);
    assert.match(failAbortRes.stderr, /transient abort error/);
    const afterFailAbort = await runCli(["wait", failAbortId], env);
    assert.equal(afterFailAbort.code, 0, afterFailAbort.stderr);
    assert.match(afterFailAbort.stdout, /state=idle/);

    // Fresh start failure before prompt acceptance includes job_id in error so caller can inspect status/logs
    const failedStart = await runCli(["start", "--cwd", workDir, "--name", "badstart", "[reject-prompt]"], env);
    assert.equal(failedStart.code, 1);
    const idMatch = failedStart.stderr.match(/Job (badstart-[a-f0-9]+) failed to start:/);
    assert.ok(idMatch, `expected job ID in start error stderr, got: ${failedStart.stderr}`);
    const failedStatus = JSON.parse((await runCli(["status", idMatch[1]!, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(failedStatus.state, "failed");
  });

  it("records prompt acceptance even when Pi acknowledges and settles in one write", async () => {
    const start = await runCli(["start", "--cwd", workDir, "[instant]"], env);
    assert.equal(start.code, 0, start.stderr);
    const id = start.stdout.trim();
    assert.equal((await runCli(["wait", id], env)).code, 0);
    assert.match((await runCli(["logs", id], env)).stdout, /\[prompt\] submitted \(run #1\)/);
  });

  it("reports uncertain acceptance instead of restoring idle when Pi exits before acknowledging send", async () => {
    const id = (await runCli(["start", "--cwd", workDir, "first"], env)).stdout.trim();
    assert.equal((await runCli(["wait", id], env)).code, 0);
    const send = await runCli(["send", id, "[exit-before-ack]"], env);
    assert.equal(send.code, 1);
    assert.match(send.stderr, /prompt acceptance uncertain/i);
    const job = JSON.parse((await runCli(["status", id, "--json"], env)).stdout);
    assert.equal(job.state, "interrupted");
    assert.match(job.error, /prompt acceptance uncertain/i);
    assert.equal(job.runCount, 2);
  });

  it("rolls back pre-prompt Pi crash and SIGTERM on send without logging submitted, and serializes concurrent send with bind lock", async () => {
    const jobId = (await runCli(["start", "--cwd", workDir, "turn one"], env)).stdout.trim();
    assert.equal((await runCli(["wait", jobId], env)).code, 0);

    // Pre-prompt Pi crash during get_state on send -> exit 1, prior idle state preserved, no run #2 submitted log
    const crashSend = await runCli(["send", jobId, "--model", "crash-on-get-state", "should not commit"], env);
    assert.equal(crashSend.code, 1, "pre-prompt crash on send must fail");
    const afterCrash = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(afterCrash.state, "idle");
    assert.equal(afterCrash.runCount, 1);
    assert.doesNotMatch((await runCli(["logs", jobId], env)).stdout, /\[prompt\] submitted \(run #2\)/);

    // Pre-prompt SIGTERM on runner during send -> exit 1, prior idle state preserved, no run #2 submitted log
    const sigSendPromise = runCli(["send", jobId, "--model", "stall-on-get-state", "interrupted before prompt"], env);
    let runnerPid = 0;
    await waitUntil(() => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(jobsDir, jobId, "state.json"), "utf8")) as Record<string, unknown>;
        if (s.runCount === 2 && typeof s.runnerPid === "number" && s.runnerPid > 0) { runnerPid = s.runnerPid; return true; }
      } catch { /* ignore */ }
      return false;
    });
    process.kill(runnerPid, "SIGTERM");
    const sigSend = await sigSendPromise;
    assert.equal(sigSend.code, 1, "pre-prompt SIGTERM on send must fail");
    const afterSig = JSON.parse((await runCli(["status", jobId, "--json"], env)).stdout) as Record<string, unknown>;
    assert.equal(afterSig.state, "idle");
    assert.equal(afterSig.runCount, 1);
    assert.doesNotMatch((await runCli(["logs", jobId], env)).stdout, /\[prompt\] submitted \(run #2\)/);

    // Concurrent send race: 3 simultaneous sends -> exactly 1 succeeds, 2 fail, runCount === 2
    const results = await Promise.all([
      runCli(["send", jobId, "[slow:250] race-1"], env),
      runCli(["send", jobId, "[slow:250] race-2"], env),
      runCli(["send", jobId, "[slow:250] race-3"], env),
    ]);
    assert.equal(results.filter((r) => r.code === 0).length, 1, `expected 1 winner, got ${results.map((r) => r.code).join(",")}`);
    assert.equal(results.filter((r) => r.code === 1).length, 2);
    const afterRaceWait = await runCli(["wait", jobId, "--json"], env);
    assert.equal(afterRaceWait.code, 0, afterRaceWait.stderr);
    assert.equal((JSON.parse(afterRaceWait.stdout) as Record<string, unknown>).runCount, 2);
  });
});

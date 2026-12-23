#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import {
  EXIT_CODES, THINKING_LEVELS, assertValidJobId, compactText, generateJobId,
  getJobSocketPath, isJobSettled, isThinkingLevel, notRunningMessage, readJobLogs,
  reconcileAllJobs, reconcileJobById, resolveJobsDir, resolveRuntimeDir, validateEnvironment,
  type JobRecord, type OrchestratorInit, type ThinkingLevel,
} from "./store.js";

const ORCHESTRATOR_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "orchestrator.js");

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveText(promptFile: string | undefined, parts: string[]): Promise<string> {
  if (promptFile) {
    if (!fs.existsSync(promptFile)) throw new Error(`Prompt file not found: ${promptFile}`);
    return fs.readFileSync(promptFile, "utf8");
  }
  if (parts.length === 1 && parts[0] === "-") return readStdin();
  return parts.length > 0 ? parts.join(" ") : process.stdin.isTTY ? "" : readStdin();
}

function parseThinking(val: string | undefined): ThinkingLevel | undefined {
  if (val !== undefined && !isThinkingLevel(val)) throw new Error(`Invalid --thinking level "${val}". Valid levels: ${THINKING_LEVELS.join(", ")}`);
  return val as ThinkingLevel | undefined;
}

type LineResult = { kind: "ok"; data: Record<string, unknown> } | { kind: "timedOut" } | { kind: "closed" };

function readJsonLine(stream: Readable, timeoutMs?: number): Promise<LineResult> {
  return new Promise((resolve) => {
    let buf = "", done = false;
    const finish = (r: LineResult) => { if (!done) { done = true; if (t) clearTimeout(t); stream.removeAllListeners(); stream.on("error", () => {}); stream.destroy(); resolve(r); } };
    const t = timeoutMs !== undefined ? setTimeout(() => finish({ kind: "timedOut" }), timeoutMs) : null;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) { try { finish({ kind: "ok", data: JSON.parse(buf.slice(0, nl)) as Record<string, unknown> }); } catch { finish({ kind: "closed" }); } }
    });
    stream.once("end", () => finish({ kind: "closed" }));
    stream.once("close", () => finish({ kind: "closed" }));
    stream.once("error", () => finish({ kind: "closed" }));
  });
}

async function spawnOrchestrator(init: OrchestratorInit): Promise<JobRecord> {
  const fail = (msg: string) => new Error(init.action === "start" ? `Job ${init.jobId} failed to start: ${msg}` : msg);
  let diagnosticFd: number;
  try {
    fs.mkdirSync(init.runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(init.runtimeDir, 0o700);
    diagnosticFd = fs.openSync(path.join(init.runtimeDir, `${init.jobId}.error.log`), "a", 0o600);
  } catch (err) { throw fail(`Cannot prepare runtime diagnostics in ${init.runtimeDir}: ${err instanceof Error ? err.message : String(err)}`); }
  const child = (() => {
    try { return spawn(process.execPath, [ORCHESTRATOR_PATH], { detached: true, env: process.env, stdio: ["pipe", "ignore", diagnosticFd, "pipe"] }); }
    finally { fs.closeSync(diagnosticFd); }
  })();
  let spawnErr: Error | null = null;
  child.once("error", (err) => { spawnErr = err; });
  child.stdin!.on("error", () => {});
  child.stdin!.end(JSON.stringify(init));
  const res = await readJsonLine(child.stdio[3] as Readable, 35_000);
  if (res.kind === "timedOut") { try { child.kill("SIGTERM"); } catch { /* ignore */ } child.unref(); throw fail("Timed out waiting for job orchestrator to start"); }
  child.unref();
  if (spawnErr) throw fail(String(spawnErr));
  if (res.kind !== "ok") throw fail("Job orchestrator exited before reporting readiness");
  if (!res.data.ok || !res.data.job) throw fail(String(res.data.error || "Orchestrator failed to start"));
  return res.data.job as JobRecord;
}

function sendSocketCmd(sockPath: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<LineResult> {
  const sock = net.createConnection(sockPath);
  sock.once("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
  return readJsonLine(sock, timeoutMs);
}

const fmtStats = (j: JobRecord) => j.stats
  ? `tokens=${j.stats.tokens.total} (in=${j.stats.tokens.input} out=${j.stats.tokens.output}) tools=${j.stats.toolCalls} cost=$${j.stats.cost.toFixed(4)}`
  : "tokens=0 cost=$0.0000";
const exitCodeFor = (s: JobRecord["state"]) => s === "idle" ? EXIT_CODES.OK : s === "aborted" ? EXIT_CODES.ABORTED : EXIT_CODES.ERROR;
const out = (json: boolean, data: unknown, text: string) => process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : text);

const formatStatus = (j: JobRecord) => [
  `id:            ${j.id}`, ...(j.name ? [`name:          ${j.name}`] : []),
  `state:         ${j.state}`, `cwd:           ${j.cwd}`,
  `model:         ${j.model ?? j.requestedModel ?? "(default)"}`, `thinking:      ${j.thinking ?? "(default)"}`,
  `worker_pid:    ${j.workerPid ?? "-"}`, `created_at:    ${j.createdAt}`, `updated_at:    ${j.updatedAt}`,
  ...(j.settledAt ? [`settled_at:    ${j.settledAt}`] : []), `stats:         ${fmtStats(j)}`,
  ...(j.lastActivity ? [`last_activity: ${j.lastActivity}`] : []), ...(j.error ? [`error:         ${j.error}`] : []),
  `session_file:  ${j.sessionFile}`,
].join("\n") + "\n";

function formatTable(jobs: JobRecord[]): string {
  if (!jobs.length) return "(no jobs)\n";
  const headers = ["ID", "STATE", "MODEL", "THINKING", "TOKENS", "COST", "UPDATED", "LAST ACTIVITY", "CWD"];
  const rows = jobs.map((j) => [
    j.id, j.state, j.model ?? j.requestedModel ?? "-", j.thinking ?? "-",
    String(j.stats?.tokens.total ?? 0), j.stats ? `$${j.stats.cost.toFixed(4)}` : "$0.0000",
    j.updatedAt, j.lastActivity ? compactText(j.lastActivity, 48) : "-", j.cwd,
  ]);
  const w = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (r: string[]) => r.map((v, i) => (i === r.length - 1 ? v : v.padEnd(w[i]!))).join("  ");
  return `${[fmt(headers), ...rows.map(fmt)].join("\n")}\n`;
}

const formatWait = (j: JobRecord) =>
  [`[${j.id}] state=${j.state} ${fmtStats(j)}`, ...(j.error ? [`error: ${j.error}`] : []), ...(j.lastAssistantText ? ["", j.lastAssistantText] : [])].join("\n") + "\n";

let jobsDir: string, runtimeDir: string;

async function requireJob(jobId: string): Promise<JobRecord> {
  assertValidJobId(jobId);
  const job = await reconcileJobById(jobsDir, runtimeDir, jobId);
  if (!job) throw new Error(`Job not found: ${jobId}`);
  return job;
}

async function sendActiveCmd(jobId: string, cmd: "steer" | "follow-up" | "abort", message?: string) {
  const job = await requireJob(jobId);
  if (isJobSettled(job.state)) throw new Error(notRunningMessage(jobId, cmd, job.state));
  const res = await sendSocketCmd(getJobSocketPath(runtimeDir, jobId), message !== undefined ? { cmd, message } : { cmd }, 35_000);
  if (res.kind !== "ok" || !res.data.ok || !res.data.job) {
    throw new Error(res.kind === "ok" && res.data.error ? String(res.data.error) : notRunningMessage(jobId, cmd));
  }
  return { job: res.data.job as JobRecord, disposition: String(res.data.disposition ?? "queued") };
}

const program = new Command().name("pi-ctl").description("Manage detached Pi coding jobs")
  .option("--skill", "Print bundled delegation instructions (offline)")
  .action(() => {
    if (program.opts().skill) process.stdout.write(fs.readFileSync(new URL("../SKILL.md", import.meta.url), "utf8"));
    else program.help();
  })
  .hook("preAction", (_root, command) => {
    if (command === program) return;
    validateEnvironment();
    const options = command.opts();
    for (const [key, flag] of [["cwd", "--cwd"], ["model", "--model"], ["promptFile", "--prompt-file"]]) {
      if (options[key] !== undefined && !String(options[key]).trim()) throw new Error(`${flag} must not be blank`);
    }
    jobsDir = resolveJobsDir();
    runtimeDir = resolveRuntimeDir(process.env, jobsDir);
  })
  .addHelpText("after", `\nThinking levels: ${THINKING_LEVELS.join(", ")}\n`);

program.command("start").description("Start a new detached Pi job")
  .option("--cwd <dir>", "Working directory", process.cwd()).option("--name <label>", "Job label")
  .option("--model <pattern>", "Model override").option("--thinking <level>", "Thinking level")
  .option("--prompt-file <path>", "Read prompt from file").option("--json", "Output JSON", false).argument("[prompt...]")
  .action(async (parts: string[], o: { cwd: string; name?: string; model?: string; thinking?: string; promptFile?: string; json: boolean }) => {
    const cwd = path.resolve(o.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Working directory does not exist: ${o.cwd}`);
    const prompt = await resolveText(o.promptFile, parts);
    if (!prompt.trim()) throw new Error("Prompt is required (pass as argument, --prompt-file <path>, or via stdin)");
    const job = await spawnOrchestrator({ action: "start", jobId: generateJobId(jobsDir, o.name), jobsDir, runtimeDir, cwd, prompt, name: o.name, model: o.model, thinking: parseThinking(o.thinking) });
    out(o.json, job, `${job.id}\n`);
  });

program.command("send").description("Resume a settled job with a new prompt")
  .option("--model <pattern>", "Model override").option("--thinking <level>", "Thinking level")
  .option("--prompt-file <path>", "Read prompt from file").option("--json", "Output JSON", false).argument("<job_id>").argument("[prompt...]")
  .action(async (jobId: string, parts: string[], o: { model?: string; thinking?: string; promptFile?: string; json: boolean }) => {
    const prev = await requireJob(jobId);
    if (!isJobSettled(prev.state)) throw new Error(`Job ${jobId} is currently ${prev.state}; use "pi-ctl steer ${jobId}" or "pi-ctl follow-up ${jobId}" instead`);
    if (!fs.existsSync(prev.cwd) || !fs.statSync(prev.cwd).isDirectory()) throw new Error(`Job working directory no longer exists: ${prev.cwd}`);
    const prompt = await resolveText(o.promptFile, parts);
    if (!prompt.trim()) throw new Error("Prompt is required (pass as argument, --prompt-file <path>, or via stdin)");
    const job = await spawnOrchestrator({ action: "send", jobId, jobsDir, runtimeDir, cwd: prev.cwd, prompt, model: o.model, thinking: parseThinking(o.thinking), prevJob: prev });
    out(o.json, job, `${job.id}\n`);
  });

program.command("status").description("Inspect job status").option("--json", "Output JSON", false).argument("<job_id>")
  .action(async (jobId: string, o: { json: boolean }) => { const j = await requireJob(jobId); out(o.json, j, formatStatus(j)); });

program.command("list").description("List all jobs").option("--json", "Output JSON", false)
  .action(async (o: { json: boolean }) => { const jobs = await reconcileAllJobs(jobsDir, runtimeDir); out(o.json, jobs, formatTable(jobs)); });

program.command("wait").description("Wait for a job to settle")
  .option("--timeout <seconds>", "Maximum seconds to wait").option("--json", "Output JSON", false).argument("<job_id>")
  .action(async (jobId: string, o: { timeout?: string; json: boolean }) => {
    const sec = o.timeout !== undefined ? Number(o.timeout) : undefined;
    if (sec !== undefined && (!Number.isFinite(sec) || sec <= 0)) throw new Error(`--timeout must be a positive number of seconds (got "${o.timeout}")`);
    let job = await requireJob(jobId);
    if (!isJobSettled(job.state)) {
      const res = await sendSocketCmd(getJobSocketPath(runtimeDir, jobId), { cmd: "wait" }, sec !== undefined ? Math.round(sec * 1000) : undefined);
      if (res.kind === "timedOut") {
        if (o.json) out(true, { timedOut: true, jobId, timeoutSeconds: sec }, "");
        else process.stderr.write(`Timed out waiting for job ${jobId} after ${sec}s (job is still running)\n`);
        process.exitCode = EXIT_CODES.TIMEOUT;
        return;
      }
      job = res.kind === "ok" && res.data.ok && res.data.job ? (res.data.job as JobRecord) : await requireJob(jobId);
    }
    out(o.json, job, formatWait(job));
    process.exitCode = exitCodeFor(job.state);
  });

for (const cmd of ["steer", "follow-up"] as const) {
  program.command(cmd).description(cmd === "steer" ? "Steer an active job" : "Queue a follow-up on an active job")
    .option("--prompt-file <path>", "Read message from file").option("--json", "Output JSON", false).argument("<job_id>").argument("[text...]")
    .action(async (jobId: string, parts: string[], o: { promptFile?: string; json: boolean }) => {
      const message = await resolveText(o.promptFile, parts);
      if (!message.trim()) throw new Error(`${cmd === "steer" ? "Steer" : "Follow-up"} message is required`);
      const payload = await sendActiveCmd(jobId, cmd, message);
      out(o.json, payload, `[${payload.job.id}] ${cmd} ${payload.disposition} (state=${payload.job.state})\n`);
    });
}

program.command("abort").description("Abort an active job").option("--json", "Output JSON", false).argument("<job_id>")
  .action(async (jobId: string, o: { json: boolean }) => {
    const { job } = await sendActiveCmd(jobId, "abort");
    out(o.json, job, `[${job.id}] aborted (state=${job.state})\n`);
  });

program.command("logs").description("Read job progress or raw event logs")
  .option("--tail <N>", "Show last N lines").option("--raw", "Show raw JSONL events", false).argument("<job_id>")
  .action((jobId: string, o: { tail?: string; raw: boolean }) => {
    assertValidJobId(jobId);
    if (o.tail !== undefined && !/^\d+$/.test(o.tail.trim())) throw new Error(`--tail must be a non-negative integer (got "${o.tail}")`);
    const content = readJobLogs(jobsDir, jobId, { raw: o.raw, tail: o.tail !== undefined ? Number(o.tail.trim()) : undefined });
    if (content === null) throw new Error(`Job not found: ${jobId}`);
    if (content) process.stdout.write(content);
  });

program.parseAsync(process.argv).catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = EXIT_CODES.ERROR;
});

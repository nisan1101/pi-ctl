import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { findPackageJSON } from "node:module";
import { execFileSync } from "node:child_process";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type JobState = "starting" | "running" | "idle" | "failed" | "aborted" | "interrupted";
export const EXIT_CODES = { OK: 0, ERROR: 1, ABORTED: 2, TIMEOUT: 124 } as const;
export const BLOCKING_UI_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);
const SETTLED: ReadonlySet<JobState> = new Set(["idle", "failed", "aborted", "interrupted"]);
const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
let atomicSeq = 0;

export interface JobStats {
  userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
}

export interface JobRecord {
  id: string; name: string | null; state: JobState; cwd: string; sessionFile: string;
  model: string | null; requestedModel: string | null; thinking: ThinkingLevel | null;
  workerPid: number | null; runnerPid: number | null;
  createdAt: string; updatedAt: string; startedAt: string | null; settledAt: string | null;
  lastActivityAt: string; lastActivity: string | null; lastAssistantText: string | null;
  error: string | null; stats: JobStats | null; runCount: number;
}

export interface OrchestratorInit {
  action: "start" | "send"; jobId: string; jobsDir: string; runtimeDir: string;
  cwd: string; prompt: string; name?: string; model?: string; thinking?: ThinkingLevel;
  prevJob?: JobRecord;
}

export const isThinkingLevel = (v: string): v is ThinkingLevel => (THINKING_LEVELS as readonly string[]).includes(v);
export const isJobSettled = (s: JobState): boolean => SETTLED.has(s);
export const notRunningMessage = (jobId: string, cmd: string, state?: JobState): string =>
  `Job ${jobId} is not running${state ? ` (state: ${state})` : ""}. ${cmd === "abort" ? "Nothing to abort." : `Use 'pi-ctl send ${jobId} "<text>"' to start a new turn.`}`;

export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as { code?: string }).code === "EPERM"; }
}

export function validateEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of ["PI_CTL_DIR", "PI_CTL_RUNTIME_DIR", "PI_CTL_PI_CLI", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]) {
    const value = env[key];
    if (value === undefined) continue;
    if (!value.trim() || value.includes("\0")) throw new Error(`${key} must be a non-empty filesystem path; unset it to use the default`);
    if (key.startsWith("XDG_") && !path.isAbsolute(value)) throw new Error(`${key} must be an absolute path; unset it to use the default`);
  }
  resolveEventLogCap(env);
}

export function resolveEventLogCap(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.PI_CTL_MAX_EVENT_LOG_BYTES;
  if (value === undefined) return 10 * 1024 * 1024;
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value))) {
    throw new Error("PI_CTL_MAX_EVENT_LOG_BYTES must be a non-negative integer byte count (0 means unlimited); unset it for 10485760");
  }
  return Number(value);
}

export const resolveJobsDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.resolve(env.PI_CTL_DIR?.trim() || (env.XDG_CACHE_HOME?.trim() && path.join(env.XDG_CACHE_HOME.trim(), "pi-ctl")) || path.join(os.homedir(), ".cache", "pi-ctl"));

export const resolveRuntimeDir = (env: NodeJS.ProcessEnv = process.env, jobsDir = resolveJobsDir(env)): string =>
  path.join(path.resolve(env.PI_CTL_RUNTIME_DIR?.trim() || env.XDG_RUNTIME_DIR?.trim() || os.tmpdir()), `pi-ctl-${crypto.createHash("sha256").update(path.resolve(jobsDir)).digest("hex").slice(0, 8)}`);

export function resolvePiCliPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_CTL_PI_CLI?.trim()) return path.resolve(env.PI_CTL_PI_CLI.trim());
  try {
    const bin = fs.realpathSync(execFileSync("/bin/sh", ["-c", "command -v pi"], { env, encoding: "utf8" }).trim());
    const pkg = "@earendil-works/pi-coding-agent";
    const manifest = findPackageJSON(pkg, bin);
    if (!manifest) throw new Error(`No ${pkg} installation at ${bin}`);
    const root = path.dirname(manifest);
    const { exports, bin: bins } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    // npm links to the CLI; pnpm places a shell launcher beside the package.
    if (bin !== path.resolve(root, bins.pi) && bin !== path.resolve(root, "../../.bin/pi")) {
      throw new Error(`Unrecognized launcher ${bin}`);
    }
    const entry = exports?.["./rpc-entry"]?.import;
    if (!entry || !fs.statSync(path.resolve(root, entry)).isFile()) throw new Error(`Missing RPC entry at ${root}`);
    return path.resolve(root, entry);
  } catch (error) {
    throw new Error(`Missing or incompatible host Pi on PATH; install Pi or set PI_CTL_PI_CLI to its RPC entry (${String(error)})`);
  }
}

export function assertValidJobId(jobId: string): void {
  if (!JOB_ID_RE.test(jobId) || jobId.includes("..")) throw new Error(`Invalid job ID: ${JSON.stringify(jobId)}`);
}

export function getJobPaths(jobsDir: string, jobId: string) {
  assertValidJobId(jobId);
  const dir = path.join(jobsDir, jobId);
  return { dir, stateFile: path.join(dir, "state.json"), sessionFile: path.join(dir, "session.jsonl"), progressLog: path.join(dir, "progress.log"), eventsLog: path.join(dir, "events.jsonl") };
}

export function getJobSocketPath(runtimeDir: string, jobId: string): string {
  assertValidJobId(jobId);
  const socketPath = path.join(runtimeDir, `${jobId}.sock`);
  if (Buffer.byteLength(socketPath) > 107) throw new Error(`Unix socket path is too long (${Buffer.byteLength(socketPath)} bytes): ${socketPath}; set PI_CTL_RUNTIME_DIR to a shorter path`);
  return socketPath;
}

export function generateJobId(jobsDir: string, name?: string): string {
  const slug = name ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) : "";
  for (let i = 0; i < 16; i++) {
    const id = slug ? `${slug}-${crypto.randomBytes(3).toString("hex")}` : `pi-${crypto.randomBytes(4).toString("hex")}`;
    if (!fs.existsSync(path.join(jobsDir, id))) return id;
  }
  return `pi-${crypto.randomBytes(8).toString("hex")}`;
}

export function writeJobStateAtomic(jobsDir: string, job: JobRecord): void {
  const { dir, stateFile } = getJobPaths(jobsDir, job.id);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}.${++atomicSeq}`;
  fs.writeFileSync(tmp, `${JSON.stringify(job, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, stateFile);
}

function readJobState(jobsDir: string, jobId: string): JobRecord | null {
  try {
    const p = JSON.parse(fs.readFileSync(getJobPaths(jobsDir, jobId).stateFile, "utf8")) as JobRecord;
    return p && typeof p.id === "string" ? p : null;
  } catch { return null; }
}

export type SocketProbe = "alive" | "dead" | "timeout";

export function probeSocket(sockPath: string, timeoutMs = 500): Promise<SocketProbe> {
  if (!fs.existsSync(sockPath)) return Promise.resolve("dead");
  return new Promise((resolve) => {
    const s = net.createConnection(sockPath);
    let settled = false;
    const done = (r: SocketProbe) => {
      if (settled) return;
      settled = true; s.removeAllListeners(); s.on("error", () => {}); s.destroy(); resolve(r);
    };
    s.setTimeout(timeoutMs, () => done("timeout"));
    s.once("connect", () => done("alive"));
    s.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? "dead" : "timeout"));
  });
}

async function reconcileJob(jobsDir: string, runtimeDir: string, job: JobRecord): Promise<JobRecord> {
  if (isJobSettled(job.state)) {
    if (job.workerPid === null && job.runnerPid === null) return job;
    const updated: JobRecord = { ...job, workerPid: null, runnerPid: null, updatedAt: new Date().toISOString() };
    writeJobStateAtomic(jobsDir, updated);
    return updated;
  }
  const sockPath = getJobSocketPath(runtimeDir, job.id);
  const probe = await probeSocket(sockPath);
  if (probe === "alive") return job;
  if (probe === "timeout" && isPidAlive(job.runnerPid)) return job;
  const fresh = readJobState(jobsDir, job.id);
  if (!fresh) return job;
  if (isJobSettled(fresh.state) || fresh.runCount !== job.runCount || fresh.runnerPid !== job.runnerPid) return fresh;
  try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
  const now = new Date().toISOString(), reason = "Orchestrator process is no longer alive; marked interrupted on recovery";
  const updated: JobRecord = { ...fresh, state: "interrupted", workerPid: null, runnerPid: null, settledAt: fresh.settledAt ?? now, updatedAt: now, lastActivityAt: now, lastActivity: "[reconcile] interrupted", error: fresh.error ?? reason };
  writeJobStateAtomic(jobsDir, updated);
  appendProgressLog(jobsDir, fresh.id, `[reconcile] marked interrupted: ${reason}`, now);
  return updated;
}

export async function reconcileJobById(jobsDir: string, runtimeDir: string, jobId: string): Promise<JobRecord | null> {
  const job = readJobState(jobsDir, jobId);
  return job ? reconcileJob(jobsDir, runtimeDir, job) : null;
}

export async function reconcileAllJobs(jobsDir: string, runtimeDir: string): Promise<JobRecord[]> {
  if (!fs.existsSync(jobsDir)) return [];
  const jobs = fs.readdirSync(jobsDir, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => { try { return readJobState(jobsDir, e.name); } catch { return null; } })
    .filter((j): j is JobRecord => j !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return Promise.all(jobs.map((j) => reconcileJob(jobsDir, runtimeDir, j)));
}

export function appendProgressLog(jobsDir: string, jobId: string, line: string, ts = new Date().toISOString()): void {
  const { dir, progressLog } = getJobPaths(jobsDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(progressLog, `${ts} ${line}\n`, "utf8");
}

function readLastLinesChunked(filePath: string, n: number): string {
  if (n <= 0) return "";
  const fd = fs.openSync(filePath, "r");
  try {
    let pos = fs.fstatSync(fd).size, newlines = 0, skipEnd = true;
    const chunks: Buffer[] = [];
    while (pos > 0 && newlines < n) {
      const len = Math.min(65536, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      const slice = buf.subarray(0, fs.readSync(fd, buf, 0, len, pos));
      chunks.push(slice);
      for (let i = slice.length - 1; i >= 0 && newlines < n; i--) {
        if (skipEnd) { skipEnd = false; if (slice[i] === 0x0a) continue; }
        if (slice[i] === 0x0a) newlines++;
      }
    }
    const text = Buffer.concat(chunks.reverse()).toString("utf8").replace(/\n$/, "");
    return text ? `${text.split("\n").slice(-n).join("\n")}\n` : "";
  } finally { fs.closeSync(fd); }
}

export function appendEventLog(jobsDir: string, jobId: string, event: unknown): void {
  const { dir, eventsLog } = getJobPaths(jobsDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
  const maxBytes = resolveEventLogCap();
  const lineBuf = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
  const curSize = fs.existsSync(eventsLog) ? fs.statSync(eventsLog).size : 0;
  if (maxBytes <= 0 || curSize + lineBuf.length <= maxBytes) return fs.appendFileSync(eventsLog, lineBuf);

  const marker = Buffer.from(`${JSON.stringify({ type: "pi_ctl_event_log_truncated", timestamp: new Date().toISOString(), maxBytes })}\n`);
  // A valid JSONL marker cannot fit in arbitrarily small caps; retain no raw
  // records in that case rather than exceed the caller's explicit byte budget.
  if (marker.length > maxBytes) { fs.writeFileSync(eventsLog, ""); return; }
  const summary = Buffer.from(`${JSON.stringify({ type: "pi_ctl_event_truncated", originalType: String((event as { type?: unknown })?.type ?? "unknown"), byteLength: lineBuf.length })}\n`);
  const entry = marker.length + lineBuf.length <= maxBytes ? lineBuf : marker.length + summary.length <= maxBytes ? summary : Buffer.alloc(0);
  const budget = Math.max(0, Math.min(Math.max(marker.length + entry.length, Math.floor(maxBytes / 2)), maxBytes) - marker.length - entry.length);
  let kept: Buffer = Buffer.alloc(0);
  if (budget > 0 && curSize > 0) {
    const existing = fs.readFileSync(eventsLog);
    const tail = existing.subarray(Math.max(0, existing.length - budget));
    if (tail.length === existing.length) kept = tail;
    else { const nl = tail.indexOf(0x0a); kept = nl !== -1 && nl + 1 < tail.length ? tail.subarray(nl + 1) : Buffer.alloc(0); }
  }
  const tmp = `${eventsLog}.tmp.${process.pid}.${++atomicSeq}`;
  fs.writeFileSync(tmp, Buffer.concat([marker, kept, entry]));
  fs.renameSync(tmp, eventsLog);
}

export function readJobLogs(jobsDir: string, jobId: string, opts: { raw?: boolean; tail?: number } = {}): string | null {
  const { stateFile, progressLog, eventsLog } = getJobPaths(jobsDir, jobId);
  const file = opts.raw ? eventsLog : progressLog;
  if (!fs.existsSync(stateFile) && !fs.existsSync(file)) return null;
  if (!fs.existsSync(file)) return "";
  return opts.tail !== undefined ? readLastLinesChunked(file, opts.tail) : fs.readFileSync(file, "utf8");
}

export const compactText = (t: string, max = 120): string => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
};

export function extractAssistantText(message: unknown): string | null {
  const m = message as { role?: unknown; content?: unknown } | null;
  if (!m || m.role !== "assistant" || !Array.isArray(m.content)) return null;
  return m.content.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b?.text === "string").map((b) => b.text).join("\n").trim() || null;
}

export function formatProgressEvent(ev: Record<string, unknown>): string | null {
  switch (String(ev.type ?? "")) {
    case "agent_start": return "[agent] started";
    case "tool_execution_start": {
      const a = ev.args && typeof ev.args === "object" ? (ev.args as Record<string, unknown>) : null;
      const hint = a ? ["command", "path", "file", "pattern", "query"].map((k) => a[k]).find((v): v is string => typeof v === "string" && v.trim().length > 0) : "";
      return `[tool:start] ${ev.toolName ?? "unknown"}${hint ? ` ${compactText(hint, 80)}` : ""}`;
    }
    case "tool_execution_end":
      return `[tool:end] ${ev.toolName ?? "unknown"} ${ev.isError ? "ERROR" : "ok"}${typeof ev.durationMs === "number" ? ` (${Math.round(ev.durationMs)}ms)` : ""}`;
    case "message_end": {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== "assistant") return null;
      const stop = String(msg.stopReason ?? "unknown"), u = msg.usage as Record<string, unknown> | undefined;
      const tok = typeof u?.totalTokens === "number" ? u.totalTokens : Number(u?.input ?? 0) + Number(u?.output ?? 0);
      const text = extractAssistantText(msg);
      const err = stop === "error" && typeof msg.errorMessage === "string" ? ` error=${compactText(msg.errorMessage, 100)}` : "";
      return `[assistant] stop=${stop}${tok > 0 ? ` tokens=${tok}` : ""}${err}${text ? ` ${compactText(text, 100)}` : ""}`;
    }
    case "auto_retry_start": return `[retry] attempt ${ev.attempt ?? "?"}/${ev.maxAttempts ?? "?"}: ${compactText(String(ev.errorMessage ?? ""), 100)}`;
    case "auto_retry_end": return `[retry] ${ev.success ? "succeeded" : "failed"} (attempt ${ev.attempt ?? "?"})`;
    case "compaction_start": return `[compaction] started (${ev.reason ?? "auto"})`;
    case "compaction_end": return `[compaction] ended (aborted=${Boolean(ev.aborted)})`;
    case "extension_ui_request": {
      const m = String(ev.method ?? "");
      return m === "notify" ? `[ui:notify] ${compactText(String(ev.message ?? ""), 120)}` : BLOCKING_UI_METHODS.has(m) ? `[ui:auto-cancel] method=${m} id=${ev.id ?? ""}` : null;
    }
    case "extension_error": return `[extension:error] ${ev.extensionPath ?? "unknown"}: ${compactText(String(ev.error ?? ""), 120)}`;
    case "agent_settled": return `[settled] aborted=${Boolean(ev.aborted)}`;
    default: return null;
  }
}

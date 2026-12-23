import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { RpcClient, type RpcCommand, type RpcResponse } from "@earendil-works/pi-coding-agent";
import {
  BLOCKING_UI_METHODS, appendEventLog, appendProgressLog, compactText, extractAssistantText,
  formatProgressEvent, getJobPaths, getJobSocketPath, isPidAlive, isThinkingLevel,
  notRunningMessage, probeSocket, resolvePiCliPath, writeJobStateAtomic,
  type JobRecord, type JobState, type JobStats, type OrchestratorInit,
} from "./store.js";

function extensionArgs(value = process.env.PI_CTL_EXTENSIONS): string[] {
  if (value === undefined) return [];
  let sources: unknown;
  try { sources = JSON.parse(value); } catch { /* Report the setting name below. */ }
  if (!Array.isArray(sources) || !sources.every(s => typeof s === "string" && s.trim() && !s.startsWith("-") && !s.includes("\0"))) {
    throw new Error("PI_CTL_EXTENSIONS must be a JSON array of Pi extension sources");
  }
  return ["--no-extensions", ...sources.flatMap(s => ["--extension", s])];
}

let readySent = false;
function sendReady(payload: Record<string, unknown>): void {
  if (readySent) return;
  readySent = true;
  try { fs.writeSync(3, `${JSON.stringify(payload)}\n`, null, "utf8"); fs.closeSync(3); } catch { /* ignore */ }
}

function endJson(sock: net.Socket, payload: unknown): Promise<void> {
  return new Promise((resolve) => {
    if (sock.destroyed || !sock.writable) return resolve();
    const t = setTimeout(() => { sock.destroy(); resolve(); }, 500), done = () => { clearTimeout(t); resolve(); };
    sock.once("finish", done); sock.once("close", done); sock.once("error", done);
    sock.end(`${JSON.stringify(payload)}\n`);
  });
}

const emptyStats = (): JobStats => ({
  userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0,
});

const fmtModel = (m: { provider?: unknown; id?: unknown } | undefined): string | null =>
  m && typeof m.id === "string" && m.id ? (typeof m.provider === "string" && m.provider ? `${m.provider}/${m.id}` : m.id) : null;

function applyMessageStats(job: JobRecord, msg: Record<string, unknown>): void {
  const st = (job.stats ??= emptyStats());
  if (msg.role === "user") { st.userMessages++; st.totalMessages++; return; }
  if (msg.role !== "assistant") return;
  st.assistantMessages++; st.totalMessages++;
  const u = msg.usage as Record<string, unknown> | undefined;
  if (!u) return;
  const inp = Number(u.input ?? 0) || 0, out = Number(u.output ?? 0) || 0, cr = Number(u.cacheRead ?? 0) || 0, cw = Number(u.cacheWrite ?? 0) || 0;
  st.tokens.input += inp; st.tokens.output += out; st.tokens.cacheRead += cr; st.tokens.cacheWrite += cw;
  st.tokens.total += Number(u.totalTokens) || inp + out + cr + cw;
  const dc = typeof u.cost === "number" ? u.cost : Number((u.cost as Record<string, unknown> | undefined)?.total ?? 0);
  if (Number.isFinite(dc) && dc > 0) st.cost = Number((st.cost + dc).toFixed(6));
}

const busyMsg = (id: string) => `Job ${id} is already running; use "pi-ctl steer ${id}" or "pi-ctl follow-up ${id}" instead`;

function acquireBindLock(lockPath: string, jobId: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try { fs.writeSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      return () => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        const raw = fs.readFileSync(lockPath, "utf8").trim(), pid = Number(raw);
        stale = raw ? (!Number.isInteger(pid) || !isPidAlive(pid)) : (Date.now() - fs.statSync(lockPath).mtimeMs > 1000);
      } catch (e) { stale = (e as NodeJS.ErrnoException).code === "ENOENT"; }
      if (attempt === 0 && stale) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } continue; }
      throw new Error(busyMsg(jobId));
    }
  }
  throw new Error(busyMsg(jobId));
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  const init = JSON.parse(Buffer.concat(chunks).toString("utf8")) as OrchestratorInit;

  fs.mkdirSync(init.runtimeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(init.runtimeDir, 0o700);
  const sockPath = getJobSocketPath(init.runtimeDir, init.jobId);

  const { sessionFile } = getJobPaths(init.jobsDir, init.jobId);
  const now = new Date().toISOString();
  const prev = init.action === "send" && init.prevJob ? structuredClone(init.prevJob) : null;
  const colonIdx = init.model ? init.model.lastIndexOf(":") : -1;
  const thinkingArg = init.thinking ?? (colonIdx > 0 && isThinkingLevel(init.model!.slice(colonIdx + 1)) ? undefined : prev?.thinking ?? undefined);

  let job: JobRecord = prev
    ? { ...prev, state: "starting", error: null, settledAt: null, workerPid: null, runnerPid: process.pid, updatedAt: now, runCount: (prev.runCount ?? 1) + 1, requestedModel: init.model ?? prev.requestedModel, thinking: init.thinking ?? prev.thinking }
    : { id: init.jobId, name: init.name ?? null, state: "starting", cwd: init.cwd, sessionFile, model: null, requestedModel: init.model ?? null, thinking: init.thinking ?? null, workerPid: null, runnerPid: process.pid, createdAt: now, updatedAt: now, startedAt: null, settledAt: null, lastActivityAt: now, lastActivity: "[job] starting", lastAssistantText: null, error: null, stats: null, runCount: 1 };

  let client: RpcClient | null = null, proc: ChildProcess | null = null;
  let lastStop: string | null = null, lastErr: string | null = null;
  let submissionState: "unsubmitted" | "pending" | "rejected" | "accepted" = "unsubmitted";
  let abortRequested = false, finishing = false, socketOwned = false;
  let flushPayload: Record<string, unknown> | null = null;
  const activeSockets = new Set<net.Socket>(), waiters = new Set<net.Socket>(), abortReplies = new Set<net.Socket>();

  const persist = () => { job.updatedAt = new Date().toISOString(); writeJobStateAtomic(init.jobsDir, job); };
  const isAlive = () => Boolean(proc && proc.exitCode === null && proc.signalCode === null);


  const refreshMeta = async (withLastText: boolean) => {
    if (!client || !isAlive()) return;
    try {
      const st = await client.getState();
      const label = fmtModel(st.model as { provider?: unknown; id?: unknown } | undefined);
      if (label) job.model = label;
      if (typeof st.thinkingLevel === "string" && isThinkingLevel(st.thinkingLevel)) job.thinking = st.thinkingLevel;
    } catch { /* best effort */ }
    try {
      const s = (await client.getSessionStats()) as unknown as Record<string, unknown>, t = (s?.tokens ?? {}) as Record<string, unknown>;
      if (s) job.stats = { userMessages: Number(s.userMessages ?? 0), assistantMessages: Number(s.assistantMessages ?? 0), toolCalls: Number(s.toolCalls ?? 0), toolResults: Number(s.toolResults ?? 0), totalMessages: Number(s.totalMessages ?? 0), tokens: { input: Number(t.input ?? 0), output: Number(t.output ?? 0), cacheRead: Number(t.cacheRead ?? 0), cacheWrite: Number(t.cacheWrite ?? 0), total: Number(t.total ?? 0) }, cost: Number(s.cost ?? 0) };
    } catch { /* best effort */ }
    if (withLastText && !job.lastAssistantText) {
      try { const txt = await client.getLastAssistantText(); if (typeof txt === "string" && txt.trim()) job.lastAssistantText = txt.trim(); } catch { /* best effort */ }
    }
  };

  const server = net.createServer((sock) => {
    activeSockets.add(sock); sock.once("close", () => activeSockets.delete(sock)); sock.on("error", () => {});
    let buf = ""; sock.setEncoding("utf8");
    sock.on("data", (c: string) => { buf += c; const nl = buf.indexOf("\n"); if (nl !== -1) { const l = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (l) void handleCmd(sock, l).catch(failRun); } });
  });

  const flushReplies = (payload: Record<string, unknown>) => {
    flushPayload = payload;
    const socks = [...waiters, ...abortReplies]; waiters.clear(); abortReplies.clear();
    return Promise.all(socks.map((s) => endJson(s, payload)));
  };

  const cleanupSocket = async () => {
    try { if (socketOwned) fs.unlinkSync(sockPath); } catch { /* ignore */ }
    const closed = server.listening ? new Promise<void>((r) => server.close(() => r())) : null;
    for (const s of activeSockets) s.destroy();
    await closed;
  };

  type Settlement = { state: JobState; error?: string; refresh?: boolean };
  type Outcome = Settlement | { startup: string } | { failure: unknown };
  let earlySettlement: Settlement | undefined;
  const failRun = (failure: unknown) => finish({ failure });

  async function finish(outcome: Outcome): Promise<void> {
    if (finishing) return;
    finishing = true; // Claim completion before stopping Pi can trigger another exit event.
    if ("state" in outcome && outcome.refresh) await refreshMeta(outcome.state === "idle");
    if (isAlive()) await client?.stop().catch(() => {});

    const ts = new Date().toISOString();
    const settle = (state: JobState, error: string | null) => {
      Object.assign(job, { state, error, workerPid: null, runnerPid: null, settledAt: ts, lastActivityAt: ts });
    };
    let problem = "startup" in outcome ? outcome.startup : null;
    try {
      if ("failure" in outcome) throw outcome.failure;
      if ("state" in outcome) settle(outcome.state, outcome.error ?? null);
      else if (prev && submissionState !== "pending") job = { ...prev, workerPid: null, runnerPid: null };
      else {
        settle(submissionState === "pending" ? "interrupted" : "failed", outcome.startup);
        job.lastActivity = `[error] ${outcome.startup}`;
        appendProgressLog(init.jobsDir, job.id, job.lastActivity, ts);
      }
      persist();
    } catch (err) {
      // Even with a broken job store, attached clients can receive the failure.
      const reason = err instanceof Error ? err.message : String(err);
      problem = problem === null ? reason : `${problem}; failure reporting also failed: ${reason}`;
      settle("failed", problem);
      job.lastActivity = `[error] ${problem}`;
      const diagnostic = (text: string) => { try { fs.writeSync(2, `${ts} Job ${job.id}: ${text}\n`); } catch { /* no diagnostic channel */ } };
      diagnostic(problem);
      try { persist(); } catch (e) { diagnostic(`Cannot persist failure: ${String(e)}`); }
      try { appendProgressLog(init.jobsDir, job.id, job.lastActivity, ts); } catch (e) { diagnostic(`Cannot log failure: ${String(e)}`); }
    }

    const result = { ok: true, job };
    const ready = problem === null ? result : { ok: false, error: problem };
    sendReady(ready);
    await flushReplies("startup" in outcome ? ready : result);
    await cleanupSocket();
    process.exit(ready.ok ? 0 : 1);
  }

  async function handleCmd(sock: net.Socket, line: string): Promise<void> {
    let req: { cmd?: string; message?: string };
    try { req = JSON.parse(line) as { cmd?: string; message?: string }; } catch { return void (await endJson(sock, { ok: false, error: "Invalid JSON" })); }
    if (req.cmd === "wait") {
      if (flushPayload) return void (await endJson(sock, flushPayload));
      waiters.add(sock); sock.once("close", () => waiters.delete(sock)); return;
    }
    if (finishing || submissionState !== "accepted" || !client || !isAlive()) {
      return void (await endJson(sock, { ok: false, error: notRunningMessage(job.id, String(req.cmd ?? ""), job.state) }));
    }
    if (req.cmd === "steer" || req.cmd === "follow-up") {
      const msg = String(req.message ?? "");
      if (!msg.trim()) return void (await endJson(sock, { ok: false, error: `${req.cmd} message must be non-empty` }));
      let disposition: string;
      try { disposition = req.cmd === "steer" ? await client.steer(msg) : await client.followUp(msg); }
      catch (err) { await endJson(sock, { ok: false, error: err instanceof Error ? err.message : String(err) }); return; }
      try {
        if (finishing) return void (await endJson(sock, { ok: true, disposition, job }));
        const ts = new Date().toISOString(), act = `[${req.cmd}] ${compactText(msg, 120)}`;
        appendProgressLog(init.jobsDir, job.id, act, ts);
        Object.assign(job, { lastActivityAt: ts, lastActivity: act }); persist();
        await endJson(sock, { ok: true, disposition, job });
      } catch (err) {
        await endJson(sock, { ok: false, error: err instanceof Error ? err.message : String(err) });
        await failRun(err);
      }
      return;
    }
    if (req.cmd === "abort") {
      abortRequested = true; abortReplies.add(sock); sock.once("close", () => abortReplies.delete(sock));
      const ts = new Date().toISOString();
      appendProgressLog(init.jobsDir, job.id, "[abort] requested", ts);
      Object.assign(job, { lastActivityAt: ts, lastActivity: "[abort] requested" }); persist();
      try {
        await client.clearQueue().catch(() => {});
        const rawSend = (client as unknown as { send?: (c: { type: "abort" }) => Promise<{ success: boolean; error?: string }> }).send;
        if (typeof rawSend === "function") {
          const res = await rawSend.call(client, { type: "abort" });
          if (!res.success) throw new Error(res.error ?? "Pi rejected abort");
        } else await client.abort();
      } catch (err) {
        if (!finishing) abortRequested = false;
        abortReplies.delete(sock);
        return void (await endJson(sock, { ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      setTimeout(() => void finish({ state: "aborted" }), 1500).unref();
      return;
    }
    await endJson(sock, { ok: false, error: `Unknown command: ${String(req.cmd)}` });
  }

  const releaseBindLock = acquireBindLock(`${sockPath}.lock`, init.jobId);
  try {
    if ((await probeSocket(sockPath)) === "alive") throw new Error(busyMsg(init.jobId));
    try { fs.unlinkSync(sockPath); } catch { /* ignore */ }
    await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(sockPath, () => { socketOwned = true; fs.chmodSync(sockPath, 0o600); res(); }); });
  } finally { releaseBindLock(); }

  let rejectStartup: ((err: Error) => void) | null = null;
  const startupAbort = new Promise<never>((_, rej) => { rejectStartup = rej; });
  startupAbort.catch(() => {});
  const raceStartup = <T>(p: Promise<T>): Promise<T> => Promise.race([p, startupAbort]);
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      const errMsg = `Orchestrator terminated by ${sig}`;
      if (submissionState !== "accepted") rejectStartup?.(new Error(errMsg));
      else void finish({ state: "interrupted", error: errMsg });
    });
  }

  try {
    persist();
    const args = ["--session", sessionFile, ...(thinkingArg ? ["--thinking", thinkingArg] : []), ...extensionArgs()];
    client = new RpcClient({ cliPath: resolvePiCliPath(process.env), cwd: job.cwd, model: job.requestedModel ?? undefined, args });
    await raceStartup(client.start());
    proc = (client as unknown as { process: ChildProcess | null }).process ?? null;
    if (!proc) throw new Error("RpcClient did not expose child process handle");
    job.workerPid = proc.pid ?? null;

    proc.once("exit", (code, signal) => {
      if (finishing) return;
      const tail = client?.getStderr().trim().slice(-400), bySignal = code === null && signal !== null;
      const errMsg = `${bySignal ? `Pi worker terminated by signal ${signal}` : `Pi worker exited unexpectedly (code=${code}, signal=${signal})`}${tail ? ` (${tail})` : ""}`;
      if (submissionState !== "accepted") { rejectStartup?.(new Error(errMsg)); return; }
      try { appendProgressLog(init.jobsDir, job.id, `[worker:exit] ${errMsg}`); }
      catch (err) { void failRun(err); return; }
      void finish({ state: bySignal ? "interrupted" : "failed", error: errMsg });
    });

    client.onEvent((raw) => {
      if (finishing) return;
      try {
      const ev = raw as unknown as Record<string, unknown>, ts = new Date().toISOString();
      appendEventLog(init.jobsDir, job.id, ev);
      const line = formatProgressEvent(ev);
      if (line) { appendProgressLog(init.jobsDir, job.id, line, ts); Object.assign(job, { lastActivityAt: ts, lastActivity: line }); }

      const type = String(ev.type ?? "");
      if (type === "extension_ui_request" && BLOCKING_UI_METHODS.has(String(ev.method ?? "")) && typeof ev.id === "string") {
        if (proc?.stdin?.writable && !proc.stdin.destroyed) proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: ev.id, cancelled: true })}\n`);
      } else if (type === "message_end") {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (msg) {
          applyMessageStats(job, msg);
          if (msg.role === "assistant") {
            lastErr = null;
            if (typeof msg.stopReason === "string") lastStop = msg.stopReason;
            if (typeof msg.errorMessage === "string" && msg.errorMessage) lastErr = msg.errorMessage;
            const text = extractAssistantText(msg); if (text) job.lastAssistantText = text;
            const label = fmtModel({ provider: msg.provider, id: msg.model }); if (label) job.model = label;
          }
        }
        persist();
      } else if (type === "tool_execution_start") persist();
      else if (type === "tool_execution_end") { const st = (job.stats ??= emptyStats()); st.toolCalls++; st.toolResults++; persist(); }
      else if (type === "agent_settled") {
        const state: JobState = Boolean(ev.aborted) || abortRequested || lastStop === "aborted" ? "aborted" : lastStop === "error" ? "failed" : "idle";
        const outcome = { state, error: state === "failed" ? (lastErr ?? "Pi run ended with an error") : undefined, refresh: true };
        // JSONL dispatch can outrun the promise continuation for the prompt reply.
        if (submissionState === "pending") earlySettlement ??= outcome;
        else if (submissionState === "accepted") void finish(outcome);
      }
      } catch (err) { void failRun(err); }
    });

    await raceStartup(refreshMeta(false));
    if (finishing) return;
    const ts = new Date().toISOString();
    Object.assign(job, { state: "running", startedAt: job.startedAt ?? ts, lastAssistantText: null, lastActivityAt: ts });
    persist();

    // RpcClient.prompt throws for both explicit rejection and transport loss.
    // Keep the response envelope: only a negative reply is safe to roll back.
    const rpc = client as unknown as { send(cmd: RpcCommand): Promise<RpcResponse> };
    submissionState = "pending";
    const reply = await raceStartup(rpc.send({ type: "prompt", message: init.prompt }));
    if (reply.command !== "prompt") throw new Error("Unexpected prompt response");
    if (finishing) return;
    submissionState = reply.success ? "accepted" : "rejected";
    if (!reply.success) throw new Error(reply.error || "Pi rejected prompt");
    const acceptedTs = new Date().toISOString();
    Object.assign(job, { lastActivityAt: acceptedTs, lastActivity: "[prompt] submitted" });
    appendProgressLog(init.jobsDir, job.id, `[prompt] submitted (run #${job.runCount})`, acceptedTs);
    persist();
    if (earlySettlement) return finish(earlySettlement);
    if (reply.data?.disposition === "handled") {
      appendProgressLog(init.jobsDir, job.id, "[prompt] handled immediately (no agent turn)");
      job.lastActivity = "[prompt] handled immediately";
      return finish({ state: "idle", refresh: true });
    }
    sendReady({ ok: true, job });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (submissionState === "accepted") return failRun(err);
    const errMsg = submissionState === "pending" ? `Prompt acceptance uncertain; inspect the session before retrying: ${reason}` : reason;
    return finish({ startup: errMsg });
  }
}

main().catch((err) => {
  const error = err instanceof Error ? err.message : String(err);
  try { fs.writeSync(2, `Orchestrator startup failed: ${error}\n`); } catch { /* diagnostic channel unavailable */ }
  sendReady({ ok: false, error });
  process.exit(1);
});

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const KNOWN_PROVIDERS = new Set(["bifrost", "openai", "anthropic"]);

function parseArgs(argv: string[]) {
  let sessionFile: string | null = null, provider = "bifrost", model = "opencode-go/deepseek-v4.1-flash", thinking = "high", explicitThinking = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--session" && v) { sessionFile = v; i++; }
    else if (a === "--thinking" && v) { thinking = v; explicitThinking = true; i++; }
    else if (a === "--model" && v) {
      i++;
      let raw = v;
      const c = raw.lastIndexOf(":");
      if (c > 0 && VALID_THINKING.has(raw.slice(c + 1))) { if (!explicitThinking) thinking = raw.slice(c + 1); raw = raw.slice(0, c); }
      const s = raw.indexOf("/");
      if (s > 0 && KNOWN_PROVIDERS.has(raw.slice(0, s))) { provider = raw.slice(0, s); model = raw.slice(s + 1); }
      else model = raw;
    }
  }
  return { sessionFile, provider, model, thinking };
}

const cfg = parseArgs(process.argv.slice(2));
const sessionId = `fake-session-${process.pid}`;
let isStreaming = false, userMessages = 0, assistantMessages = 0, toolCalls = 0, toolResults = 0, inputTokens = 0, outputTokens = 0, cost = 0;
let lastAssistantText: string | null = null;
const userHistory: string[] = [];
let activeTimer: NodeJS.Timeout | null = null;
let abortActive: (() => void) | null = null;
let pendingSteers: string[] = [];
let pendingFollowUps: string[] = [];
let slowMetaMs = 0, wedgeAbort = false, failAbort = false;
const pendingUi = new Map<string, (resp: Record<string, unknown>) => void>();

if (cfg.sessionFile && fs.existsSync(cfg.sessionFile)) {
  for (const line of fs.readFileSync(cfg.sessionFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e.type === "message" && e.role === "user") { userMessages++; if (typeof e.text === "string") userHistory.push(e.text); }
      else if (e.type === "message" && e.role === "assistant") {
        assistantMessages++; inputTokens += 120; outputTokens += 45; cost = Number((cost + 0.0012).toFixed(6));
        if (typeof e.text === "string" && e.text) lastAssistantText = e.text;
      }
    } catch { /* ignore */ }
  }
}

const emit = (p: unknown) => process.stdout.write(`${JSON.stringify(p)}\n`);

function appendSession(entry: Record<string, unknown>) {
  if (!cfg.sessionFile) return;
  fs.mkdirSync(path.dirname(cfg.sessionFile), { recursive: true });
  if (!fs.existsSync(cfg.sessionFile)) fs.appendFileSync(cfg.sessionFile, `${JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() })}\n`);
  fs.appendFileSync(cfg.sessionFile, `${JSON.stringify(entry)}\n`);
}

function runTurn(message: string, continuation = false) {
  isStreaming = true;
  userMessages++;
  userHistory.push(message);
  appendSession({ type: "message", role: "user", text: message });

  const slow = message.match(/\[slow:(\d+)\]/), twoStep = message.match(/\[two-step:(\d+)\]/);
  const errMatch = message.match(/\[error:([^\]]+)\]/), crash = message.match(/\[crash:(\d+)\]/);
  const slowMeta = message.match(/\[slow-meta:(\d+)\]/);
  if (slowMeta) slowMetaMs = Number(slowMeta[1]);
  wedgeAbort = message.includes("[wedge-abort]");
  failAbort = message.includes("[fail-abort]");
  const delayMs = slow ? Number(slow[1]) : twoStep ? Number(twoStep[1]) : crash ? Number(crash[1]) : 15;

  if (!continuation) emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  const rawBytes = message.match(/\[raw-bytes:(\d+)\]/);
  if (rawBytes) emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x".repeat(Number(rawBytes[1])) } });

  if (twoStep) {
    toolCalls++; toolResults++; assistantMessages++; inputTokens += 80; outputTokens += 20; cost = Number((cost + 0.0007).toFixed(6));
    const stepMsg = { role: "assistant", content: [], provider: cfg.provider, model: cfg.model, usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { total: 0.0007 } }, stopReason: "toolUse", timestamp: Date.now() };
    emit({ type: "message_start", message: stepMsg });
    emit({ type: "message_end", message: stepMsg });
    emit({ type: "tool_execution_start", toolCallId: `tool_${toolCalls}`, toolName: "bash", args: { command: "npm test" } });
    emit({ type: "tool_execution_end", toolCallId: `tool_${toolCalls}`, toolName: "bash", result: {}, isError: false, durationMs: 10 });
  }

  if (crash) {
    activeTimer = setTimeout(() => { process.stderr.write("fake-pi simulated fatal crash\n"); process.exit(1); }, delayMs);
    return;
  }

  const finish = (aborted: boolean) => {
    activeTimer = null; abortActive = null;
    if (message.includes("[stale-err-then-err]")) {
      const m1 = { role: "assistant", content: [], provider: cfg.provider, model: cfg.model, stopReason: "error", errorMessage: "stale transient error", timestamp: Date.now() };
      const m2 = { role: "assistant", content: [], provider: cfg.provider, model: cfg.model, stopReason: "error", timestamp: Date.now() };
      emit({ type: "message_end", message: m1 }); emit({ type: "message_end", message: m2 });
      isStreaming = false; emit({ type: "agent_settled", aborted: false }); return;
    }
    if (!aborted) {
      toolCalls++; toolResults++;
      emit({ type: "tool_execution_start", toolCallId: `tool_${toolCalls}`, toolName: "read", args: { path: path.join(process.cwd(), "README.md") } });
      emit({ type: "tool_execution_end", toolCallId: `tool_${toolCalls}`, toolName: "read", result: {}, isError: false, durationMs: 12 });
    }
    assistantMessages++; inputTokens += 120; outputTokens += 45; cost = Number((cost + 0.0012).toFixed(6));
    const stopReason = aborted || message.includes("[aborted]") || message.includes("[aborted-empty]") ? "aborted" : errMatch ? "error" : "stop";
    const steers = aborted ? [] : pendingSteers.splice(0);
    const base = message.replace(/\[[^\]]+\]\s*/g, "").trim() || "done";
    const steerTag = steers.length ? ` [steered: ${steers.join("; ")}]` : "";
    const recallTag = message.includes("[recall]") ? ` [history(${userHistory.length}): ${userHistory.map((m) => m.replace(/\[[^\]]+\]\s*/g, "").trim()).join(" | ")}]` : "";
    const envMatch = message.match(/\[echo-env:([^\]]+)\]/);
    const envTag = envMatch ? ` [env: ${envMatch[1]!.split(",").map((k) => `${k}=${process.env[k] ?? ""}`).join(" ")}]` : "";
    const replyText = errMatch || message.includes("[aborted-empty]") ? "" : stopReason === "aborted" ? "Run aborted." : `Completed in ${process.cwd()}: ${base}${steerTag}${recallTag}${envTag}`;

    if (replyText) lastAssistantText = replyText;
    const msg: Record<string, unknown> = {
      role: "assistant", content: replyText ? [{ type: "text", text: replyText }] : [],
      provider: cfg.provider, model: cfg.model,
      usage: { input: 120, output: 45, cacheRead: 0, cacheWrite: 0, totalTokens: 165, cost: { total: 0.0012 } },
      stopReason, ...(errMatch ? { errorMessage: errMatch[1] } : {}), timestamp: Date.now(),
    };
    appendSession({ type: "message", role: "assistant", text: replyText, stopReason });
    emit({ type: "message_start", message: msg });
    if (replyText) emit({ type: "message_update", usage: msg.usage, assistantMessageEvent: { type: "text_delta", delta: replyText } });
    emit({ type: "message_end", message: msg });
    emit({ type: "turn_end", message: msg, toolResults: [] });
    emit({ type: "agent_end", messages: [msg], willRetry: false });

    if (stopReason === "stop" && pendingFollowUps.length > 0) {
      const next = pendingFollowUps.shift()!;
      emit({ type: "queue_update", steering: [...pendingSteers], followUp: [...pendingFollowUps] });
      return runTurn(next, true);
    }
    isStreaming = false;
    emit({ type: "agent_settled", aborted: stopReason === "aborted" });
  };

  if (message.includes("[ui-dialog]")) {
    const id = `ui-${Date.now()}`;
    emit({ type: "extension_ui_request", id, method: "confirm", title: "Approve?", message: "Continue?" });
    pendingUi.set(id, (resp) => { pendingUi.delete(id); if (resp.cancelled === true) finish(false); });
    return;
  }

  abortActive = () => { if (activeTimer) clearTimeout(activeTimer); finish(true); };
  activeTimer = setTimeout(() => finish(false), delayMs);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cmd: Record<string, unknown>;
  try { cmd = JSON.parse(line) as Record<string, unknown>; } catch { return; }
  if (cmd.type === "extension_ui_response" && typeof cmd.id === "string") return void pendingUi.get(cmd.id)?.(cmd);

  const id = typeof cmd.id === "string" ? cmd.id : undefined;
  const type = String(cmd.type ?? "");
  const ok = (data?: unknown) => emit({ id, type: "response", command: type, success: true, ...(data !== undefined ? { data } : {}) });
  const fail = (error: string) => emit({ id, type: "response", command: type, success: false, error });

  if (type === "prompt") {
    const msg = String(cmd.message ?? "");
    if (msg.includes("[handled]")) return ok({ disposition: "handled" });
    if (msg.includes("[exit-before-ack]")) process.exit(1);
    if (msg.includes("[reject-prompt]")) return fail("Invalid model or auth rejected prompt");
    if (msg.includes("[instant]")) {
      // Two JSONL records can arrive together before the prompt continuation runs.
      const ack = { id, type: "response", command: type, success: true, data: { disposition: "started" } };
      return process.stdout.write(`${JSON.stringify(ack)}\n{"type":"agent_settled","aborted":false}\n`);
    }
    ok({ disposition: "started" });
    runTurn(msg);
  } else if (type === "get_state") {
    if (cfg.model === "stall-on-get-state") return;
    if (cfg.model === "crash-on-get-state") { process.stderr.write("fake-pi pre-prompt crash\n"); process.exit(1); }
    if (wedgeAbort && isStreaming) return;
    const reply = () => ok({ model: { provider: cfg.provider, id: cfg.model }, thinkingLevel: cfg.thinking, isStreaming, isCompacting: false, sessionFile: cfg.sessionFile ?? undefined, sessionId, messageCount: userMessages + assistantMessages, pendingMessageCount: 0 });
    if (slowMetaMs > 0 && !isStreaming) setTimeout(reply, slowMetaMs); else reply();
  } else if (type === "get_session_stats") {
    if (wedgeAbort && isStreaming) return;
    const reply = () => ok({ sessionFile: cfg.sessionFile ?? undefined, sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages: userMessages + assistantMessages, tokens: { input: inputTokens, output: outputTokens, cacheRead: 0, cacheWrite: 0, total: inputTokens + outputTokens }, cost });
    if (slowMetaMs > 0 && !isStreaming) setTimeout(reply, slowMetaMs); else reply();
  } else if (type === "get_last_assistant_text") {
    ok({ text: lastAssistantText });
  } else if (type === "steer" || type === "follow_up") {
    const msg = String(cmd.message ?? "");
    if (isStreaming && msg) { (type === "steer" ? pendingSteers : pendingFollowUps).push(msg); emit({ type: "queue_update", steering: [...pendingSteers], followUp: [...pendingFollowUps] }); }
    ok({ disposition: "queued" });
  } else if (type === "clear_queue") {
    const data = { steering: [...pendingSteers], followUp: [...pendingFollowUps] };
    pendingSteers = []; pendingFollowUps = [];
    emit({ type: "queue_update", steering: [], followUp: [] });
    ok(data);
  } else if (type === "abort") {
    if (failAbort) return fail("transient abort error");
    pendingUi.clear();
    if (wedgeAbort) { if (activeTimer) clearTimeout(activeTimer); activeTimer = null; return ok(); }
    abortActive?.(); ok();
  } else fail(`Unsupported fake command: ${type}`);
});

rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

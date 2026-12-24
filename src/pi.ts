import { execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RpcClient, RpcClientOptions, RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";

export const BLOCKING_UI_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);

// RpcClient hides the child handle and discards the distinction between a
// negative reply and transport failure. Keep both private dependencies here.
function internals(client: RpcClient) {
  return client as unknown as { process?: ChildProcess; send(cmd: RpcCommand): Promise<RpcResponse> };
}

export async function createPiClient(options: Omit<RpcClientOptions, "cliPath">): Promise<RpcClient> {
  try {
    const bin = fs.realpathSync(execFileSync("/bin/sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim());
    const pkg = "@earendil-works/pi-coding-agent";
    const manifest = findPackageJSON(pkg, bin);
    if (!manifest) throw new Error(`No ${pkg} installation at ${bin}`);
    const root = path.dirname(manifest);
    const { exports, bin: bins } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    // npm links to the CLI; pnpm places a shell launcher beside the package.
    if (bin !== path.resolve(root, bins.pi) && bin !== path.resolve(root, "../../.bin/pi")) {
      throw new Error(`Unrecognized launcher ${bin}`);
    }
    function entry(key: string): string {
      const target = exports?.[key]?.import;
      if (!target || !fs.statSync(path.resolve(root, target), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing ${key} export at ${root}`);
      }
      return path.resolve(root, target);
    }
    const cliPath = process.env.PI_CTL_PI_CLI?.trim() ? path.resolve(process.env.PI_CTL_PI_CLI.trim()) : entry("./rpc-entry");
    const { RpcClient } = await import(pathToFileURL(entry(".")).href);
    if (typeof RpcClient !== "function") throw new Error(`Missing RpcClient export at ${root}`);
    const client = new RpcClient({ ...options, cliPath });
    for (const method of ["start", "stop", "send", "onEvent", "getStderr", "getState", "getSessionStats", "getLastAssistantText", "steer", "followUp", "clearQueue"]) {
      if (typeof client[method] !== "function") throw new Error(`Missing RpcClient.${method} at ${root}`);
    }
    return client;
  } catch (error) {
    throw new Error(`Missing or incompatible host Pi on PATH; install Pi with its RPC SDK (${String(error)})`);
  }
}

export function workerProcess(client: RpcClient): ChildProcess {
  const child = internals(client).process;
  if (!child?.stdin || typeof child.once !== "function") throw new Error("Incompatible host Pi: RpcClient did not expose the worker process");
  return child;
}

export async function submitPrompt(client: RpcClient, message: string) {
  const reply = await internals(client).send({ type: "prompt", message });
  if (reply.command !== "prompt") throw new Error("Unexpected prompt response");
  return reply.success
    ? { accepted: true, handled: reply.data?.disposition === "handled" } as const
    : { accepted: false, error: reply.error || "Pi rejected prompt" } as const;
}

export async function abortTurn(client: RpcClient): Promise<void> {
  await client.clearQueue().catch(() => {});
  const reply = await internals(client).send({ type: "abort" });
  if (!reply.success) throw new Error(reply.error || "Pi rejected abort");
}

export function cancelDialog(child: ChildProcess, event: Record<string, unknown>): void {
  if (!BLOCKING_UI_METHODS.has(String(event.method)) || typeof event.id !== "string") return;
  if (child.stdin?.writable && !child.stdin.destroyed) {
    child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true })}\n`);
  }
}

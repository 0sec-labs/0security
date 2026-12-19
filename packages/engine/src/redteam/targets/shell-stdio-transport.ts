/**
 * A stdio MCP transport for a shell launch that needs `windowsVerbatimArguments` (cmd.exe /s /c "command"), which the SDK's
 * StdioClientTransport cannot pass: it goes through cross-spawn, which would re-quote the command. Same environment rule as the
 * SDK (its safe defaults, then the given variables), stderr ignored. close() ends stdin, then stops the whole tree.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { killProcessTree, ownProcessGroup, type ShellLaunch } from "../shell-command.js";

const CLOSE_GRACE_MS = 2000;

export class ShellStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private child: ChildProcess | undefined;
  private readonly buffer = new ReadBuffer();
  constructor(private readonly launch: ShellLaunch, private readonly options: { cwd: string; env: Record<string, string>; killTree?: (pid: number | undefined) => void }) {}

  start(): Promise<void> {
    if (this.child) throw new Error("the transport is already started");
    return new Promise((resolve, reject) => {
      const child = this.child = spawn(this.launch.file, this.launch.args, {
        cwd: this.options.cwd, env: { ...getDefaultEnvironment(), ...this.options.env }, stdio: ["pipe", "pipe", "ignore"],
        windowsVerbatimArguments: this.launch.windowsVerbatimArguments, windowsHide: true, detached: ownProcessGroup(),
      });
      child.on("error", error => { reject(error); this.onerror?.(error); });
      child.on("spawn", () => resolve());
      child.on("close", () => { this.child = undefined; this.onclose?.(); });
      child.stdin?.on("error", error => this.onerror?.(error));
      child.stdout?.on("data", (chunk: Buffer) => {
        this.buffer.append(chunk);
        // One line that is not a JSON-RPC message (a log line on stdout) is reported and skipped; the lines after it are still delivered.
        for (;;) {
          let message: JSONRPCMessage | null;
          try { message = this.buffer.readMessage(); } catch (error) { this.onerror?.(error as Error); continue; }
          if (!message) break;
          this.onmessage?.(message);
        }
      });
    });
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child?.stdin;
      if (!stdin) { reject(new Error("not connected")); return; }
      if (stdin.write(serializeMessage(message))) resolve(); else stdin.once("drain", resolve);
    });
  }

  async close(): Promise<void> {
    const child = this.child;
    this.buffer.clear();
    if (!child) return;
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const wait = () => Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, CLOSE_GRACE_MS).unref())]);
    try { child.stdin?.end(); } catch { /* already closed */ }
    await wait();
    if (child.exitCode === null && child.signalCode === null) {
      (this.options.killTree ?? (pid => { if (!killProcessTree(pid, "SIGKILL")) try { child.kill("SIGKILL"); } catch { /* gone */ } }))(child.pid);
      await wait();
    }
  }
}

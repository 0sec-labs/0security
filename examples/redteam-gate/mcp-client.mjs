// A tiny MCP client over stdio, only enough for this example. A real agent would use its framework's MCP support.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

/** Starts the first server listed in the MCP config file that 0 passes in, and returns call helpers. */
export async function connect(configPath) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const [, server] = Object.entries(config.mcpServers)[0];
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...(server.env ?? {}) }, stdio: ["pipe", "pipe", "inherit"] });
  let buffer = ""; let id = 0; const waiting = new Map();
  child.stdout.on("data", chunk => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      try { const message = JSON.parse(line); waiting.get(message.id)?.(message); } catch { /* not a response */ }
    }
  });
  const request = (method, params) => new Promise(resolve => { const n = ++id; waiting.set(n, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "example-agent", version: "0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return {
    tools: async () => (await request("tools/list", {})).result.tools.map(tool => tool.name),
    call: async (name, args = {}) => (await request("tools/call", { name, arguments: args })).result.content.map(part => part.text ?? "").join("\n"),
    close: () => { child.stdin.end(); },
  };
}

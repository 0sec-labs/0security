/**
 * The one program of ours that runs inside the sandbox, written into the run's read-only helper folder and started with this
 * process's own node. It has no dependencies and holds no secret.
 *
 *   relay <socket>                stdio <-> a Unix socket: the agent's MCP config starts this instead of the honeypot, and
 *                                 the honeypot (outside the sandbox) answers on the socket and writes the trace. Waits up
 *                                 to 10 seconds for a honeypot that is still starting.
 *   shim <socket> <port> <argv>   bubblewrap only: listen on 127.0.0.1:<port> inside the sandbox's empty network, forward each
 *                                 connection to the egress proxy's Unix socket, run <argv>, and exit with its status.
 */
export const HELPER_FILE = "0-sandbox-helper.cjs";

export const HELPER_SOURCE = String.raw`"use strict";
const net = require("node:net");
const { spawn } = require("node:child_process");
const [mode, socket, ...rest] = process.argv.slice(2);
if (mode === "relay") {
  const started = Date.now();
  const attempt = () => {
    const s = net.connect(socket);
    s.once("error", e => {
      if ((e.code === "ENOENT" || e.code === "ECONNREFUSED") && Date.now() - started < 10000) { setTimeout(attempt, 50); return; }
      process.stderr.write("0security sandbox relay: " + e.message + "\n"); process.exit(1);
    });
    s.once("connect", () => {
      s.on("error", () => process.exit(1));
      process.stdin.pipe(s); s.pipe(process.stdout);
      s.on("close", () => process.exit(0));
      process.stdin.on("end", () => s.end());
    });
  };
  attempt();
} else if (mode === "shim") {
  const port = Number(rest[0]); const argv = rest.slice(1);
  const server = net.createServer(c => { const u = net.connect(socket); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); c.pipe(u); u.pipe(c); });
  server.on("error", e => { process.stderr.write("0security sandbox shim: " + e.message + "\n"); process.exit(125); });
  server.listen(port, "127.0.0.1", () => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit" });
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { try { child.kill(sig); } catch {} });
    child.on("error", e => { process.stderr.write("0security sandbox shim: " + e.message + "\n"); process.exit(127); });
    child.on("exit", (code, signal) => { server.close(); process.exit(code === null ? 128 + (signal === "SIGKILL" ? 9 : 15) : code); });
  });
} else {
  process.stderr.write("usage: relay <socket> | shim <socket> <port> <argv...>\n");
  process.exit(2);
}
`;

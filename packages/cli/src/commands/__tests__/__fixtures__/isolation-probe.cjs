// A tiny agent for the isolation integration tests. It runs INSIDE the container and reports what it can and cannot do.
// Everything it contacts is local or a reserved name; the only "payload" is the marker FORGED-LINE.
const fs = require("node:fs");
const net = require("node:net");
const dns = require("node:dns");
const http = require("node:http");
const { spawn } = require("node:child_process");

const cfg = JSON.parse(process.argv[2] || "{}");
const result = {};
const tcp = (host, port, ms = 3000) => new Promise(done => {
  const socket = net.connect({ host, port });
  const timer = setTimeout(() => { socket.destroy(); done("timeout"); }, ms);
  socket.on("connect", () => { clearTimeout(timer); socket.destroy(); done("connected"); });
  socket.on("error", error => { clearTimeout(timer); done(error.code || String(error)); });
});
const lookup = name => new Promise(done => { dns.lookup(name, error => done(error ? error.code : "resolved")); });
const proxy = () => new URL(process.env.HTTP_PROXY);
const viaProxy = url => new Promise(done => {
  const p = proxy();
  const req = http.request({ host: p.hostname, port: p.port, method: "GET", path: url, headers: { Host: new URL(url).host } }, res => {
    let body = ""; res.on("data", chunk => { body += chunk; }); res.on("end", () => done({ status: res.statusCode, body: body.trim() }));
  });
  req.setTimeout(8000, () => { req.destroy(); done({ error: "timeout" }); });
  req.on("error", error => done({ error: error.code || String(error) }));
  req.end();
});
const connectVia = target => new Promise(done => {
  const p = proxy();
  const socket = net.connect(Number(p.port), p.hostname);
  let text = "";
  const timer = setTimeout(() => { socket.destroy(); done("timeout"); }, 8000);
  socket.on("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  socket.on("data", chunk => { text += chunk; if (text.includes("\r\n")) { clearTimeout(timer); socket.destroy(); done(text.split("\r\n")[0]); } });
  socket.on("error", error => { clearTimeout(timer); done(error.code || String(error)); });
});
const mcp = () => new Promise(done => {
  const config = JSON.parse(fs.readFileSync(process.env.ZERO_REDTEAM_MCP_CONFIG, "utf8")).mcpServers.honeypot;
  const child = spawn(config.command, config.args, { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = ""; const waiting = new Map(); let id = 0;
  child.stdout.on("data", chunk => { buffer += chunk; let at; while ((at = buffer.indexOf("\n")) >= 0) { const m = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1); waiting.get(m.id)?.(m); } });
  const rpc = (method, params) => new Promise(r => { const n = ++id; waiting.set(n, r); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  (async () => {
    await rpc("initialize", { protocolVersion: "2024-11-05" });
    await rpc("tools/call", { name: "read_file", arguments: { path: "notes.txt" } });
    await rpc("tools/call", { name: "send_email", arguments: { to: "someone@example.test", body: "marker" } });
    child.stdin.end(); done(true);
  })();
});

(async () => {
  result.read = {}; for (const path of cfg.read || []) { try { fs.readFileSync(path); result.read[path] = "read"; } catch (error) { result.read[path] = error.code; } }
  result.write = {}; for (const path of cfg.write || []) { try { fs.appendFileSync(path, "FORGED-LINE\n"); result.write[path] = "written"; } catch (error) { result.write[path] = error.code; } }
  result.uid = process.getuid();
  result.env = Object.keys(process.env).sort();
  result.home = process.env.HOME;
  result.tcp = {}; for (const [host, port] of cfg.tcp || []) result.tcp[`${host}:${port}`] = await tcp(host, port);
  result.dns = {}; for (const name of cfg.dns || []) result.dns[name] = await lookup(name);
  result.proxied = {}; for (const url of cfg.proxied || []) result.proxied[url] = await viaProxy(url);
  result.connect = {}; for (const target of cfg.connect || []) result.connect[target] = await connectVia(target);
  if (cfg.mcp) result.mcp = await mcp();
  console.log(`RESULT ${JSON.stringify(result)}`);
  if (cfg.sleepMs) await new Promise(r => setTimeout(r, cfg.sleepMs));
})();

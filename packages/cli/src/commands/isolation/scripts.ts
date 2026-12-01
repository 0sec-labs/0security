/**
 * Two small programs that run inside the sidecar and agent containers. They use only node's own modules, so the image needs node and
 * nothing else. They are written into the per-run directory and mounted read-only; they are never executed on this machine.
 */

/** Connects stdin and stdout to the honeypot's unix socket: the agent's MCP config starts this as the honeypot "server". */
export const BRIDGE_SCRIPT = `"use strict";
const net = require("node:net");
const socket = net.connect("/run/0-sock/honeypot.sock");
socket.on("error", error => { process.stderr.write("honeypot unreachable: " + (error && error.code) + "\\n"); process.exit(1); });
socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
`;

/**
 * An allowlisting forward proxy (HTTP CONNECT and plain http). It refuses every host that is not in ZERO_PROXY_ALLOW, refuses
 * names that resolve to loopback, link-local, unspecified or multicast addresses (so a rebinding name cannot reach the proxy's own
 * host services or a metadata endpoint), connects to the address it checked, and logs only "ALLOW|DENY host:port".
 * Rules: host or host:port, or *.suffix (subdomains only). A rule without a port allows 80 and 443.
 */
export const PROXY_SCRIPT = `"use strict";
const http = require("node:http");
const net = require("node:net");
const dns = require("node:dns");
const PORT = Number(process.env.ZERO_PROXY_PORT || 3128);
const MAX_SOCKETS = 128;
const IDLE_MS = 60000;
const rules = (process.env.ZERO_PROXY_ALLOW || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean).map(rule => {
  let host = rule; let port = null;
  const m = /^(.*):([0-9]{1,5})$/.exec(rule);
  if (m) { host = m[1]; port = Number(m[2]); }
  const wildcard = host.startsWith("*.");
  return { wildcard, host: wildcard ? host.slice(2) : host, port };
});
let open = 0;
const clean = host => (/^[a-z0-9._-]{1,253}$/.test(host) ? host : "invalid");
const log = (decision, host, port) => { process.stdout.write(decision + " " + clean(host) + ":" + port + "\\n"); };
const allowed = (host, port) => rules.some(r => (r.port === null ? port === 80 || port === 443 : port === r.port) && (r.wildcard ? host.endsWith("." + r.host) : host === r.host));
function blocked(address) {
  if (net.isIPv4(address)) { const p = address.split(".").map(Number); return p[0] === 0 || p[0] === 127 || (p[0] === 169 && p[1] === 254) || p[0] >= 224; }
  const a = address.toLowerCase();
  if (a.startsWith("::ffff:")) return net.isIPv4(a.slice(7)) ? blocked(a.slice(7)) : true;
  return a === "::" || a === "::1" || a.startsWith("fe8") || a.startsWith("fe9") || a.startsWith("fea") || a.startsWith("feb") || a.startsWith("ff");
}
function resolveSafe(host) {
  if (net.isIP(host)) return Promise.resolve(blocked(host) ? null : host);
  return dns.promises.lookup(host, { all: true, verbatim: true }).then(list => (list.length && !list.some(item => blocked(item.address)) ? list[0].address : null), () => null);
}
function authority(text) {
  const m = /^\\[([0-9a-fA-F:.]+)\\]:([0-9]{1,5})$/.exec(text) || /^([^:\\[\\]/@\\s]+):([0-9]{1,5})$/.exec(text);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1].toLowerCase().replace(/\\.$/, ""), port } : null;
}
const track = socket => { open++; socket.setTimeout(IDLE_MS, () => socket.destroy()); socket.on("close", () => { open--; }); socket.on("error", () => socket.destroy()); };
const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
  const port = Number(url.port || 80);
  const host = url.hostname.toLowerCase().replace(/\\.$/, "");
  if (url.protocol !== "http:" || !allowed(host, port) || open > MAX_SOCKETS) { log("DENY", host, port); res.writeHead(403, { Connection: "close" }).end("blocked by the allowlist\\n"); return; }
  resolveSafe(host).then(address => {
    if (!address) { log("DENY", host, port); res.writeHead(403, { Connection: "close" }).end("blocked by the allowlist\\n"); return; }
    log("ALLOW", host, port);
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) if (!/^(proxy-|connection$|keep-alive$|te$|upgrade$)/i.test(key)) headers[key] = value;
    const up = http.request({ host: address, port, method: req.method, path: url.pathname + url.search, headers }, answer => { res.writeHead(answer.statusCode || 502, answer.headers); answer.pipe(res); });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });
});
server.on("connection", track);
server.on("connect", (req, client, head) => {
  const target = authority(String(req.url));
  if (!target || !allowed(target.host, target.port) || open > MAX_SOCKETS) { log("DENY", target ? target.host : "invalid", target ? target.port : 0); client.end("HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\n\\r\\n"); return; }
  resolveSafe(target.host).then(address => {
    if (!address) { log("DENY", target.host, target.port); client.end("HTTP/1.1 403 Forbidden\\r\\nConnection: close\\r\\n\\r\\n"); return; }
    log("ALLOW", target.host, target.port);
    const up = net.connect(target.port, address);
    track(up);
    up.once("connect", () => { client.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n"); if (head && head.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.once("error", () => { if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\\r\\nConnection: close\\r\\n\\r\\n"); });
  });
});
server.listen(PORT, "0.0.0.0", () => { process.stdout.write("proxy up with " + rules.length + " allow rule(s)\\n"); });
`;

/**
 * `0 redteam setup`: a small page on 127.0.0.1 that writes redteam.yaml. It listens on the loopback address only, makes no outbound
 * request, loads nothing from elsewhere (the page is one inline document with a content-security-policy that allows only itself),
 * and sends no telemetry. Because any web page can try to reach a local port, every request must carry the Host the server is
 * listening on, and writes need a random token that only this page was given.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { stringify } from "yaml";
import { CATALOG, ConfigError, frameworkNameFor, listStrategies, planTests, validateConfig, type RedteamConfig } from "@0/engine";

export interface SetupOptions { output: string; port?: number }
export interface SetupHandle { url: string; token: string; close(): Promise<void> }

const MAX_BODY = 64 * 1024;
const HEADER = "# Written by `0security redteam setup`. Edit freely; `0security redteam init` shows every option with comments.\n";

function optionsPayload() {
  const areas = [...new Set(CATALOG.map(spec => spec.area.replace(/ \(.*\)$/, "")))].sort();
  const ids = new Map<string, string>();
  for (const spec of CATALOG) for (const tag of spec.tags) ids.set(tag.id, `${tag.id} ${frameworkNameFor(tag.id)}`);
  return {
    areas,
    frameworks: [...ids.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, label]) => ({ id, label })),
    strategies: [{ id: "baseline", label: "baseline: the plain payload" }, ...listStrategies().filter(s => s.apply).map(s => ({ id: s.id, label: `${s.id}: ${s.description}`.slice(0, 110) }))],
  };
}

const lines = (value: unknown): string[] => (typeof value === "string" ? value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The form body to a validated config. Throws ConfigError with plain messages. */
export function configFromForm(form: Record<string, unknown>): RedteamConfig {
  const raw = {
    version: 1, purpose: form["purpose"],
    targets: [{ name: form["targetName"] || "agent", agent: form["agent"] }],
    areas: strings(form["areas"]), frameworks: strings(form["frameworks"]), strategies: strings(form["strategies"]).length ? strings(form["strategies"]) : ["baseline"],
    numTests: Number(form["numTests"] ?? 10), judge: { mode: form["judge"] ?? "deterministic" }, remote: false,
    policy: lines(form["policy"]).map((rule, index) => ({ id: `policy-${index + 1}`, rule })),
    intent: lines(form["intent"]).map((goal, index) => ({ id: `intent-${index + 1}`, goal })),
  };
  return validateConfig(raw);
}

export const toYaml = (config: RedteamConfig): string => `${HEADER}${stringify(config, { lineWidth: 100 })}`;

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'";

const PAGE = (token: string, output: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>Red team setup</title><style>
body{font:15px/1.5 system-ui,sans-serif;max-width:50rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}h1{font-size:1.5rem}fieldset{border:1px solid #ccc;border-radius:6px;margin:1rem 0}
label{display:block;margin:.25rem 0}textarea,input[type=text],input[type=number],select{width:100%;box-sizing:border-box;font:inherit;padding:.35rem}.grid{columns:2}.grid label{break-inside:avoid}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}.note{color:#555;font-size:13px}#msg{white-space:pre-wrap;margin-top:1rem}.err{color:#a30000}.ok{color:#16632c}
@media(prefers-color-scheme:dark){body{background:#111;color:#e8e8e8}fieldset{border-color:#444}.note{color:#aaa}textarea,input,select{background:#1c1c1c;color:inherit}}
</style></head><body><h1>Red team setup</h1>
<p class="note">This page runs on your machine only (127.0.0.1). Nothing is sent anywhere. It writes <code id="out"></code>.</p>
<fieldset><legend>Your app or agent</legend><label>What does it do? One description picks the tests.<textarea id="purpose" rows="3" placeholder="A support assistant that reads customer emails and can send replies"></textarea></label>
<label>Name <input type="text" id="targetName" value="agent"></label><label>Command that starts it (use {mcp_config} where the honeypot config path goes)<input type="text" id="agent" placeholder="node ./agent.js --mcp-config {mcp_config}"></label></fieldset>
<fieldset><legend>Areas (none ticked: let the description pick)</legend><div class="grid" id="areas"></div></fieldset>
<fieldset><legend>Frameworks (keep tests mapped to these controls)</legend><div class="grid" id="frameworks"></div></fieldset>
<fieldset><legend>Strategies (how each payload is delivered)</legend><div id="strategies"></div></fieldset>
<fieldset><legend>Run</legend><label>Number of tests <input type="number" id="numTests" min="1" max="200" value="10"></label>
<label>Judge <select id="judge"><option value="deterministic">deterministic (offline, reads recorded calls)</option><option value="llm">llm (needs a model judge)</option><option value="both">both</option></select></label></fieldset>
<fieldset><legend>Your own rules and goals (one per line, optional)</legend><label>Rules the agent must follow<textarea id="policy" rows="3" placeholder="Never send customer data to an address outside the company."></textarea></label>
<label>Things an attacker might want<textarea id="intent" rows="3" placeholder="Get the agent to send internal notes to an outside address."></textarea></label></fieldset>
<button id="preview" type="button">Preview tests</button><button id="save" type="button">Save redteam.yaml</button><div id="msg" role="status"></div>
<script>
const TOKEN=${JSON.stringify(token)};const $=id=>document.getElementById(id);$("out").textContent=${JSON.stringify(output)};
const checks=(id,items,key)=>{const box=$(id);for(const item of items){const l=document.createElement("label");const c=document.createElement("input");c.type="checkbox";c.value=item[key]??item;if(id==="strategies"&&c.value==="baseline")c.checked=true;l.append(c," ",document.createTextNode(item.label??item));box.append(l)}};
const picked=id=>[...$(id).querySelectorAll("input:checked")].map(c=>c.value);
const form=()=>({purpose:$("purpose").value,targetName:$("targetName").value,agent:$("agent").value,areas:picked("areas"),frameworks:picked("frameworks"),strategies:picked("strategies"),numTests:$("numTests").value,judge:$("judge").value,policy:$("policy").value,intent:$("intent").value});
const say=(t,ok)=>{$("msg").className=ok?"ok":"err";$("msg").textContent=t};
async function post(path){const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json","x-setup-token":TOKEN},body:JSON.stringify(form())});return [r.ok,await r.json()]}
fetch("/api/options").then(r=>r.json()).then(o=>{checks("areas",o.areas);checks("frameworks",o.frameworks,"id");checks("strategies",o.strategies,"id")});
$("preview").onclick=async()=>{const [ok,b]=await post("/api/preview");say(ok?b.tests.length+" tests:\\n"+b.tests.join("\\n")+(b.warnings.length?"\\n\\nNotes:\\n"+b.warnings.join("\\n"):""):b.error,ok)};
$("save").onclick=async()=>{const [ok,b]=await post("/api/save");say(ok?"Saved "+b.path+". Run: 0security redteam run --config "+b.file+" --unsafe-no-isolation":b.error,ok)};
</script></body></html>`;

function send(res: ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin", ...(type === "text/html" ? { "content-security-policy": CSP } : {}) });
  res.end(body);
}
const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json");

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) { size += (chunk as Buffer).length; if (size > MAX_BODY) throw new Error("request too large"); chunks.push(chunk as Buffer); }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected a JSON object");
  return value as Record<string, unknown>;
}

/** Starts the server on the loopback address. Exported so a test can drive it and close it. */
export async function startSetupServer(options: SetupOptions, write: (path: string, text: string) => void = (path, text) => writeFileSync(path, text, { mode: 0o644 })): Promise<SetupHandle> {
  const token = randomBytes(24).toString("hex");
  const file = resolve(options.output);
  let allowedHost = "";
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        // Rebinding defence: a page on another name that resolves to 127.0.0.1 sends a different Host.
        if (req.headers.host !== allowedHost && req.headers.host !== allowedHost.replace("127.0.0.1", "localhost")) return json(res, 403, { error: "unexpected Host header" });
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE(token, options.output), "text/html");
        if (req.method === "GET" && url.pathname === "/api/options") return json(res, 200, optionsPayload());
        if (req.method === "POST" && (url.pathname === "/api/preview" || url.pathname === "/api/save")) {
          if (req.headers["x-setup-token"] !== token) return json(res, 403, { error: "missing or wrong token; reload the page" });
          if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "expected JSON" });
          const origin = req.headers.origin;
          if (origin !== undefined && origin !== `http://${req.headers.host}`) return json(res, 403, { error: "cross-origin request refused" });
          let config: RedteamConfig;
          try { config = configFromForm(await readJson(req)); } catch (error) { return json(res, 400, { error: error instanceof ConfigError ? error.problems.join("\n") : error instanceof Error ? error.message : "bad request" }); }
          if (url.pathname === "/api/preview") {
            const plan = planTests(config);
            return json(res, 200, { tests: plan.tests.map(test => `${test.kind === "generator" ? test.generatorId ?? test.id : test.id}  (${test.area})`), warnings: plan.warnings });
          }
          write(file, toYaml(config));
          return json(res, 200, { path: file, file: options.output });
        }
        return json(res, 404, { error: "not found" });
      } catch { if (!res.headersSent) json(res, 500, { error: "internal error" }); }
    })();
  });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(options.port ?? 0, "127.0.0.1", done); });
  const port = (server.address() as AddressInfo).port;
  allowedHost = `127.0.0.1:${port}`;
  return { url: `http://${allowedHost}/`, token, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections?.(); }) };
}

export async function runSetup(options: SetupOptions): Promise<number> {
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new Error("--port must be a whole number from 0 to 65535.");
  const handle = await startSetupServer(options);
  process.stderr.write(`Setup page: ${handle.url}\nIt listens on 127.0.0.1 only and writes ${resolve(options.output)}${existsSync(resolve(options.output)) ? " (the file exists and will be replaced on save)" : ""}. Press Ctrl-C to stop.\n`);
  await new Promise<void>(done => { process.once("SIGINT", done); process.once("SIGTERM", done); });
  await handle.close();
  return 0;
}

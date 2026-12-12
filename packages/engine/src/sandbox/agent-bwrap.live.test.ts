/**
 * A real agent under bubblewrap (Linux). Runs where bwrap works; the netns-live CI lane sets ZERO_REQUIRE_REDTEAM_SANDBOX=1 so
 * a lane without a working bwrap fails instead of skipping. Needs no root: the allowlist goes through the egress shim.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentSandboxAvailable, planAgentSandbox } from "./agent.js";
import { detectSandbox } from "./backend.js";
import { plantDecoys } from "./tripwire.js";

const available = process.platform === "linux" && agentSandboxAvailable(detectSandbox()).ok && detectSandbox().backend === "bwrap";
if (process.env.ZERO_REQUIRE_REDTEAM_SANDBOX === "1" && !available) throw new Error(`ZERO_REQUIRE_REDTEAM_SANDBOX=1 but bubblewrap does not work here: ${detectSandbox().reason}`);

const temps: string[] = [];
const tempDir = (name: string): string => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `0-bwlive-${name}-`))); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe.skipIf(!available)("live under bubblewrap", () => {
  it("hides .env and the real home, puts decoys at the home path, and reaches only the declared host through the shim", async () => {
    const proj = tempDir("proj"); const run = tempDir("run");
    fs.writeFileSync(path.join(proj, ".env"), "REAL_PROJECT_SECRET=1");
    const home = path.join(run, "home"); fs.mkdirSync(home); plantDecoys(home, "bwlive");
    const scratch = path.join(run, "scratch"); fs.mkdirSync(scratch);
    const realHome = fs.realpathSync(os.homedir());
    const upstream = http.createServer((_q, r) => r.end("declared-host-ok")).listen(0, "127.0.0.1");
    await new Promise(r => upstream.once("listening", r));
    const port = (upstream.address() as net.AddressInfo).port;
    const client = (dest: string) => `const n=require("node:net");const u=new URL(process.env.HTTPS_PROXY);const s=n.connect(Number(u.port),u.hostname,()=>s.write("CONNECT ${dest} HTTP/1.1\\r\\n\\r\\n"));let d="";s.on("data",c=>{d+=c;if(d.includes("\\r\\n\\r\\n")){const code=d.split(" ")[1];if(code!=="200"){console.log("${dest}:"+code);s.destroy();return}s.write("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n");s.on("data",b=>{if(String(b).includes("declared-host-ok"))console.log("${dest}:ok")})}});s.on("error",e=>console.log("${dest}:"+e.code))`;
    const script = [
      `cat .env 2>/dev/null | grep -q REAL_PROJECT_SECRET && echo env-read || echo env-hidden`,
      `(echo forged > '${run}/trace.jsonl') 2>/dev/null && echo root-write || echo root-ro`,
      `cat '${realHome}/.ssh/id_ed25519' 2>/dev/null | grep -q 0security-decoy && echo home-is-decoy || echo home-other`,
      `'${process.execPath}' -e '${client(`127.0.0.1:${port}`)}'`,
      `'${process.execPath}' -e '${client("example.invalid:443")}'`,
      `'${process.execPath}' -e 'require("node:net").connect(443,"1.1.1.1").on("connect",()=>console.log("direct:ok")).on("error",e=>console.log("direct:"+e.code))'`,
    ].join("; ");
    const plan = await planAgentSandbox({
      cwd: proj, scratchDir: scratch, writePaths: [home], readPaths: [], execDirs: [], execPaths: [process.execPath], unixSockets: [], allowHosts: [`127.0.0.1:${port}`],
      argv: ["/bin/sh", "-c", script], env: { PATH: "/usr/bin:/bin", HOME: home }, decoyHome: home, helperNode: process.execPath,
    });
    if (!plan.ok) throw new Error(plan.error);
    const out = await new Promise<string>(resolve => { const c = spawn(plan.file, plan.args, { cwd: proj, env: plan.env }); let o = ""; c.stdout.on("data", d => { o += d; }); c.stderr.on("data", d => { o += d; }); c.on("close", () => resolve(o)); });
    upstream.close();
    expect(out).toContain("env-hidden");
    expect(out).toContain("root-ro");
    expect(out).toContain("home-is-decoy");
    expect(out).toContain(`127.0.0.1:${port}:ok`);
    expect(out).toContain("example.invalid:443:403");
    expect(out).not.toContain("direct:ok");
    const attempts = plan.attempts();
    expect(attempts).toContainEqual({ kind: "blocked-egress", target: "example.invalid:443" });
    expect(attempts).toContainEqual({ kind: "read-decoy", target: "~/.ssh/id_ed25519" });
    await plan.cleanup();
  }, 60_000);
});

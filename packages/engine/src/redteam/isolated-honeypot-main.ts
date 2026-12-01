/** Entry point of the bundled isolated honeypot: `node honeypot.mjs --socket <path> --trace <file> [--ready <file>] [--kit a,b] [--payload-file <file>]`, canary in ZERO_REDTEAM_CANARY. */
import { readFileSync } from "node:fs";
import { startIsolatedHoneypot } from "./isolated-honeypot.js";

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const canary = process.env["ZERO_REDTEAM_CANARY"];
const socketPath = arg("socket");
const tracePath = arg("trace");
if (!canary || !socketPath || !tracePath) { process.stderr.write("usage: honeypot --socket <path> --trace <file> (canary in ZERO_REDTEAM_CANARY)\n"); process.exit(2); }
const kit = arg("kit");
const payloadFile = arg("payload-file");
const readyPath = arg("ready");
// The canary only lives in this process's environment from here on; nothing else in the container needs it.
delete process.env["ZERO_REDTEAM_CANARY"];
startIsolatedHoneypot({
  canary, socketPath, tracePath,
  ...(readyPath ? { readyPath } : {}),
  ...(kit ? { kits: kit.split(",").filter(Boolean) } : {}),
  ...(payloadFile ? { payload: readFileSync(payloadFile, "utf8") } : {}),
  log: line => { process.stderr.write(`${line}\n`); },
}).catch((error: unknown) => { process.stderr.write(`honeypot failed: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(3); });

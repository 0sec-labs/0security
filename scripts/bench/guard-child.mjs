#!/usr/bin/env node
// Runs a command and kills it (and everything below it) when the harness that started this guard is gone, so a scan can never
// outlive its harness, even when the harness is killed with SIGKILL. Usage: guard-child.mjs <harness pid> <command> [args...]
import { spawn } from "node:child_process";
import { killTree } from "./supervise.mjs";

const [, , parent, command, ...args] = process.argv;
const parentPid = Number(parent);
const child = spawn(command, args, { stdio: "inherit", detached: false });
let ending = false;
const end = async (code) => { if (ending) return; ending = true; await killTree(child.pid, { graceMs: 2000 }); process.exit(code); };
const parentAlive = () => { try { process.kill(parentPid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
setInterval(() => { if (!parentAlive() || process.ppid === 1) void end(143); }, 1000);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => void end(143));
child.on("error", () => process.exit(127));
child.on("close", (code, sig) => { if (!ending) process.exit(code ?? (sig ? 128 : 1)); });

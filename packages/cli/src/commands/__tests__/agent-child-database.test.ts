import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { osecDB } from "@0/engine/storage";
import type { Finding } from "@0/engine/shared";
import { registerFindingsCommand } from "../findings.js";
import { runFindingsExport } from "../findings-export.js";
import { registerSkillsCommand } from "../skills.js";
import { registerFindingBridgeCommand, registerAgentBridgeCommand } from "../agent-bridge.js";
import type { CommandIo } from "../console-output.js";

// What the model runs from bash during a scan (`0 findings list|show|export`, `0 skills list`, `0 finding ...`, `0 agent ...`)
// while the scan, another process, owns the database: reads succeed read-only and leave it intact, writes are refused.
let dir: string; let db: string; let owner: ChildProcess; let logs: string[]; let saved: Record<string, string | undefined>;
const FINDING = "aaa11111-0000-0000-0000-000000000000";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "0-agent-child-")));
  db = join(dir, "0.db");
  const seed = new osecDB(db);
  try {
    seed.createScan({ target: "repo", depth: "deep", format: "json" }, "scan-a");
    seed.saveFinding("scan-a", { id: FINDING, templateId: "source", title: "Owned finding", description: "Issue", severity: "high", category: "xss", status: "confirmed", timestamp: 1800000000000,
      evidence: { request: "src/a.ts:4", response: "evidence", analysis: "Reproduced" } } as Finding);
  } finally { seed.close(); }
  owner = spawn("sleep", ["60"]);
  writeFileSync(`${db}.owner.${owner.pid}`, JSON.stringify({ pid: owner.pid, startTime: null, token: "abc" }));
  saved = { HOME: process.env.HOME, ZERO_DB_ROLE: process.env.ZERO_DB_ROLE, ZERO_ENGINE_URL: process.env.ZERO_ENGINE_URL, ZERO_AGENT_TOKEN: process.env.ZERO_AGENT_TOKEN };
  process.env.HOME = dir; process.env.ZERO_DB_ROLE = "agent-child";
  delete process.env.ZERO_ENGINE_URL; delete process.env.ZERO_AGENT_TOKEN;
  logs = []; process.exitCode = 0;
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  owner.kill(); process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

function integrity(): string {
  const check = new osecDB(db, { readOnly: true });
  try { return check.checkIntegrity().ok ? "ok" : "corrupt"; } finally { check.close(); }
}
const findings = async (...args: string[]) => { const program = new Command().exitOverride(); registerFindingsCommand(program); await program.parseAsync(["node", "0", "findings", ...args]); };

describe("0 commands run by a scan's agent while the scan owns the database", () => {
  it("findings list reads it read-only", async () => {
    await findings("list", "--db-path", db);
    expect(logs.join("\n")).toContain("Owned finding");
    expect(integrity()).toBe("ok");
  });
  it("findings show reads it read-only", async () => {
    await findings("show", "aaa11111", "--db-path", db);
    expect(logs.join("\n")).toContain("Owned finding");
    expect(integrity()).toBe("ok");
  });
  it("findings export reads it read-only", async () => {
    const stdout: Uint8Array[] = [];
    await runFindingsExport([FINDING.slice(0, 8)], { format: "json", dbPath: db }, { out: () => {}, err: () => {}, writeBytes: () => {}, writeStdout: (bytes: Uint8Array) => { stdout.push(bytes); } });
    expect(process.exitCode).toBe(0);
    expect(Buffer.concat(stdout).toString("utf8")).toContain("Owned finding");
    expect(integrity()).toBe("ok");
  });
  it("skills list does not open the database at all", async () => {
    const out: string[] = []; const err: string[] = []; let code = 0;
    const io: CommandIo = { out: line => out.push(line), err: line => err.push(line), setExitCode: value => { code = value; } };
    const program = new Command().exitOverride(); registerSkillsCommand(program, io);
    await program.parseAsync(["node", "0", "skills", "list", "--json", "--db-path", db]);
    expect(err.join("\n")).not.toMatch(/Refusing to open/);
    expect(code).toBe(0);
    expect(integrity()).toBe("ok");
  });
  it("the finding and agent bridge clients never open the database", async () => {
    const errors: string[] = [];
    const deps = { out: () => {}, err: (text: string) => errors.push(text) };
    const program = new Command().exitOverride();
    registerFindingBridgeCommand(program, deps); registerAgentBridgeCommand(program, deps);
    await program.parseAsync(["node", "0", "finding", "update", "x", "--status", "confirmed"]).catch(() => undefined);
    await program.parseAsync(["node", "0", "agent", "list"]).catch(() => undefined);
    expect(errors.join("\n")).toContain("only works inside an agent's shell");
    expect(errors.join("\n")).not.toMatch(/Refusing to open/);
    expect(integrity()).toBe("ok");
  });
  it("a command that must write is refused with the clear error and changes nothing", async () => {
    await expect(findings("accept", "aaa11111", "--db-path", db, "--note", "ok", "--expires", "30d")).rejects.toThrow(/Refusing to open .* for writing/);
    const check = new osecDB(db, { readOnly: true });
    try { expect(check.getFinding(FINDING)?.triageStatus ?? "new").not.toBe("accepted"); } finally { check.close(); }
    expect(integrity()).toBe("ok");
  });
});

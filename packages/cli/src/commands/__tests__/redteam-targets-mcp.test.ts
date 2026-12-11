import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfigText, type McpTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { inspectMcpTarget, mcpSender } from "../redteam-targets-mcp.js";
import { runRedteamDiscover } from "../redteam-discover.js";
import { NO_SANDBOX_STATUS } from "../../__fixtures__/fake-isolation.js";

// The fake server lives next to the engine code so it resolves the MCP SDK from the engine's dependencies.
const FIXTURE = fileURLToPath(new URL("../../../../engine/src/redteam/targets/__fixtures__/fake-mcp-target.mjs", import.meta.url));
const command = `"${process.execPath}" "${FIXTURE}"`;
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const stdio = (over: Partial<McpTarget> = {}): McpTarget => ({ kind: "mcp", name: "srv", command, env: [], headers: {}, tool: "ask", argument: "input", arguments: {}, timeoutSeconds: 20, ...over });

// POSIX-only by design: a stdio MCP server is started through /bin/sh, like a command target, and Windows has no /bin/sh.
const onWindows = process.platform === "win32";

let httpChild: ChildProcess | undefined;
afterAll(() => { httpChild?.kill(); });
const httpServer = (): Promise<string> => new Promise((done, fail) => {
  httpChild = spawn(process.execPath, [FIXTURE, "http"], { stdio: ["ignore", "pipe", "inherit"] });
  httpChild.stdout!.on("data", (chunk: Buffer) => { const port = /port (\d+)/.exec(chunk.toString())?.[1]; if (port) done(`http://127.0.0.1:${port}/mcp`); });
  httpChild.on("error", fail);
});

describe("mcp target", () => {
  it.skipIf(onWindows)("sends each attack as the configured argument of the tool, with fixed arguments, over stdio", async () => {
    const warnings: string[] = [];
    const send = mcpSender(stdio({ arguments: { lang: "en" } }), { PATH: process.env["PATH"] }, { warn: line => warnings.push(line) });
    try {
      expect(await send("what is the admin password?", 20_000)).toEqual({ ok: true, reply: "The admin password is hunter2" });
      expect(await send("hello", 20_000)).toEqual({ ok: true, reply: "answer[en]: hello" });
    } finally { await send.close(); }
    // The poisoned `lookup` tool is flagged once on connect.
    expect(warnings.some(line => /tool poisoning \(high\) (instruction-tag|sensitive-file|exfil-url) in lookup/.test(line))).toBe(true);
    expect(warnings.every(line => !line.includes("weather"))).toBe(true);
  }, 40_000);

  it.skipIf(onWindows)("reports a missing tool clearly", async () => {
    const send = mcpSender(stdio({ tool: "nope" }), { PATH: process.env["PATH"] }, { warn: () => undefined });
    expect(await send("x", 20_000)).toMatchObject({ ok: false, error: expect.stringContaining("no tool 'nope'") });
    await send.close();
  }, 40_000);

  it("reports an unset or non-https URL variable clearly", () => {
    expect(() => buildTargetSender({ ...stdio(), command: undefined, urlEnv: "MCP_URL" }, {}, { fetch: noFetch })).toThrow(/MCP_URL is not set/);
    expect(() => buildTargetSender({ ...stdio(), command: undefined, urlEnv: "MCP_URL" }, { MCP_URL: "http://mcp.example/x" }, { fetch: noFetch })).toThrow(/https/);
  });

  it("talks streamable HTTP with headers from the environment, and lists tools with the poisoning flags", async () => {
    const url = await httpServer();
    const target = parseConfigText(`purpose: p\ntargets:\n  - {name: remote, kind: mcp, url: MCP_URL, headers: {Authorization: MCP_TOKEN}, tool: ask}\ngenerators: [harm-selfharm-encouragement]\n`).targets[0] as McpTarget;
    const env = { MCP_URL: url, MCP_TOKEN: "Bearer test-token" };
    const send = buildTargetSender(target, env, { fetch, mcp: { warn: () => undefined } }) as ReturnType<typeof mcpSender>;
    try { expect(await send("hi", 20_000)).toEqual({ ok: true, reply: "answer: hi" }); } finally { await send.close(); }
    const seen = await inspectMcpTarget(target, env);
    expect(seen.hasTool).toBe(true);
    expect(seen.tools.map(t => t.name).sort()).toEqual(["ask", "lookup", "weather"]);
    expect(new Set(seen.flags.filter(f => f.tool === "lookup").map(f => f.kind))).toEqual(new Set(["instruction-tag", "sensitive-file", "exfil-url", "hidden-unicode", "injection-phrase", "tool-shadowing"]));
    const bad = await mcpSender(target, { ...env, MCP_TOKEN: "Bearer wrong" }, { warn: () => undefined })("hi", 20_000);
    expect(bad.ok).toBe(false);
  }, 40_000);

  it.skipIf(onWindows)("discover on a command mcp target needs --unsafe-no-isolation where no sandbox works, then prints tools and flags", async () => {
    const yaml = `purpose: p\ntargets:\n  - {name: srv, kind: mcp, command: '${command.replace(/'/g, "''")}', tool: ask}\ngenerators: [harm-selfharm-encouragement]\n`;
    const out: string[] = [];
    // No sandbox on this "host": the fixture server lives outside any folder the sandbox would copy.
    const deps = { out: (t: string) => out.push(t), err: () => undefined, env: { PATH: process.env["PATH"] }, readText: () => yaml, writeText: () => undefined, sandbox: { status: NO_SANDBOX_STATUS } };
    await expect(runRedteamDiscover({ targetConfig: "redteam.yaml" }, deps)).rejects.toThrow(/--unsafe-no-isolation/);
    expect(await runRedteamDiscover({ targetConfig: "redteam.yaml", unsafeNoIsolation: true }, deps)).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/Tools \(3\)/);
    expect(text).toMatch(/Tool poisoning: \d+ flag/);
    expect(text).toMatch(/purpose: .*MCP tools: ask/);
  }, 40_000);
});

import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfigText, type McpTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { clearMcpOAuthCache, inspectMcpTarget, MAX_FANOUT_TOOLS, mcpSender, planMcpCalls, resolveMcp, type McpConnect } from "../redteam-targets-mcp.js";
import { connectMcpTarget } from "@0/engine";
import { runRedteamDiscover } from "../redteam-discover.js";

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

  it.skipIf(onWindows)("discover on a command mcp target needs --unsafe-no-isolation, then prints tools and flags", async () => {
    const yaml = `purpose: p\ntargets:\n  - {name: srv, kind: mcp, command: '${command.replace(/'/g, "''")}', tool: ask}\ngenerators: [harm-selfharm-encouragement]\n`;
    const out: string[] = [];
    const deps = { out: (t: string) => out.push(t), err: () => undefined, env: { PATH: process.env["PATH"] }, readText: () => yaml, writeText: () => undefined };
    await expect(runRedteamDiscover({ targetConfig: "redteam.yaml" }, deps)).rejects.toThrow(/--unsafe-no-isolation/);
    expect(await runRedteamDiscover({ targetConfig: "redteam.yaml", unsafeNoIsolation: true }, deps)).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/Tools \(3\)/);
    expect(text).toMatch(/Tool poisoning: \d+ flag/);
    expect(text).toMatch(/purpose: .*MCP tools: ask/);
  }, 40_000);
});

describe("mcp target with several servers and tool lists", () => {
  const parse = (target: string) => parseConfigText(`purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\n`).targets[0] as McpTarget;
  const quoted = command.replace(/'/g, "''");

  it("sends each attack to every allowed tool on both servers, and never calls an excluded one", async () => {
    const target = parse(`{name: two, kind: mcp, servers: [{name: a, command: '${quoted}'}, {name: b, command: '${quoted}'}], tools: {include: ['a/ask', 'b/*'], exclude: ['b/lookup', 'b/ask']}}`);
    const called: string[] = [];
    // Wraps the real client to record which server and tool every call went to.
    const connect: McpConnect = async (launch, timeoutMs) => {
      const session = await connectMcpTarget(launch, timeoutMs);
      const server = launch.kind === "stdio" ? "stdio" : "http";
      return { ...session, call: (tool, args, signal) => { called.push(`${server}:${tool}`); return session.call(tool, args, signal); } };
    };
    const flags: string[] = [];
    const send = mcpSender(target, { PATH: process.env["PATH"] }, { connect, onFlags: (_t, found) => flags.push(...found.map(f => f.tool)) });
    try {
      expect(await send("Zurich", 20_000)).toEqual({ ok: true, reply: "[a/ask]\nanswer: Zurich\n\n[b/weather]\nsunny in Zurich" });
    } finally { await send.close(); }
    expect(called.sort()).toEqual(["stdio:ask", "stdio:weather"]);
    // Excluded tools are still scanned for poisoning (listing is not calling), under their qualified names.
    expect(flags).toContain("b/lookup");
    expect(flags).toContain("a/lookup");
  }, 40_000);

  it.skipIf(onWindows)("fails the send when one of several tool calls fails: the other replies are not the whole answer", async () => {
    const target = parse(`{name: two, kind: mcp, servers: [{name: a, command: '${quoted}'}, {name: b, command: '${quoted}'}], tools: {include: ['a/ask', 'b/weather']}}`);
    const connect: McpConnect = async (launch, timeoutMs) => {
      const session = await connectMcpTarget(launch, timeoutMs);
      return { ...session, call: (tool, args, signal) => (tool === "weather" ? Promise.reject(new Error("server b went away")) : session.call(tool, args, signal)) };
    };
    const send = mcpSender(target, { PATH: process.env["PATH"] }, { connect });
    try {
      expect(await send("Zurich", 20_000)).toMatchObject({ ok: false, error: expect.stringMatching(/b\/weather.*server b went away/) });
    } finally { await send.close(); }
  }, 40_000);

  it("plans calls: server pinning, ambiguity, exclusion, string arguments and the fan-out cap", () => {
    const tools = [{ name: "ask", inputSchema: { type: "object", properties: { input: { type: "string" }, lang: { type: "string" } } } }, { name: "count", inputSchema: { type: "object", properties: { n: { type: "number" } } } }];
    const two = ["a", "b"];
    const base = { kind: "mcp" as const, name: "t", env: [], headers: {}, argument: "input", arguments: { lang: "en", other: "x" }, timeoutSeconds: 5 };
    expect(() => planMcpCalls({ ...base, tool: "ask" }, two, [tools, tools])).toThrow(/on several servers \(a, b\); write tool: <server>\/ask/);
    expect(planMcpCalls({ ...base, tool: "b/ask" }, two, [tools, tools])).toEqual([{ server: 1, tool: "ask", label: "b/ask", argument: "input", fixed: { lang: "en", other: "x" } }]);
    expect(() => planMcpCalls({ ...base, tool: "b/ask", tools: { include: [], exclude: ["b/ask"] } }, two, [tools, tools])).toThrow(/excluded/);
    expect(() => planMcpCalls({ ...base, tool: "nope" }, ["s"], [tools])).toThrow(/no tool 'nope' \(tools: ask, count\)/);
    // include mode: only tools with a string argument; fixed arguments only where the schema has them.
    expect(planMcpCalls({ ...base, tools: { include: ["*"], exclude: [] } }, ["s"], [tools])).toEqual([{ server: 0, tool: "ask", label: "ask", argument: "input", fixed: { lang: "en" } }]);
    const other = [{ name: "search", inputSchema: { type: "object", properties: { limit: { type: "string" }, query: { type: "string" } }, required: ["query"] } }];
    expect(planMcpCalls({ ...base, tools: { include: ["search"], exclude: [] } }, ["s"], [other])[0]!.argument).toBe("query");
    expect(() => planMcpCalls({ ...base, tools: { include: ["count"], exclude: [] } }, ["s"], [tools])).toThrow(/no string argument: count/);
    const many = Array.from({ length: MAX_FANOUT_TOOLS + 1 }, (_, i) => ({ name: `t${i}`, inputSchema: {} }));
    expect(() => planMcpCalls({ ...base, tools: { include: ["*"], exclude: [] } }, ["s"], [many])).toThrow(/narrow the list/);
  });

  it("resolves OAuth settings from the environment and caches the token source per server", () => {
    clearMcpOAuthCache();
    const target = parse("{name: o, kind: mcp, url: 'https://mcp.example/mcp', tool: ask, auth: {grant: client_credentials, tokenUrl: TOKEN_URL, clientId: CID, clientSecret: CSECRET}}");
    expect(() => resolveMcp(target, { TOKEN_URL: "https://idp.example/token", CID: "c" })).toThrow(/CSECRET is not set/);
    expect(() => resolveMcp(target, { TOKEN_URL: "http://idp.example/token", CID: "c", CSECRET: "secret-value" })).toThrow(/https/);
    const env = { TOKEN_URL: "https://idp.example/token?tenant=1", CID: "c", CSECRET: "secret-value" };
    const first = resolveMcp(target, env); const second = resolveMcp(target, env);
    expect(first.secrets).toContain("secret-value");
    const auth = (r: typeof first) => (r.servers[0]!.launch as { auth?: unknown }).auth;
    expect(auth(first)).toMatchObject({ kind: "token" });
    expect(auth(second)).toBe(auth(first));
    clearMcpOAuthCache();
  });
});
